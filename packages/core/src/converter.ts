import path from 'node:path';
import { extensionOf, isFileExtension, MEDIA_EXTENSIONS } from './attachments.js';
import type { ConversionResult, ReportEntry } from './types.js';

/**
 * プレースホルダー形式について（仕様書§5 F4からの実装上の変更点）:
 * 仕様書は `⟦o2n:link:リンク先相対パス⟧` という単一の相対パス埋め込み形式を示すが、
 * 同一ノートへのエイリアス違いリンクや見出しリンクなど「表示名がリンクごとに異なるケース」を
 * 表現できないため、本実装では `⟦o2n-link-N⟧` / `⟦o2n-file-N⟧`（Nはノート内の出現順連番）を
 * プレースホルダーとし、実際のリンク先・表示名は ConversionResult.pendingLinks / pendingFiles に
 * 構造化データとして保持する。Pass 2 はこのNをキーに old_str/new_str を組み立てる。
 * コロンではなくハイフン区切りにしているのは、Notionのenhanced markdownが
 * old_str検索対象のシリアライズ時にコロンをバックスラッシュエスケープするため
 * （§16検証済み、2026-07-19）。差分は docs/questions.md に記録済み。
 */

export interface PendingLink {
  placeholder: string;
  /** 解決済みノート相対パス（未解決の場合 null） */
  targetPath: string | null;
  /** リンク未解決時にフォールバックする表示テキスト（元の[[表記]]） */
  fallbackText: string;
  /** Pass2で解決済み時に使う表示名 */
  displayText: string;
  /** `[[ノート#見出し]]` の見出し。Pass2 でリンク先ページの見出しブロックへのリンクにする（#143） */
  heading?: string;
  /**
   * 表示名がノート名そのもの（別名・見出し・任意テキストが無い）。Pass2 で Notion のページメンションに
   * できる（メンションは独自の表示名を持てないため、表示名があるリンクは URL リンクのまま、#142）
   */
  mentionable?: boolean;
}

export interface PendingFile {
  placeholder: string;
  targetPath: string | null;
  fallbackText: string;
}

export interface ConvertNoteResult extends ConversionResult {
  pendingLinks: PendingLink[];
  pendingFiles: PendingFile[];
  /** 元本文に⟦o2n-が含まれていたためエスケープ復元が必要か */
  needsEscapeRestore: boolean;
}

export type EmbedMode = 'link' | 'inline';

export interface ConverterContext {
  sourcePath: string;
  /** [[target]] や ![alt](path) 等の解決先ノート/添付相対パスを引く。見つからなければnull */
  resolveNoteLink: (target: string) => string | null;
  resolveAttachment: (target: string) => string | null;
  /**
   * ノート埋め込み `![[Note]]` の扱い（#80）。既定 'link' はリンクに降格。'inline' は埋め込み先の
   * 本文を変換してその場に展開する（Notion にはページ間の同期ブロックを API で作る手段が無いため）。
   */
  embedMode?: EmbedMode;
  /** 'inline' 用: 埋め込み先ノート（vault相対パス）の本文（frontmatter 除く）を返す。無ければ null */
  readNote?: (notePath: string) => string | null;
  /** 'inline' 用: 埋め込み先ノートを起点にしたリンク解決コンテキストを返す（パス近接の基準を切り替える） */
  contextFor?: (notePath: string) => ConverterContext;
}

/** 埋め込みのインライン展開の最大深さ（A→B→C まで。循環は stack で検出） */
const MAX_EMBED_DEPTH = 2;

interface ConversionAccumulator {
  entries: ReportEntry[];
  pendingLinks: PendingLink[];
  pendingFiles: PendingFile[];
  needsEscapeRestore: boolean;
  /** インライン展開中のノートパス（循環検出用。先頭が最外のノート） */
  embedStack: string[];
}

/**
 * Obsidian 公式の callout 種別と別名（help/editing-and-formatting/callouts）を
 * Notion callout のアイコン/背景色に対応付ける。Obsidian 側の配色に寄せている。
 * 未知の種別は DEFAULT_CALLOUT に落とし、downgraded として報告する。
 */
const CALLOUT_STYLES = {
  note: { icon: '💡', color: 'blue_bg' },
  abstract: { icon: '📋', color: 'blue_bg' },
  info: { icon: 'ℹ️', color: 'gray_bg' },
  todo: { icon: '☑️', color: 'blue_bg' },
  tip: { icon: '🔥', color: 'green_bg' },
  success: { icon: '✅', color: 'green_bg' },
  question: { icon: '❓', color: 'yellow_bg' },
  warning: { icon: '⚠️', color: 'orange_bg' },
  failure: { icon: '❌', color: 'red_bg' },
  danger: { icon: '⚡', color: 'red_bg' },
  bug: { icon: '🐛', color: 'red_bg' },
  example: { icon: '📝', color: 'purple_bg' },
  quote: { icon: '💬', color: 'gray_bg' },
} as const satisfies Record<string, { icon: string; color: string }>;

const CALLOUT_ALIASES: Record<string, keyof typeof CALLOUT_STYLES> = {
  summary: 'abstract',
  tldr: 'abstract',
  hint: 'tip',
  important: 'tip',
  check: 'success',
  done: 'success',
  help: 'question',
  faq: 'question',
  caution: 'warning',
  attention: 'warning',
  fail: 'failure',
  missing: 'failure',
  error: 'danger',
  cite: 'quote',
};

const CALLOUT_TYPE_MAP: Record<string, { icon: string; color: string }> = {
  ...CALLOUT_STYLES,
  ...Object.fromEntries(Object.entries(CALLOUT_ALIASES).map(([alias, canonical]) => [alias, CALLOUT_STYLES[canonical]])),
};
const DEFAULT_CALLOUT = { icon: 'ℹ️', color: 'gray_bg' };

/**
 * §16検証済み（2026-07-19）: Notionのenhanced markdownは`old_str`検索の対象となる
 * 保存済みmarkdownをシリアライズする際、コロン(:)をバックスラッシュエスケープする
 * （`⟦o2n:link:0⟧` → `⟦o2n\:link\:0⟧`）。これによりPass2の完全一致検索が失敗するため、
 * プレースホルダーにはコロンを含めず、ハイフンを使う。
 */
export const ESCAPE_SENTINEL = '⟦o2n-esc-';
export const ESCAPE_TARGET = '⟦o2n-';

interface Segment {
  type: 'code' | 'text';
  content: string;
  lang?: string;
}

/**
 * fenced code block の開始行（``` または ~~~）。`>` で始まる引用/callout 内の fence は対象外。
 * リスト項目の中のコードブロックは、項目の字下げ（タブや 4 スペース以上）の後ろや、
 * リスト記号と同じ行（`- ```bash`）に現れるので、字下げとリスト記号を読み飛ばす
 */
