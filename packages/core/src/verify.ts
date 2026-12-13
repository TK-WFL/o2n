import { NotionApiError, type NotionApi } from './notion-client.js';
import type { NoteState, StateFile, VaultInventory } from './types.js';
import { countHeadings } from './notion-blocks.js';

/** `o2n verify`（浅い検証）: state.json とvaultの突き合わせ結果 */
export interface VerifySummary {
  vaultNoteCount: number;
  trackedNoteCount: number;
  counts: Record<NoteState['status'], number>;
  /** vaultにあるがstateに記録の無いノート */
  untracked: string[];
  /** vaultにあり、ページは作成済みだがリンク解決などの後続処理が終わっていないノート（resume で続きから処理される） */
  incomplete: string[];
  /** stateに記録があるがvaultから削除されたノート（Notion 上のページは残っている可能性がある、#115） */
  orphaned: Array<{ path: string; pageId?: string; pageUrl?: string }>;
}

/**
 * Notion のページ URL として表示してよいか（#251）。state.json は vault の中にあり、署名を確かめられない
 * 場合もあるので、Notion のドメイン（notion.so / notion.com とそのサブドメイン）の https だけを通す
 */
export function isNotionPageUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
  const host = parsed.hostname;
  return host === 'notion.so' || host.endsWith('.notion.so') || host === 'notion.com' || host.endsWith('.notion.com');
}

/**
 * ページ作成後の処理（リンク解決・添付）が終わっていないノート。リンク解決に失敗したノートは、resume で
 * ページを作り直さないよう failed ではなく created のまま残るので、failed の件数だけでは拾えない
 */
export function incompleteNotes(state: StateFile, inventory: VaultInventory): string[] {
  return inventory.notes
    .filter((n) => {
      const status = state.notes[n.path]?.status;
      return status !== undefined && status !== 'done' && status !== 'skipped' && status !== 'failed';
    })
    .map((n) => n.path);
}

export function summarizeState(state: StateFile, inventory: VaultInventory): VerifySummary {
  const counts: VerifySummary['counts'] = { pending: 0, created: 0, linked: 0, attached: 0, done: 0, failed: 0, skipped: 0 };
  for (const s of Object.values(state.notes)) counts[s.status] = (counts[s.status] ?? 0) + 1;
  const untracked = inventory.notes.filter((n) => !state.notes[n.path]).map((n) => n.path);
  const present = new Set(inventory.notes.map((n) => n.path));
  const orphaned = Object.entries(state.notes)
    .filter(([p, n]) => !present.has(p) && n.status !== 'skipped')
    .map(([p, n]) => ({ path: p, pageId: n.pageId, pageUrl: isNotionPageUrl(n.pageUrl) ? n.pageUrl : undefined }));
  return { vaultNoteCount: inventory.notes.length, trackedNoteCount: Object.keys(state.notes).length, counts, untracked, incomplete: incompleteNotes(state, inventory), orphaned };
}

export type DeepVerifyIssueKind =
  /** ページが存在しない（完全削除・アクセス権の喪失） */
  | 'page_missing'
  /** ページがゴミ箱にある */
  | 'page_in_trash'
  /** 本文に未解決のプレースホルダー（⟦o2n-…⟧）が残っている */
  | 'placeholder_left'
  /** 添付ブロック数が state の貼り付け済み件数より少ない */
  | 'attachment_shortfall'
  /** 見出しの数が送った本文より少ない（Notion 側で本文が欠けた。#349 の先頭の見出し 1 など、#351） */
  | 'heading_shortfall'
  /** 取得自体に失敗（レート制限枯渇など） */
  | 'fetch_error'
  /** vault から削除されたノートのページが Notion に残っている（削除はしない。利用者が判断する） */
  | 'page_orphaned';

export interface DeepVerifyIssue {
  path: string;
  pageId: string;
  kind: DeepVerifyIssueKind;
  message: string;
}

export interface DeepVerifyResult {
  /** 検査対象になった（status=done かつ pageId あり）ノート数 */
  checked: number;
  issues: DeepVerifyIssue[];
}

const PLACEHOLDER_RE = /⟦o2n-(?:link|file)-\d+⟧/g;
/**
 * ページの markdown（v2）で添付ブロックとして現れる記法。画像は `![説明](URL)`、ファイル・PDF・動画・音声は
 * `<file source="URL">`（説明が無ければ `<pdf source="URL" />`）。画像も URL を持たないときは `<image>` になる
 */
