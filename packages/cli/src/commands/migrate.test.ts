import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrateCommand } from './migrate.js';

let testRoot: string;
let vaultPath: string;

beforeEach(async () => {
  const createdRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'o2n-migrate-command-'));
  testRoot = await fs.realpath(createdRoot);
  vaultPath = path.join(testRoot, 'vault');
  await fs.mkdir(vaultPath);
  await fs.writeFile(path.join(vaultPath, 'Note.md'), '# Note');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(testRoot, { recursive: true, force: true });
});

describe('migrateCommand plan read', () => {
  it('上位祖先symlink経由の--planを拒否する', async () => {
    const outsideDirectory = path.join(testRoot, 'outside-plan');
    const linkedAncestor = path.join(testRoot, 'linked-plan');
    const planPath = path.join(outsideDirectory, 'existing', 'plan.json');
    await fs.mkdir(path.dirname(planPath), { recursive: true });
    await fs.writeFile(planPath, '{"version":1}');
    await fs.symlink(outsideDirectory, linkedAncestor);

    const exitCode = await migrateCommand(vaultPath, {
      plan: path.join(linkedAncestor, 'existing', 'plan.json'),
      dryRun: true,
    });

    expect(exitCode).toBe(2);
  });
});

describe('migrateCommand dry-run（#110）', () => {
  it('dry-run は plan.json を上書きせず、レポートを report.dry-run.md に書く', async () => {
    const { buildPlan, scanVault } = await import('@tk_wfl/o2n-core');
    const inventory = await scanVault(vaultPath);
    const plan = buildPlan(inventory, { parentPageId: 'root-page' });
    const planPath = path.join(testRoot, 'plan.json');
    await fs.writeFile(planPath, JSON.stringify(plan));
    await fs.mkdir(path.join(vaultPath, '.o2n'), { recursive: true });
    await fs.writeFile(path.join(vaultPath, '.o2n', 'report.md'), 'PREVIOUS REAL RUN');
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    const exitCode = await migrateCommand(vaultPath, { plan: planPath, dryRun: true });

    expect(exitCode).toBe(0);
    expect(await fs.readFile(path.join(vaultPath, '.o2n', 'report.md'), 'utf-8')).toBe('PREVIOUS REAL RUN');
    expect(await fs.readFile(path.join(vaultPath, '.o2n', 'report.dry-run.md'), 'utf-8')).toContain('# Migration Report');
    await expect(fs.access(path.join(vaultPath, '.o2n', 'plan.json'))).rejects.toThrow();
  });
});