const FENCE_OPEN_RE = /^([ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)*)(`{3,}|~{3,})([^\n`]*)$/;
/** 終了行は字下げとフェンスだけ（リスト記号や info 文字列が付く行は終了にならない） */
const FENCE_CLOSE_RE = /^([ \t]*)(`{3,}|~{3,})[ \t]*$/;
const LIST_ITEM_RE = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]/;

/** 行頭部分の表示幅（タブは 4 桁ごとのタブ位置まで進める） */
function columnWidth(prefix: string): number {
  let col = 0;
  for (const ch of prefix) col = ch === '\t' ? col + 4 - (col % 4) : col + 1;
  return col;
}

/**
 * fenced code block の範囲を [開始行, 終了行] で返す（終了フェンスが無ければ文末まで）。
 * `> ```` のように引用/callout 内にあるものは含めない（callout 変換側で扱う、#104）。
 *
 * 4 桁以上字下げされた fence は、リスト項目の続き（直前までにリスト項目があり、字下げの無い行で
 * 途切れていない）にあるときだけ fence として扱う。以前は 3 スペースまでしか認めていなかったため、
 * リスト項目の中のコードブロックがコードとして扱われず、中の `[[ ]]` や `%%` `==` が変換・削除されていた。
 * リストの外で 4 桁以上字下げされた ``` は、字下げによるコードブロックの中身なので従来通り fence にしない
 */
export function findFenceRanges(lines: string[]): Array<{ start: number; end: number; lang: string }> {
  const ranges: Array<{ start: number; end: number; lang: string }> = [];
  let open: { start: number; marker: string; lang: string; maxCloseCol: number } | null = null;
  let inList = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (open) {
      // 終了は同じ記号で同じ長さ以上。開始位置より 4 桁以上深い行は、コードの中身に書かれた fence とみなす
      const c = FENCE_CLOSE_RE.exec(line);
      if (c && c[2]![0] === open.marker[0] && c[2]!.length >= open.marker.length && columnWidth(c[1]!) <= open.maxCloseCol) {
        ranges.push({ start: open.start, end: i, lang: open.lang });
        open = null;
      }
      continue;
    }
    if (LIST_ITEM_RE.test(line)) inList = true;
    else if (line !== '' && line[0] !== ' ' && line[0] !== '\t') inList = false;
    const m = FENCE_OPEN_RE.exec(line);
    if (!m) continue;
    const prefix = m[1]!;
    const hasListMarker = prefix.trim() !== '';
    const col = columnWidth(prefix);
    if (!hasListMarker && col > 3 && !inList) continue;
    open = { start: i, marker: m[2]!, lang: (m[3] ?? '').trim(), maxCloseCol: !hasListMarker && col <= 3 ? 3 : col + 3 };
  }
  if (open) ranges.push({ start: open.start, end: lines.length - 1, lang: open.lang });
  return ranges;
}

function splitCodeFences(content: string): Segment[] {
  const lines = content.split('\n');
  const segments: Segment[] = [];
  let cursor = 0;
  for (const r of findFenceRanges(lines)) {
    if (r.start > cursor) segments.push({ type: 'text', content: lines.slice(cursor, r.start).join('\n') + '\n' });
    const isLast = r.end === lines.length - 1;
    segments.push({ type: 'code', content: lines.slice(r.start, r.end + 1).join('\n') + (isLast ? '' : '\n'), lang: r.lang });
    cursor = r.end + 1;
  }
  if (cursor < lines.length) segments.push({ type: 'text', content: lines.slice(cursor).join('\n') });
  return segments;
}

const INLINE_CODE_SENTINEL_PREFIX = '⟦o2n-code-';

/**
 * インラインコード（`` `x` `` および `` ``x`` ``）を番兵に置き換え、復元関数を返す。
 * 番兵はリンク/添付プレースホルダーと同じ `⟦o2n-` 接頭辞を使う（本文中の同接頭辞は
 * convertNote 冒頭で退避済みなので衝突しない）。正規表現はバッククォートと非バッククォートの
 * 文字集合が排他なので線形時間で走る。
 */
function protectInlineCode(text: string): { text: string; restore: (t: string) => string } {
  const spans: string[] = [];
  const stash = (m: string): string => {
    spans.push(m);
    return `${INLINE_CODE_SENTINEL_PREFIX}${spans.length - 1}⟧`;
  };
  let out = text.replace(/``[^`\n]+(?:`[^`\n]+)*``/g, stash);
  out = out.replace(/`[^`\n]+`/g, stash);
  const restore = (t: string): string =>
    spans.length === 0 ? t : t.replace(/⟦o2n-code-(\d+)⟧/g, (_m, i: string) => spans[Number(i)] ?? _m);
  return { text: out, restore };
}

/**
 * タスクの拡張状態（`- [/]` `- [-]` `- [>]` 等、テーマ/プラグイン由来）は Notion では `[ ]`/`[x]` 以外
 * 認識されず、`[/] text` という文字列を含む箇条書きになる（実ワークスペースで確認、docs/questions.md §19）。
 * `[X]` は `[x]` に、それ以外は未完了 `[ ]` に正規化し、元の記号を `(記号)` として本文先頭に残す（#79）。
 */
function normalizeTaskStates(text: string, entries: ReportEntry[], sourcePath: string): string {
  let count = 0;
  // ReDoS対策（#249）: インデントと記号の後ろは改行を含まない空白（`[^\S\r\n]`）に限る。`\s` だと
  // 複数行モードの `^` ごとに後続の空行を末尾まで読んでから失敗するため、空行が数万行続くノートで
  // 二次オーダーの時間がかかっていた。タスクの記号は記号と同じ行にあるものだけが対象なので解釈は変わらない
  const out = text.replace(/^([^\S\r\n]*(?:[-*+]|\d+[.)])[^\S\r\n]+)\[([^\s\]xX])\](?=\s)/gm, (_m, prefix: string, mark: string) => {
    count += 1;
    return `${prefix}[ ] (${mark})`;
  }).replace(/^([^\S\r\n]*(?:[-*+]|\d+[.)])[^\S\r\n]+)\[X\](?=\s)/gm, '$1[x]');
  if (count > 0) {
    entries.push({
      category: 'downgraded',
      path: sourcePath,
      message: `タスクの拡張状態（[/] [-] 等）${count}箇所は Notion で認識されないため未完了 [ ] に正規化し、元の記号を本文先頭に残しました`,
    });
  }
  return out;
}

/**
 * Notion の見出しは h4（`####`、2026-03-30 追加）まで。Obsidian の h5/h6 は Notion の enhanced markdown
 * パーサが自動的に heading_4 として保存する（実ワークスペースで確認、docs/questions.md §19）ため
 * 本文の書き換えは不要だが、階層が潰れることを利用者が把握できるよう `####` に正規化した上で
 * downgraded として1ノート1件だけ報告する（#73）。
 */
function normalizeHeadingDepth(text: string, entries: ReportEntry[], sourcePath: string): string {
  let count = 0;
  const out = text.replace(/^(#{5,6})(?=[ \t])/gm, () => {
    count += 1;
    return '####';
  });
  if (count > 0) {
    entries.push({
      category: 'downgraded',
      path: sourcePath,
      message: `見出しレベル5〜6（#####/######）${count}箇所は Notion の上限である見出し4に降格しました`,
    });
  }
  return out;
}

/**
 * callout の 1 行目。種別は `[!note]` のほか、CSS で定義した独自の種別（`[!custom-question-type]` のように
 * ハイフンを含む）も使える。`|` の後ろはテーマ等が見た目に使うメタデータ（`[!info|no-icon]`、Obsidian 1.16 の
 * 「Callout type」メニューもこれを保つ）で、Notion には対応するものが無いので読み捨てる。
 * 種別・メタデータ・`]` の文字クラスは互いに重ならないので、バックトラックは増えない
 */
