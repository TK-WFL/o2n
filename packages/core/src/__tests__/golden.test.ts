import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigration } from '../migrator.js';
import { createMockServer, setupMigration } from './helpers/mock-notion.js';

/**
 * テスト用 vault（fixtures/test-vault）をまるごと移行したときに Notion へ送る内容を、ファイルに固定する（#329）。
 *
 * 個々の変換は converter.test.ts などで確かめている。ここでは vault 全体を通して、
 * 「どのリクエストを、どの順で、どんな中身で送るか」「どんな警告を出すか」「state に何を残すか」が、
 * 意図せず変わっていないことを見張る。変換を直した PR では、fixtures/golden/ の差分がそのまま
 * 「利用者の Notion で何が変わるか」の一覧になる。
 *
 * 意図して変えたときは、次のコマンドで固定した内容を作り直し、差分を確かめてからコミットする:
 *
 *   npx vitest run packages/core/src/__tests__/golden.test.ts -u
 *
 * 並び順は名前順（scanner の compareVaultPaths）で決まる。同じフォルダに日本語の名前を 2 つ以上置くと、
 * 実行する環境のロケールで順序が変わりうるので、テスト用 vault ではそうしない。
 */
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const fixtureVault = path.join(repoRoot, 'fixtures', 'test-vault');
const goldenDir = path.join(repoRoot, 'fixtures', 'golden');

let testRoot: string;
let vaultPath: string;

beforeEach(async () => {
  testRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'o2n-golden-')));
  // 移行は vault の .o2n/ と ~/.o2n/ に書き込む。リポジトリの vault と実際のホームには触れない
  vaultPath = path.join(testRoot, 'vault');
  await fs.cp(fixtureVault, vaultPath, { recursive: true });
  const homePath = path.join(testRoot, 'home');
  await fs.mkdir(homePath, { mode: 0o700 });
  vi.spyOn(os, 'homedir').mockReturnValue(homePath);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(testRoot, { recursive: true, force: true });
});

interface SentFile {
  field: string;
  name: string;
  bytes: number;
}

/** モックへ渡す前に、multipart で送ったファイルの名前と大きさを控える（モックの記録には入らない） */
function recordingFiles(fetchImpl: typeof fetch): { fetchImpl: typeof fetch; filesByCall: SentFile[][] } {
  const filesByCall: SentFile[][] = [];
  const wrapped = (async (url: string | URL, init?: RequestInit) => {
    const files: SentFile[] = [];
    if (init?.body instanceof FormData) {
      for (const [field, value] of init.body.entries()) {
        if (typeof value !== 'string') files.push({ field, name: value.name, bytes: value.size });
      }
    }
    filesByCall.push(files);
    return fetchImpl(url, init);
  }) as typeof fetch;
  return { fetchImpl: wrapped, filesByCall };
}

/** 短い値は 1 行に、長い値は入れ子ごとに改行して書く（JSON.stringify の字下げより行数を抑え、差分を読みやすくする） */
function stringify(value: unknown, indent = ''): string {
  const inline = JSON.stringify(value) ?? 'null';
  if (typeof value !== 'object' || value === null || indent.length + inline.length <= 110) return inline;
  const inner = `${indent}  `;
  if (Array.isArray(value)) return `[\n${value.map((v) => inner + stringify(v, inner)).join(',\n')}\n${indent}]`;
  const entries = Object.entries(value).map(([key, v]) => `${inner}${JSON.stringify(key)}: ${stringify(v, inner)}`);
  return `{\n${entries.join(',\n')}\n${indent}}`;
}

/**
 * リクエストの一覧を、差分が行単位で読める文章にする。
 * 改行を含む文字列（ページの Markdown）は JSON の外に出し、1 行ずつ `| ` を付けて並べる。
 */
function renderRequests(calls: { method: string; path: string; body?: unknown; form?: Record<string, string> }[], filesByCall: SentFile[][]): string {
  const out: string[] = [];
  calls.forEach((call, index) => {
    out.push(`──── ${index + 1}. ${call.method} ${call.path}`);
    const texts: string[] = [];
    const lift = (value: unknown): unknown => {
      if (typeof value === 'string' && value.includes('\n')) {
        texts.push(value);
        return `«text ${texts.length}»`;
      }
      if (Array.isArray(value)) return value.map(lift);
      if (value !== null && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, lift(v)]));
      }
      return value;
    };
    if (call.body !== undefined) out.push(stringify(lift(call.body)));
    if (call.form && Object.keys(call.form).length > 0) out.push(`form: ${JSON.stringify(call.form)}`);
    for (const file of filesByCall[index] ?? []) out.push(`file: ${JSON.stringify(file)}`);
    texts.forEach((text, i) => {
      out.push(`«text ${i + 1}»`);
      for (const line of text.split('\n')) out.push(line === '' ? '|' : `| ${line}`);
    });
    out.push('');
  });
  return out.join('\n');
}

describe('テスト用 vault の移行結果を固定する（#329）', () => {
  it('Notion へ送るリクエスト、レポート、state が固定した内容と同じ', async () => {
    const mock = createMockServer();
    const { fetchImpl, filesByCall } = recordingFiles(mock.fetchImpl);
    const { inventory, plan, api, state } = await setupMigration(vaultPath, fetchImpl);
    const report = await runMigration({ vaultPath, plan, inventory, api, state, dryRun: false });

    // 計画：どのフォルダをデータベースにし、プロパティをどう対応付けるか
    const { vaultPath: _planVaultPath, ...planned } = plan;
    await expect(`${stringify(planned)}\n`).toMatchFileSnapshot(path.join(goldenDir, 'test-vault.plan.json'));

    // Notion へ送るリクエスト
    expect(filesByCall).toHaveLength(mock.calls.length);
    await expect(renderRequests(mock.calls, filesByCall)).toMatchFileSnapshot(path.join(goldenDir, 'test-vault.requests.txt'));

    // レポート（スキップ、降格、未解決リンクなど）
    await expect(`${stringify(report)}\n`).toMatchFileSnapshot(path.join(goldenDir, 'test-vault.report.json'));

    // state：ノートごとの結果と、変更判定に使う指紋（contentHash）。指紋の作り方が変わると、
    // 利用者の次の resume で全ノートが「変更あり」になるので、ここで気づけるようにする。
    // 一時フォルダのパスと、端末ごとの鍵で作る署名は除く
    const { canonicalVaultPath: _canonicalVaultPath, signature: _signature, ...kept } = state.snapshot;
    await expect(`${stringify(kept)}\n`).toMatchFileSnapshot(path.join(goldenDir, 'test-vault.state.json'));
    // state を何度も保存するので、ファイル操作の遅い Windows では数十秒かかる
  }, 120_000);
});