describe('migrateCommand の終了コード', () => {
  /** 本実行の準備。responder が Response を返さなかったリクエストには、新しいページの成功応答を返す */
  async function setUpRealRun(responder: (pathname: string, init: RequestInit, postCount: number) => Response | undefined): Promise<{ planPath: string; logs: string[]; errors: string[] }> {
    const { buildPlan, scanVault } = await import('@tk_wfl/o2n-core');
    const plan = buildPlan(await scanVault(vaultPath), { parentPageId: 'root-page' });
    const planPath = path.join(testRoot, 'plan.json');
    await fs.writeFile(planPath, JSON.stringify(plan));
    const homePath = path.join(testRoot, 'home');
    await fs.mkdir(homePath, { mode: 0o700 });
    vi.spyOn(os, 'homedir').mockReturnValue(homePath);
    vi.stubEnv('NOTION_TOKEN', 'ntn_test');
    vi.stubEnv('O2N_REQUESTS_PER_SECOND', '10');
    let pageCount = 0;
    let postCount = 0;
    vi.stubGlobal('fetch', (async (input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
      const pathname = new URL(String(input)).pathname;
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
      if (pathname.endsWith('/users/me')) return json({ id: 'bot-1', bot: { workspace_name: 'ws' } });
      if (init.method === 'POST') postCount += 1;
      const custom = responder(pathname, init, postCount);
      if (custom) return custom;
      pageCount += 1;
      return json({ id: `page-${pageCount}`, url: `https://www.notion.so/page-${pageCount}`, results: [], has_more: false });
    }) as typeof fetch);
    const logs: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => { logs.push(a.join(' ')); });
    (console.error as unknown as { mockImplementation: (f: (...a: unknown[]) => void) => void }).mockImplementation((...a) => errors.push(a.join(' ')));
    return { planPath, logs, errors };
  }
  const notionError = () => new Response(JSON.stringify({ code: 'validation_error', message: 'boom' }), { status: 400, headers: { 'content-type': 'application/json' } });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('リンク解決に失敗したノートが残れば 未完了 として数え、resume を案内して終了コード 1', async () => {
    await fs.writeFile(path.join(vaultPath, 'Note.md'), '# Note\n\n[[Other]]\n');
    await fs.writeFile(path.join(vaultPath, 'Other.md'), '# Other\n');
    // ページ作成と本文の追記は成功し、リンクを書き換える PATCH（update_content）だけが失敗する Notion
    const { planPath, logs, errors } = await setUpRealRun((_pathname, init) =>
      init.method === 'PATCH' && String(init.body ?? '').includes('"update_content"') ? notionError() : undefined,
    );

    const exitCode = await migrateCommand(vaultPath, { plan: planPath, quiet: true });

    expect(logs.join('\n')).toContain('失敗: 0件 / 未完了: 1件');
    expect(errors.join('\n')).toContain('o2n resume');
    expect(exitCode).toBe(1);
    expect(await fs.readFile(path.join(vaultPath, '.o2n', 'report.md'), 'utf-8')).toContain('- 未完了: 1件');
  });

  it('フォルダを作れず未着手のまま残ったノートも 未完了 として数え、終了コード 1', async () => {
    await fs.mkdir(path.join(vaultPath, 'Sub'));
    await fs.writeFile(path.join(vaultPath, 'Sub', 'Inner.md'), '# Inner\n');
    // 最初の POST（フォルダのページ作成）だけが失敗する Notion
    const { planPath, logs, errors } = await setUpRealRun((_pathname, init, postCount) => (init.method === 'POST' && postCount === 1 ? notionError() : undefined));

    const exitCode = await migrateCommand(vaultPath, { plan: planPath, quiet: true });

    expect(logs.join('\n')).toContain('成功: 1件 / 失敗: 0件 / 未完了: 1件');
    expect(errors.join('\n')).toContain('o2n resume');
    expect(exitCode).toBe(1);
  });

  it('すべて終われば 未完了 は出さず終了コード 0', async () => {
    const { planPath, logs } = await setUpRealRun(() => undefined);

    const exitCode = await migrateCommand(vaultPath, { plan: planPath, quiet: true });

    expect(logs.join('\n')).toContain('成功: 1件 / 失敗: 0件');
    expect(logs.join('\n')).not.toContain('未完了');
    expect(exitCode).toBe(0);
  });
});

describe('migrateCommand --plan 省略（#116）', () => {
  it('plan.json が無ければ plan コマンドの案内付きで終了コード 2', async () => {
    const errors: string[] = [];
    (console.error as unknown as { mockImplementation: (f: (...a: unknown[]) => void) => void }).mockImplementation((...a) => errors.push(a.join(' ')));
    const exitCode = await migrateCommand(vaultPath, { dryRun: true });
    expect(exitCode).toBe(2);
    expect(errors.join('\n')).toContain('o2n plan');
  });

  it('--quiet では進捗を出さない（非TTYでも 10% ごとの行が出ない）', async () => {
    const { progressPrinter } = await import('./migrate.js');
    const logs: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...a) => { logs.push(a.join(' ')); });
    const quiet = progressPrinter(true);
    for (let i = 1; i <= 20; i += 1) quiet(i, 20, 'n');
    expect(logs).toHaveLength(0);
    const loud = progressPrinter(false);
    for (let i = 1; i <= 20; i += 1) loud(i, 20, 'n');
    spy.mockRestore();
    if (!process.stdout.isTTY) expect(logs.length).toBeLessThanOrEqual(11);
  });
});