const CALLOUT_LINE_RE = /^([ \t]*)>[ \t]?\[!([^\]|\s]+)(?:\|[^\]]*)?\]([-+]?)(.*)$/;
const NESTED_CALLOUT_START_RE = /^>[ \t]?\[![^\]|\s]+(?:\|[^\]]*)?\]/;

function convertCallouts(text: string, entries: ReportEntry[], sourcePath: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    // ReDoS対策（CodeQL js/polynomial-redos）: 種別の後ろに空白量指定を置くと `(.*)` と重なるため
    // 量指定子を置かず、タイトルは後段で trim する。
    // リスト項目の中の callout（`- 項目\n  > [!note]`、#141）は字下げ付きで現れる。字下げを保ったまま変換する
    const calloutMatch = CALLOUT_LINE_RE.exec(line);
    if (calloutMatch) {
      const [, indent = '', rawType, fold, titleText] = calloutMatch;
      const type = (rawType ?? '').toLowerCase();
      // `[!constructor]` 等が Object.prototype のプロパティを拾わないよう、自身のキーだけを見る
      const known = Object.hasOwn(CALLOUT_TYPE_MAP, type);
      const style = known ? CALLOUT_TYPE_MAP[type]! : DEFAULT_CALLOUT;
      if (!known) {
        entries.push({ category: 'downgraded', path: sourcePath, message: `未知のcallout種別 "${type}" をデフォルト表示(ℹ️/gray)に変換しました` });
      }
      const bodyLines: string[] = [];
      let j = i + 1;
      while (j < lines.length && (lines[j] ?? '').startsWith(`${indent}>`)) {
        bodyLines.push((lines[j] ?? '').slice(indent.length).replace(/^>\s?/, ''));
        j += 1;
      }
      const title = (titleText ?? '').trim() || type.charAt(0).toUpperCase() + type.slice(1);
      if (fold === '-') {
        // 折りたたみ callout（既定で閉じる）は Notion のトグルに変換する（#75）。markdown v2 のトグルは
        // `<toggle>` の次の行がタイトルで、空行の後に子ブロックを置く（docs/questions.md §27。v1 の
        // <details>/<summary> も変換はされるが非推奨の警告になる）。内側の <callout> はトグルの子ブロックになる。
        // `+`（既定で開く）は通常 callout のまま。
        const bodyOnly = bodyLines.length > 0 ? `\n\n${renderCallout(style, null, bodyLines, entries, sourcePath)}` : '';
        out.push(indentBlock(`<toggle>\n**${title}**${bodyOnly}\n</toggle>`, indent));
      } else {
        out.push(indentBlock(renderCallout(style, title, bodyLines, entries, sourcePath), indent));
      }
      i = j;
      continue;
    }
    out.push(line);
    i += 1;
  }
  return out.join('\n');
}

function indentBlock(block: string, indent: string): string {
  return indent ? block.split('\n').map((l) => (l === '' ? l : indent + l)).join('\n') : block;
}

/**
 * callout 本文を Notion の markdown にする。
 * - プレーンな行だけなら1行形式（§16検証済み: 改行は `<br>`）
 * - コードブロック・ネストした callout・画像だけの行を含む場合は複数行形式（実ワークスペース検証 2026-09-21、
 *   docs/questions.md §21: `<callout>` 内に改行区切りでコードブロック・`<callout>` を置くと
 *   子ブロックとして保持される。markdown v2 でも同じ、§27）。ネストした callout は再帰的に変換する（#104, #110）
 */
function renderCallout(
  style: { icon: string; color: string },
  title: string | null,
  bodyLines: string[],
  entries: ReportEntry[],
  sourcePath: string,
): string {
  const fenceRanges = findFenceRanges(bodyLines);
  const isNestedStart = (l: string) => NESTED_CALLOUT_START_RE.test(l);
  // 画像だけの行は 1 行形式に入れられない（markdown v2 では文と混ぜた画像は 400）。複数行形式の子ブロックにする
  const isImageOnly = (l: string) => IMAGE_ONLY_LINE_RE.test(l);
  const open = `<callout icon="${style.icon}" color="${style.color}">`;
  const heading = title === null ? '' : `**${title}**`;

  if (fenceRanges.length === 0 && !bodyLines.some(isNestedStart) && !bodyLines.some(isImageOnly)) {
    const body = bodyLines.join('<br>').trim();
    const sep = heading && body ? '<br>' : '';
    return `${open}${heading}${sep}${body}</callout>`;
  }

  const inner: string[] = [];
  let plain: string[] = [];
  const flushPlain = () => {
    const body = plain.join('<br>').trim();
    if (body) inner.push(body);
    plain = [];
  };
  let k = 0;
  while (k < bodyLines.length) {
    const fence = fenceRanges.find((r) => r.start === k);
    if (fence) {
      flushPlain();
      inner.push(bodyLines.slice(fence.start, fence.end + 1).join('\n'));
      k = fence.end + 1;
      continue;
    }
    if (isImageOnly(bodyLines[k]!)) {
      flushPlain();
      inner.push(bodyLines[k]!.trim());
      k += 1;
      continue;
    }
    if (isNestedStart(bodyLines[k]!)) {
      flushPlain();
      let e = k + 1;
      while (e < bodyLines.length && /^>\s?/.test(bodyLines[e]!)) e += 1;
      inner.push(convertCallouts(bodyLines.slice(k, e).join('\n'), entries, sourcePath));
      k = e;
      continue;
    }
    plain.push(bodyLines[k]!);
    k += 1;
  }
  flushPlain();
  if (heading) inner.unshift(heading);
  return `${open}\n${inner.join('\n')}\n</callout>`;
}

/**
 * §16検証済み（2026-07-19、実ワークスペース）: enhanced markdownの`<span color="yellow_bg">text</span>`は
 * 本物のハイライト（rich_textのcolor annotation）として保存されることを確認した。
 * 太字への降格は不要な情報劣化だったため、ネイティブハイライトに変換する（黄色をデフォルトに使用。
 * Obsidianの`==text==`自体は色を指定しないため）。
 */
/**
 * Obsidian 1.14.0（2026-09-02）の色付きハイライト: `==🔴text==` のようにハイライト先頭の
 * 色絵文字で色を指定する。絵文字は表示用の記号なので Notion 側では色だけ反映し、絵文字は除く。
 * https://obsidian.md/changelog/2026-09-02-desktop-v1.14.0/
 */
const HIGHLIGHT_COLOR_EMOJI: Record<string, string> = {
  '🔴': 'red_bg',
  '🟠': 'orange_bg',
  '🟡': 'yellow_bg',
  '🟢': 'green_bg',
  '🔵': 'blue_bg',
  '🟣': 'purple_bg',
};
const HIGHLIGHT_COLOR_PREFIX_RE = /^(🔴|🟠|🟡|🟢|🔵|🟣)\s?/u;

function convertHighlights(text: string): string {
  return text.replace(/==([^=\n]+)==/g, (_m, inner: string) => {
    const prefix = HIGHLIGHT_COLOR_PREFIX_RE.exec(inner);
    const color = prefix ? HIGHLIGHT_COLOR_EMOJI[prefix[1]!]! : 'yellow_bg';
    const body = prefix ? inner.slice(prefix[0].length) : inner;
    return body ? `<span color="${color}">${body}</span>` : _m;
  });
}