const ATTACHMENT_BLOCK_RE = /!\[[^\]\n]*\]\(|<(?:file|pdf|video|audio|image)[\s>/]/g;

/**
 * `o2n verify --deep`（#81）: state で done になっているノートについて Notion の実ページを
 * 取得し、以下を検査する（1ノート2リクエスト: GET /pages/:id と GET /pages/:id/markdown）。
 * (a) ページが存在し、ゴミ箱に入っていない（404 → page_missing、in_trash → page_in_trash。
 *     実ワークスペースで確認: ゴミ箱のページでも markdown エンドポイントは 200 を返すため、
 *     in_trash は GET /pages で判定する必要がある）
 * (b) 未解決の ⟦o2n-…⟧ プレースホルダーが本文に残っていない
 * (c) 添付ブロック数が state の attachedPlaceholders 件数以上ある（外部画像は増える方向にしか
 *     働かないので「少ない」場合のみ問題にする）
 * (d) 見出しの数が、ページに送った本文の見出しの数（state の headings）以上ある（#351）
 * 読み取りのみで Notion 側を変更しない。
 */
export async function deepVerifyNotes(
  api: NotionApi,
  state: StateFile,
  opts: {
    onProgress?: (done: number, total: number, notePath: string) => void;
    /** vault から削除済みのノート（summarizeState().orphaned）。ページが残っていれば page_orphaned として報告 */
    orphaned?: Array<{ path: string; pageId?: string }>;
  } = {},
): Promise<DeepVerifyResult> {
  const targets = Object.entries(state.notes).filter(([, s]) => s.status === 'done' && s.pageId);
  const issues: DeepVerifyIssue[] = [];
  let done = 0;
  for (const o of opts.orphaned ?? []) {
    if (!o.pageId) continue;
    try {
      const meta = await api.getPage(o.pageId);
      if (!meta.in_trash) {
        issues.push({ path: o.path, pageId: o.pageId, kind: 'page_orphaned', message: 'vault から削除されたノートのページが Notion に残っています（自動では削除しません）' });
      }
    } catch (err) {
      if (!(err instanceof NotionApiError && err.status === 404)) {
        issues.push({ path: o.path, pageId: o.pageId, kind: 'fetch_error', message: `取得に失敗: ${String(err)}` });
      }
    }
  }
  for (const [notePath, s] of targets) {
    const pageId = s.pageId!;
    try {
      const meta = await api.getPage(pageId);
      if (meta.in_trash) {
        issues.push({ path: notePath, pageId, kind: 'page_in_trash', message: 'Notion 上でページがゴミ箱に入っています' });
        done += 1;
        opts.onProgress?.(done, targets.length, notePath);
        continue;
      }
      const page = await api.getPageMarkdown(pageId);
      const md = page.markdown ?? '';
      const left = md.match(PLACEHOLDER_RE) ?? [];
      if (left.length > 0) {
        issues.push({ path: notePath, pageId, kind: 'placeholder_left', message: `未解決のプレースホルダーが${left.length}件残っています: ${[...new Set(left)].slice(0, 3).join(', ')}` });
      }
      // 本文が切り詰められて返ったページは数が合わないので比べない。記録の無い古い state のノートも比べない
      if (s.headings !== undefined && !page.truncated) {
        const foundHeadings = countHeadings(md);
        if (foundHeadings < s.headings) {
          issues.push({ path: notePath, pageId, kind: 'heading_shortfall', message: `見出しが ${s.headings} 件あるはずですが ${foundHeadings} 件しか見つかりません（Notion 側で本文の一部が欠けています）` });
        }
      }
      const expected = s.attachedPlaceholders?.length ?? 0;
      if (expected > 0) {
        const found = (md.match(ATTACHMENT_BLOCK_RE) ?? []).length;
        if (found < expected) {
          issues.push({ path: notePath, pageId, kind: 'attachment_shortfall', message: `添付ブロックが ${expected} 件あるはずですが ${found} 件しか見つかりません` });
        }
      }
    } catch (err) {
      if (err instanceof NotionApiError && err.status === 404) {
        issues.push({ path: notePath, pageId, kind: 'page_missing', message: 'Notion 上にページが見つかりません（完全削除またはアクセス権の喪失）' });
      } else {
        issues.push({ path: notePath, pageId, kind: 'fetch_error', message: `取得に失敗: ${String(err)}` });
      }
    }
    done += 1;
    opts.onProgress?.(done, targets.length, notePath);
  }
  return { checked: targets.length, issues };
}