/**
 * `%% … %%` コメントを削除する。fence 分割の前に本文全体へ適用し、コメントがコードブロックを
 * またいでいても削除する（#106）。ただしコードブロック内にある `%%` は区切りとして扱わない。
 */
/** fence 内とインラインコードを同じ長さの空白で伏せた文字列（区切り文字を探す専用） */
function maskCode(text: string): string {
  const lines = text.split('\n');
  const inFence = new Array<boolean>(lines.length).fill(false);
  for (const r of findFenceRanges(lines)) for (let i = r.start; i <= r.end; i += 1) inFence[i] = true;
  return lines
    .map((line, i) => (inFence[i] ? ' '.repeat(line.length) : line.replace(/``[^`\n]+(?:`[^`\n]+)*``|`[^`\n]+`/g, (m) => ' '.repeat(m.length))))
    .join('\n');
}

/**
 * `<!-- … -->`（HTML コメント）を削除する（#137）。Obsidian は閲覧時に表示しないが、Notion ではそのまま
 * 本文として表示されていた（`%% %%` と同じ情報漏れ）。コードブロック・インラインコード内は対象外
 */
function stripHtmlComments(text: string, entries: ReportEntry[], sourcePath: string): string {
  if (!text.includes('<!--')) return text;
  const masked = maskCode(text);
  let out = '';
  let last = 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const start = masked.indexOf('<!--', from);
    if (start === -1) break;
    const end = masked.indexOf('-->', start + 4);
    if (end === -1) break;
    out += text.slice(last, start);
    last = end + 3;
    from = last;
    count += 1;
  }
  if (count === 0) return text;
  out += text.slice(last);
  entries.push({ category: 'downgraded', path: sourcePath, message: `HTMLコメントを${count}件削除しました` });
  return out;
}

function stripComments(text: string, entries: ReportEntry[], sourcePath: string): string {
  text = stripHtmlComments(text, entries, sourcePath);
  const lines = text.split('\n');
  const inFence = new Array<boolean>(lines.length).fill(false);
  for (const r of findFenceRanges(lines)) for (let i = r.start; i <= r.end; i += 1) inFence[i] = true;

  const markers: number[] = [];
  let offset = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!inFence[i]) {
      // インラインコード内の `%%` は区切りにしない（長さを保ったまま伏せ字にして探す）
      const masked = line.replace(/``[^`\n]+(?:`[^`\n]+)*``|`[^`\n]+`/g, (m) => ' '.repeat(m.length));
      let idx = masked.indexOf('%%');
      while (idx !== -1) {
        markers.push(offset + idx);
        idx = masked.indexOf('%%', idx + 2);
      }
    }
    offset += line.length + 1;
  }

  let count = 0;
  let out = '';
  let last = 0;
  for (let k = 0; k + 1 < markers.length; k += 2) {
    out += text.slice(last, markers[k]!);
    last = markers[k + 1]! + 2;
    count += 1;
  }
  out += text.slice(last);
  if (count > 0) {
    entries.push({ category: 'downgraded', path: sourcePath, message: `Obsidianコメントを${count}件削除しました` });
  }
  return out;
}

/**
 * 脚注の定義（`[^id]: 本文`）。本文はコードブロックで区切って変換するが、定義は参照と別の区間
 * （コードブロックの後ろ等）に置かれることが多いので、ノート全体で1つにまとめて持つ
 */
interface FootnoteDefs {
  /** 定義の出現順。raw は定義の元の行（どこからも参照されなかったときに本文へ戻す） */
  defs: Array<{ id: string; raw: string }>;
  bodies: Map<string, string>;
  /** 本文中に参照 `[^id]` があった脚注ID */
  used: Set<string>;
}

const FOOTNOTE_DEF_SENTINEL_RE = /⟦o2n-fndef-(\d+)⟧/g;

/** 脚注の定義行を取り出して番兵行に置き換える（参照の展開は全区間の定義が揃ってから行う） */
function collectFootnoteDefs(text: string, footnotes: FootnoteDefs): string {
  // ReDoS対策: `gm` により行ごとにマッチを試みるため、1行あたりのバックトラックが小さくても
  // 行数分積み上がる（`[` を除外する前は、`[^` で始まる行を2万行与えると約9.5秒かかった）。
  const defRe = /^\[\^([^[\]]+)\]:[ \t]*(.+)$/;
  // 定義の直後に字下げ（4 スペース or タブ）で続く行は同じ脚注の続き（#141）。以前は続きの行が
  // 本文に字下げ付きで残っていた
  const lines = text.split('\n');
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = defRe.exec(lines[i]!);
    if (!m) {
      kept.push(lines[i]!);
      continue;
    }
    const rawLines = [lines[i]!];
    const parts = [m[2]!.trim()];
    while (i + 1 < lines.length && /^(?: {4}|\t)\S/.test(lines[i + 1]!)) {
      rawLines.push(lines[i + 1]!);
      parts.push(lines[i + 1]!.trim());
      i += 1;
    }
    footnotes.bodies.set(m[1]!, parts.join(' '));
    kept.push(`⟦o2n-fndef-${footnotes.defs.length}⟧`);
    footnotes.defs.push({ id: m[1]!, raw: rawLines.join('\n') });
  }
  return kept.join('\n');
}

/** インライン脚注と、定義のある脚注参照を文中展開する */
function expandFootnoteRefs(text: string, footnotes: FootnoteDefs, entries: ReportEntry[], sourcePath: string): string {
  // インライン脚注 `^[本文]`（#141）も同じく文中展開する
  const withInline = text.replace(/\^\[([^[\]\n]+)\]/g, (_m, body: string) => {
    entries.push({ category: 'downgraded', path: sourcePath, message: 'インライン脚注を文中展開に降格しました' });
    return ` (${body.trim()})`;
  });
  if (footnotes.bodies.size === 0) return withInline;
  // ReDoS対策（WIKILINK_RE と同じ理由で `[` を除外。脚注IDに `[` は現れない）
  return withInline.replace(/\[\^([^[\]]+)\]/g, (m, id: string) => {
    const body = footnotes.bodies.get(id);
    if (body === undefined) return m;
    footnotes.used.add(id);
    entries.push({
      category: 'downgraded',
      path: sourcePath,
      message: `脚注 [^${id}] を文中展開に降格しました`,
    });
    return ` (${body})`;
  });
}

/**
 * 定義の番兵行を片付ける。参照された定義は行ごと消し、どこからも参照されなかった定義は元の行に戻す
 * （参照がコードブロック内にしか無い場合などに、定義の文章が黙って消えないようにする）
 */
function settleFootnoteDefs(text: string, footnotes: FootnoteDefs): string {
  let removed = false;
  const out = text.replace(FOOTNOTE_DEF_SENTINEL_RE, (m, n: string) => {
    const def = footnotes.defs[Number(n)];
    if (!def) return m;
    if (!footnotes.used.has(def.id)) return def.raw;
    removed = true;
    return '';
  });
  return removed ? out.replace(/\n{3,}/g, '\n\n') : out;
}

let linkCounter = 0;
let fileCounter = 0;

function makeLinkPlaceholder(): string {
  return `⟦o2n-link-${linkCounter++}⟧`;
}
function makeFilePlaceholder(): string {
  return `⟦o2n-file-${fileCounter++}⟧`;
}

// セキュリティ対策（CodeQL js/polynomial-redos 指摘対応）: 各文字クラスから `[` を除外している。
// 除外前は `[[` の直後に `]]` で閉じない `[` の並び（例: `[["` の大量反復）を与えると、
// 先頭グループが貪欲に食べては1文字ずつ戻る二次オーダーのバックトラックが起き、
// 50,000文字程度で約10秒かかっていた（除外後は同入力で0ms）。
// Obsidianはファイル名に `[` `]` を使えないため、正当なwikilinkの解釈は変わらない。
// alias側から `|` を除外しているのも同じ理由（aliasに `|` は現れない）。
const WIKILINK_RE = /(!?)\[\[([^[\]|#]*)(?:#(\^?[^[\]|]+))?(?:\|([^[\]]*))?\]\]/g;


/**
 * ATX 見出しの閉じ `#`（`## 見出し ##`）を取り除く。`## C#` のように空白を挟まない `#` は残す。
 * 正規表現（`[ \t]+#+$`）だと CodeQL の polynomial-redos 指摘になるため文字列走査で行う。
 */
function stripClosingHashes(title: string): string {
  let end = title.length;
  while (end > 0 && title[end - 1] === '#') end -= 1;
  if (end === title.length) return title; // 閉じ # なし
  if (end === 0) return ''; // `#` だけの見出し
  const ch = title[end - 1];
  if (ch !== ' ' && ch !== '\t') return title; // `C#` のような語尾の # は見出し文字列の一部
  return title.slice(0, end).trimEnd();
}

/**
 * 見出し指定の埋め込み `![[Note#見出し]]` 用: その見出しから、同じか浅いレベルの次の見出しの
 * 直前までを切り出す。コードブロック内の `#` 行は見出しとして扱わない。見つからなければ null。
 */
export function extractSection(content: string, heading: string): string | null {
  const wanted = heading.trim().toLowerCase();
  const lines = content.split('\n');
  let inFence = false;
  let start = -1;
  let level = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^\s{0,3}(`{3,}|~{3,})/.test(line)) inFence = !inFence;
    if (inFence) continue;
    // ReDoS対策（CodeQL js/polynomial-redos）: 見出しテキストの後ろの空白・閉じ#を正規表現で
    // 消費すると `(.+?)` と文字集合が重なる。正規表現は「#の並び＋空白1つ以上」だけを見て、
    // タイトルの整形（末尾の空白と閉じ # の除去）は文字列操作で行う
    const m = /^(#{1,6})[ \t]/.exec(line);
    if (!m) continue;
    const l = m[1]!.length;
    const title = stripClosingHashes(line.slice(l).trim());
    if (start === -1) {
      if (title.toLowerCase() === wanted) {
        start = i;
        level = l;
      }
    } else if (l <= level) {
      return lines.slice(start, i).join('\n');
    }
  }
  return start === -1 ? null : lines.slice(start).join('\n');
}

/**
 * `![[Note]]` / `![[Note#見出し]]` を埋め込み先の変換済み本文に置き換える（#80）。
 * 出力は「📎 caption（元ノートへのリンク）」の callout ＋ 本文 ＋ 区切り線。
 * 埋め込み先の添付・リンクのプレースホルダーは呼び出し元ノートの acc に積まれるため、
 * Pass2/3 はそれらを呼び出し元ページ上で解決する。
 */
function inlineEmbed(
  targetPath: string,
  anchor: string | undefined,
  displayText: string,
  ctx: ConverterContext,
  acc: ConversionAccumulator,
): string | null {
  const { entries } = acc;
  const label = anchor ? `${displayText}#${anchor}` : displayText;
  if (!ctx.readNote || !ctx.contextFor) return null;
  if (acc.embedStack.includes(targetPath)) {
    entries.push({ category: 'warning', path: ctx.sourcePath, message: `埋め込み "![[${label}]]" は循環しているためリンクに降格しました（${[...acc.embedStack, targetPath].join(' → ')}）` });
    return null;
  }
  if (acc.embedStack.length > MAX_EMBED_DEPTH) {
    entries.push({ category: 'warning', path: ctx.sourcePath, message: `埋め込み "![[${label}]]" は深さ ${MAX_EMBED_DEPTH} を超えるためリンクに降格しました` });
    return null;
  }
  if (anchor?.startsWith('^')) {
    entries.push({ category: 'downgraded', path: ctx.sourcePath, message: `ブロック参照の埋め込み "![[${label}]]" はブロック単位で切り出せないためリンクに降格しました` });
    return null;
  }
  const raw = ctx.readNote(targetPath);
  if (raw === null) return null;
  const body = anchor ? extractSection(raw, anchor) : raw;
  if (body === null) {
    entries.push({ category: 'warning', path: ctx.sourcePath, message: `埋め込み "![[${label}]]" の見出しが見つからないためリンクに降格しました` });
    return null;
  }

  const nestedCtx = { ...ctx.contextFor(targetPath), embedMode: 'inline' as const, readNote: ctx.readNote, contextFor: ctx.contextFor };
  const nestedAcc: ConversionAccumulator = { ...acc, embedStack: [...acc.embedStack, targetPath] };
  const converted = convertBody(body, nestedCtx, nestedAcc);
  acc.needsEscapeRestore = acc.needsEscapeRestore || nestedAcc.needsEscapeRestore;

  const captionLink = makeLinkPlaceholder();
  acc.pendingLinks.push({ placeholder: captionLink, targetPath, fallbackText: label, displayText: label });
  entries.push({ category: 'downgraded', path: ctx.sourcePath, message: `ノート埋め込み "![[${label}]]" を本文にインライン展開しました（Notion では同期されない複製になります）` });
  return `<callout icon="📎" color="gray_bg">**埋め込み: ${captionLink}**</callout>\n${converted.trim()}\n\n---\n`;
}

function convertWikiLinks(text: string, ctx: ConverterContext, acc: ConversionAccumulator): string {
  const { entries, pendingLinks, pendingFiles } = acc;
  return text.replace(WIKILINK_RE, (raw, bang, targetRaw: string, anchor, aliasRaw: string | undefined) => {
    const isEmbed = bang === '!';
    // 表のセル内では Obsidian は `[[T\|alias]]` とパイプをエスケープする。正規表現は `\` を
    // target 末尾として拾うので取り除く
    const target = targetRaw.replace(/\\$/, '').trim();
    // alias 部は複数のパイプを含みうる（`![[img.png|alt|300]]` の alt＋幅指定 #103）。
    // 添付では末尾の数値（幅）や `WxH` を捨て、残りを alt とする。ノートリンクでは全体を表示名にする
    const aliasParts = (aliasRaw ?? '').split('|').map((s) => s.replace(/\\$/, '').trim());
    const alias = aliasRaw === undefined ? undefined : aliasParts.filter((s) => !/^\d+(x\d+)?$/.test(s)).join('|') || undefined;
    const ext = extensionOf(target);

    if (target === '') {
      // 同じノート内へのリンク `[[#見出し]]` / `[[#^id]]`（#141）。以前は正規表現に一致せず `[[#…]]` の
      // 文字がそのまま残っていた。自ページへのリンクにし、見出し単位の移動は降格として報告する
      if (!anchor) return raw;
      const label = alias?.trim() || anchor.replace(/^\^/, '');
      if (isEmbed) {
        entries.push({ category: 'downgraded', path: ctx.sourcePath, message: `同じノート内の埋め込み "![[#${anchor}]]" は文字として残しました` });
        return label;
      }
      const placeholder = makeLinkPlaceholder();
      if (anchor.startsWith('^')) {
        entries.push({ category: 'downgraded', path: ctx.sourcePath, message: `同じノート内のブロック参照 "[[#${anchor}]]" はページ先頭リンクに降格しました` });
        pendingLinks.push({ placeholder, targetPath: ctx.sourcePath, fallbackText: label, displayText: label });
      } else {
        // 見出しへのリンクは Pass2 で見出しブロックを探して解決する（見つからなければ Pass2 が降格を報告、#143）
        pendingLinks.push({ placeholder, targetPath: ctx.sourcePath, fallbackText: label, displayText: label, heading: anchor });
      }
      return placeholder;
    }

    if (isFileExtension(ext)) {
      // 添付（#145）: 画像・PDF 等の埋め込みに加え、docx/xlsx/zip 等も vault に実在すればファイルブロックにする
      const resolved = ctx.resolveAttachment(target);
      if (resolved) {
        const placeholder = makeFilePlaceholder();
        pendingFiles.push({ placeholder, targetPath: resolved, fallbackText: raw });
        // 埋め込みでないリンク（`[[表.xlsx]]`）は文中の表示を残す（ファイルブロックはその段落の直後に入る）
        return isEmbed ? placeholder : `${alias?.trim() || path.posix.basename(target)}${placeholder}`;
      }
      if (isEmbed && MEDIA_EXTENSIONS.has(ext)) {
        // 見つからない添付は元の表記のまま残す。以前はプレースホルダーを出していたが Pass3 で置き換えられず、
        // `⟦o2n-file-N⟧` が Notion 上にそのまま残っていた
        entries.push({ category: 'warning', path: ctx.sourcePath, message: `添付ファイル "${target}" が見つかりませんでした` });
        return raw;
      }
      // 見つからない非メディアのリンク（[[資料.docx]]）は従来通りノートリンクとして扱う（未解決として報告される）
    }

    if (isEmbed && !ext) {
      const resolved = ctx.resolveNoteLink(target);
      const displayText = alias?.trim() || target;

      if (ctx.embedMode === 'inline' && resolved) {
        const inlined = inlineEmbed(resolved, anchor, displayText, ctx, acc);
        if (inlined !== null) return inlined;
        // 展開できない（循環・深さ超過・見出し不明・本文取得不可）場合はリンク降格に落ちる
      }

      // ノート埋め込み（トランスクルージョン非対応→リンク降格）。
      // §16検証済み（実ワークスペース）: <callout>はブロック要素のため、箇条書き行などに
      // インラインで出現すると周辺のcallout構造ごと壊れることが判明。calloutは使わず、
      // 他の降格ケース（見出しリンク等）と同様にプレーンなリンクテキストにする。
      entries.push({
        category: 'downgraded',
        path: ctx.sourcePath,
        message: `ノート埋め込み "![[${anchor ? `${target}#${anchor}` : target}]]" をリンクに降格しました`,
      });
      if (!resolved) {
        entries.push({ category: 'unresolved_link', path: ctx.sourcePath, message: `埋め込みリンク先 "${target}" が見つかりませんでした` });
        return `埋め込み: ${displayText}`;
      }
      const placeholder = makeLinkPlaceholder();
      pendingLinks.push({ placeholder, targetPath: resolved, fallbackText: `埋め込み: ${displayText}`, displayText: `埋め込み: ${displayText}` });
      return placeholder;
    }

    // 通常のノートリンク（見出し/ブロック参照/エイリアス対応）
    let displayText = alias?.trim() || target;
    let heading: string | undefined;
    if (anchor) {
      if (anchor.startsWith('^')) {
        entries.push({ category: 'downgraded', path: ctx.sourcePath, message: `ブロック参照 "[[${target}#${anchor}]]" はページ先頭リンクに降格しました` });
      } else {
        // 見出しリンクは Pass2 で見出しブロックへのリンクにする（見つからなければ Pass2 が降格を報告、#143）
        heading = anchor;
        if (!alias) displayText = `${target} > ${anchor}`;
      }
    }

    const resolved = ctx.resolveNoteLink(target);
    const placeholder = makeLinkPlaceholder();
    pendingLinks.push({
      placeholder,
      targetPath: resolved,
      fallbackText: alias ? `[[${target}|${alias}]]` : (anchor ? `[[${target}#${anchor}]]` : `[[${target}]]`),
      displayText,
      ...(heading ? { heading } : {}),
      mentionable: !alias && !anchor,
    });
    if (!resolved) {
      entries.push({ category: 'unresolved_link', path: ctx.sourcePath, message: `リンク先 "${target}" が見つかりませんでした` });
    }
    return placeholder;
  });
}

// ReDoS対策（WIKILINK_RE と同じ理由で `[` を除外）: 除外前は `[a` の大量反復を与えると
// 角括弧テキスト部が貪欲に食べては戻る二次オーダーのバックトラックが起き、
// 50,000反復で2〜3秒かかっていた。Markdownの入れ子リンクは元々不正な記法のため解釈は変わらない。
// リンク先は CommonMark の `<スペース入り パス>` 形式と、末尾の `"タイトル"` も受け付ける（#141）。
// 各選択肢の文字集合が排他（`<…>` は `>` を含まない、裸のパスは空白と `)` を含まない）でバックトラックしない
// 裸のパスは `(` も文字としては受け付けず、対応の取れた1段の括弧 `(…)` だけを通す（#249）。`(` を
// 文字として読むと、`![a](` を閉じずに繰り返したノートで開始位置ごとに末尾まで読んでから失敗し、
// 二次オーダーの時間がかかっていた。`img(1).png` のような括弧入りのパスは1つのリンク先として読める
const MD_DEST = String.raw`\((?:<([^<>\n]+)>|((?:[^()\s<]|\([^()\s<]*\))+))(?:[ \t]+"[^"\n]*")?\)`;
export const MD_IMAGE_RE = new RegExp(String.raw`!\[([^[\]]*)\]` + MD_DEST, 'g');
export const MD_LINK_RE = new RegExp(String.raw`\[([^[\]]+)\]` + MD_DEST, 'g');
/** 画像だけの行（前後の空白は可） */
const IMAGE_ONLY_LINE_RE = new RegExp(String.raw`^[ \t]*!\[[^[\]]*\]` + MD_DEST + String.raw`[ \t]*$`);
/** リンク付きの画像 `[![alt](画像)](リンク先)`（README のバッジなど） */
const LINKED_IMAGE_RE = new RegExp(String.raw`\[!\[([^[\]]*)\]` + MD_DEST + String.raw`\]` + MD_DEST, 'g');

/**
 * Markdown 形式の相対パスを、書かれたパス → ノートのフォルダ基準 → ファイル名 の順で解決する。
 * 書かれたパスを先に渡すのは、vault ルートからのパス（`B/img.png`）をノートのフォルダに連結すると
 * 実在しないパスになり、同名の別ファイルへファイル名だけで解決されてしまうため
 */
function resolveRelativeAttachment(ctx: ConverterContext, target: string): string | null {
  const relative = path.posix.normalize(path.posix.join(path.posix.dirname(ctx.sourcePath), target));
  return ctx.resolveAttachment(target) ?? ctx.resolveAttachment(relative) ?? ctx.resolveAttachment(path.posix.basename(target));
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function convertMarkdownLinksAndImages(
  text: string,
  ctx: ConverterContext,
  entries: ReportEntry[],
  pendingLinks: PendingLink[],
  pendingFiles: PendingFile[],
): string {
  let result = text.replace(MD_IMAGE_RE, (raw, alt, angled: string | undefined, bare: string | undefined) => {
    const url = angled ?? bare ?? '';
    if (/^https?:\/\//i.test(url)) return raw; // 外部URL画像はそのまま
    const decoded = safeDecode(url);
    const resolved = resolveRelativeAttachment(ctx, decoded);
    if (!resolved) {
      entries.push({ category: 'warning', path: ctx.sourcePath, message: `画像 "${decoded}" が見つかりませんでした` });
      // プレースホルダーを残さない（上の wikilink と同じ理由）。markdown v2 は画像の記法を文中に置くと 400、
      // 単独の行でも中身の無い画像ブロックにするので、元の表記を文字として残す
      return `!\\[${alt}\\]${raw.slice(alt.length + 3)}`;
    }
    const placeholder = makeFilePlaceholder();
    pendingFiles.push({ placeholder, targetPath: resolved, fallbackText: raw });
    return placeholder;
  });

  result = result.replace(MD_LINK_RE, (raw, text_: string, angled: string | undefined, bare: string | undefined, offset: number, whole: string) => {
    // 解決できず元の表記のまま残した画像 `![a](x.png)`（文字として残す `!\[a\](x.png)` を含む）の中の
    // `[a](x.png)` を二重に処理しない
    if (offset > 0 && (whole[offset - 1] === '!' || whole[offset - 1] === '\\')) return raw;
    const url = angled ?? bare ?? '';
    if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith('#')) return raw; // 外部URL（スキーム付き）/ページ内アンカーはそのまま
    // `note.md#見出し` の見出し部分は Notion のページ先頭リンクに降格する（wikilink の見出しリンクと同じ扱い、#109）
    const hashIdx = url.indexOf('#');
    const pathPart = hashIdx === -1 ? url : url.slice(0, hashIdx);
    // `100%.pdf` のように % エスケープとして読めないリンク先はそのまま使う（例外にすると移行全体が止まる、#249）
    const decoded = safeDecode(pathPart);
    const ext = extensionOf(decoded);

    if (isFileExtension(ext)) {
      // 埋め込みではない添付へのリンク `[資料](files/a.pdf)` もアップロードしてファイルブロックにする（#109, #145）
      const resolved = resolveRelativeAttachment(ctx, decoded);
      if (resolved) {
        const placeholder = makeFilePlaceholder();
        pendingFiles.push({ placeholder, targetPath: resolved, fallbackText: raw });
        // リンクの文字（`[PDF はこちら](a.pdf)` の「PDF はこちら」）は文中に残す
        return `${text_}${placeholder}`;
      }
      if (MEDIA_EXTENSIONS.has(ext)) {
        entries.push({ category: 'warning', path: ctx.sourcePath, message: `添付ファイル "${decoded}" が見つかりませんでした` });
      }
      return raw;
    }

    if (ext !== 'md') return raw; // md形式内部リンクのみ対象（拡張子は大文字小文字を区別しない）
    // `note.md#見出し` の見出しは Pass2 で見出しブロックへのリンクにする（#143）
    const heading = hashIdx !== -1 ? safeDecode(url.slice(hashIdx + 1)) : undefined;
    const resolved = ctx.resolveNoteLink(decoded) ?? ctx.resolveNoteLink(path.posix.basename(decoded));
    const placeholder = makeLinkPlaceholder();
    pendingLinks.push({ placeholder, targetPath: resolved, fallbackText: raw, displayText: text_, ...(heading ? { heading } : {}) });
    if (!resolved) {
      entries.push({ category: 'unresolved_link', path: ctx.sourcePath, message: `md形式リンク先 "${decoded}" が見つかりませんでした` });
    }
    return placeholder;
  });

  return result;
}

export function convertNote(content: string, ctx: ConverterContext): ConvertNoteResult {
  linkCounter = 0;
  fileCounter = 0;
  const acc: ConversionAccumulator = {
    entries: [],
    pendingLinks: [],
    pendingFiles: [],
    needsEscapeRestore: false,
    embedStack: [ctx.sourcePath],
  };
  const markdown = convertBody(content, ctx, acc);
  return {
    markdown,
    entries: acc.entries,
    pendingLinks: acc.pendingLinks,
    pendingFiles: acc.pendingFiles,
    needsEscapeRestore: acc.needsEscapeRestore,
  };
}

/** インライン変換の途中結果。脚注の展開（finishInline）はノート全体の定義が揃ってから行う */
interface InlinePart {
  text: string;
  /** インラインコードの番兵を元に戻す。コードブロックには無い */
  restore?: (t: string) => string;
}

/** リンク・添付・ハイライトなどのインライン変換と、脚注定義の収集（インラインコード内は対象外、#79） */
function convertInline(text: string, ctx: ConverterContext, acc: ConversionAccumulator, footnotes: FootnoteDefs): InlinePart {
  const { text: withoutInlineCode, restore } = protectInlineCode(text);
  let t = withoutInlineCode;
  t = convertWikiLinks(t, ctx, acc);
  t = convertMarkdownLinksAndImages(t, ctx, acc.entries, acc.pendingLinks, acc.pendingFiles);
  t = convertHighlights(t);
  t = separateStandaloneBlocks(t, acc.entries, ctx.sourcePath);
  t = collectFootnoteDefs(t, footnotes);
  return { text: t, restore };
}

/**
 * 見出し・リスト・引用・表・字下げ・o2n が 1 行で書く callout/トグルの行。これら以外の行は段落（または複数行形式の
 * callout/トグルの子）の行で、前後に空行を入れれば独立したブロックにできる
 */
const NESTED_LINE_RE = /^(?:[ \t]|>|[-*+][ \t]|\d+[.)][ \t]|\||#{1,6}[ \t]|<(?:callout|toggle|details|summary)\b)/;
const FILE_PLACEHOLDER_ONLY_RE = /^(?:⟦o2n-file-\d+⟧[ \t]*)+$/;
/** 1 行に書いた数式ブロック `$$E = mc^2$$` */
const ONE_LINE_DISPLAY_MATH_RE = /^[ \t]*\$\$([^$\n]+)\$\$[ \t]*$/;

/**
 * markdown v2 では単一の改行は同じブロックの中の改行になる（v1 は 1 行が 1 ブロック）。次のものは前後に空行を
 * 入れて独立したブロックにする（docs/questions.md §27、Notion MCP で確認）。
 * - 外部 URL の画像。文と同じ段落にあると 400（Markdown errors blocked parsing）で、ページの作成ごと失敗する。
 *   文の途中にあれば、前の文・画像・後ろの文に分ける。リスト・引用・表・見出し・1 行の callout の中は
 *   画像ブロックにできないのでリンクにし、降格として報告する。リンク付きの画像（バッジ等）もリンクにする
 * - 添付のプレースホルダーだけの行。前後の文と同じ段落になると、Pass3 が添付を段落の後ろに入れて位置がずれる
 * - 1 行に書いた数式ブロック `$$…$$`。Obsidian は数式ブロックとして表示するが、Notion は複数行の形でないと
 *   数式ブロックにしない
 * 同じ本文に何度かけても結果は変わらない（埋め込み先の本文は展開元でもう一度通る）
 */
function separateStandaloneBlocks(text: string, entries: ReportEntry[], sourcePath: string): string {
  let degraded = 0;
  const toLink = (alt: string, angled: string | undefined, bare: string | undefined): string => {
    degraded += 1;
    const url = angled ?? bare ?? '';
    return `[${alt.trim() || url}](${angled !== undefined ? `<${angled}>` : url})`;
  };
  const withoutLinkedImages = text.replace(
    LINKED_IMAGE_RE,
    (_m, alt: string, _ia: string | undefined, _ib: string | undefined, ha: string | undefined, hb: string | undefined) => toLink(alt, ha, hb),
  );
  if (!withoutLinkedImages.includes('![') && !withoutLinkedImages.includes('⟦o2n-file-') && !withoutLinkedImages.includes('$$')) {
    return withoutLinkedImages;
  }

  const out: string[] = [];
  let blankAfter = false;
  // 区間の先頭と末尾には足さない（前後はコードブロックか本文の端で、ブロックはそこで切れる）
  const blankBefore = () => {
    if (out.length > 0 && out[out.length - 1]!.trim() !== '') out.push('');
  };
  for (const line of withoutLinkedImages.split('\n')) {
    if (blankAfter && line.trim() !== '') out.push('');
    blankAfter = false;
    const hasImage = line.includes('![') && new RegExp(MD_IMAGE_RE.source).test(line);
    if (NESTED_LINE_RE.test(line)) {
      out.push(hasImage ? line.replace(MD_IMAGE_RE, (_m, alt: string, angled: string | undefined, bare: string | undefined) => toLink(alt, angled, bare)) : line);
      continue;
    }
    if (FILE_PLACEHOLDER_ONLY_RE.test(line.trim())) {
      blankBefore();
      out.push(line.trim());
      blankAfter = true;
      continue;
    }
    const math = ONE_LINE_DISPLAY_MATH_RE.exec(line);
    if (math) {
      blankBefore();
      out.push('$$', math[1]!.trim(), '$$');
      blankAfter = true;
      continue;
    }
    if (!hasImage) {
      out.push(line);
      continue;
    }
    // 文の途中の画像: 前の文はこれまでの段落に続け、画像は独立させ、後ろの文は次の行と同じ段落にする
    let last = 0;
    for (const m of line.matchAll(MD_IMAGE_RE)) {
      const before = line.slice(last, m.index).trim();
      if (before) {
        if (blankAfter) out.push('');
        blankAfter = false;
        out.push(before);
      }
      blankBefore();
      out.push(m[0]);
      blankAfter = true;
      last = m.index + m[0].length;
    }
    const rest = line.slice(last).trim();
    if (rest) {
      out.push('', rest);
      blankAfter = false;
    }
  }
  if (degraded > 0) {
    entries.push({
      category: 'downgraded',
      path: sourcePath,
      message: `画像 ${degraded} 件はリスト・引用・表・見出しなどの中にあり Notion の画像ブロックにできないため、リンクにしました`,
    });
  }
  return out.join('\n');
}

/** 脚注の展開以降のインライン変換 */
function finishInline(text: string, footnotes: FootnoteDefs): string {
  const t = settleFootnoteDefs(text, footnotes);
  // ブロック ID（`段落 ^abc123`、単独行の `^abc123`）は Obsidian では表示されないが、Notion では文字として
  // 残っていた（#141）。行末のものだけを取り除く（数式の `x^2` 等は直前が空白でないので対象外）
  // 展開しなかった脚注の参照 `[^1]`（定義が無い）と、参照されなかった定義の行 `[^1]: …` は文字として残す。
  // markdown v2 は `[^…]` を出典として読み、参照は「1」へのリンクになり、定義の行は中身ごと消える（§27）
  return t.replace(/(^|[ \t])\^[A-Za-z0-9-]+[ \t]*$/gm, '').replace(/(?<!\\)\[\^/g, '\\[^');
}

/**
 * 元の表記（解決できなかった `[[ノート]]` 等）を markdown v2 で文字のまま残すためのエスケープ。
 * そのまま書くと `[a](missing.md)` は https://missing.md へのリンクに、`_` や `*` は斜体になる（§27）
 */
export function asLiteralMarkdown(text: string): string {
  return text.replace(/[\\[\]<*_~`$]/g, '\\$&');
}

/** convertNote の本体。インライン展開（#80）で埋め込み先ノートにも再帰的に適用される */
function convertBody(content: string, ctx: ConverterContext, acc: ConversionAccumulator): string {
  const { entries } = acc;
  if (content.includes(ESCAPE_TARGET)) acc.needsEscapeRestore = true;
  const escaped = content.includes(ESCAPE_TARGET) ? content.split(ESCAPE_TARGET).join(ESCAPE_SENTINEL) : content;

  // 脚注の定義はこの本文全体で共有する。区間ごとに展開すると、コードブロックの後ろに置かれた定義が
  // 前の区間の参照 `[^1]` に届かず、定義の文章だけが消えていた
  const footnotes: FootnoteDefs = { defs: [], bodies: new Map(), used: new Set() };

  // コメント除去は fence 分割の前に本文全体へ（コードブロックをまたぐコメントも消す、#106）
  const segments = splitCodeFences(stripComments(escaped, entries, ctx.sourcePath));
  const parts: InlinePart[] = segments.flatMap((seg): InlinePart[] => {
    if (seg.type === 'code') {
      if (seg.lang === 'dataview' || seg.lang === 'dataviewjs') {
        entries.push({
          category: 'downgraded',
          path: ctx.sourcePath,
          message: `${seg.lang}コードブロックはそのまま保持しました（実行結果は再現されません）`,
        });
      }
      return [{ text: seg.content }]; // mermaid含め、コードブロックは常にそのまま保持
    }
    let t = seg.content;
    t = normalizeHeadingDepth(t, entries, ctx.sourcePath);
    t = normalizeTaskStates(t, entries, ctx.sourcePath);
    t = convertCallouts(t, entries, ctx.sourcePath);
    // callout 本文から取り出されたコードブロック（`> ```` → ```` ````）は変換対象外にする（#104）。
    // 再度 fence で分割し、テキスト部分だけにインライン変換を適用する
    return splitCodeFences(t).map((sub) => (sub.type === 'code' ? { text: sub.content } : convertInline(sub.content, ctx, acc, footnotes)));
  });

  // 参照の展開を全区間で済ませてから定義行を片付ける（後ろの区間にある参照も「参照あり」に数えるため）
  const expanded = parts.map((p) => (p.restore ? { ...p, text: expandFootnoteRefs(p.text, footnotes, entries, ctx.sourcePath) } : p));
  return expanded.map((p) => (p.restore ? p.restore(finishInline(p.text, footnotes)) : p.text)).join('');
}
