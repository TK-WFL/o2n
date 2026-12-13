import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: true };
type ToolHandler = (args: Record<string, unknown>) => Promise<ToolResult>;

// index.ts は読み込み時に stdio へ接続するので、SDK を差し替えてツールのハンドラーだけを取り出す
const tools = vi.hoisted(() => new Map<string, unknown>());
vi.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
  McpServer: class {
    tool(name: string, _description: string, _schema: unknown, handler: unknown): void {
      tools.set(name, handler);
    }
    async connect(): Promise<void> {}
  },
}));
vi.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({ StdioServerTransport: class {} }));

async function call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  return (tools.get(name) as ToolHandler)(args);
}

interface Status {
  job: { status: string; error?: string; failed?: number; incomplete?: number; warning?: string };
  noteStatusCounts: Record<string, number>;
}

async function waitForJobEnd(vaultPath: string): Promise<Status> {
  return vi.waitFor(
    async () => {
      const status = JSON.parse((await call('migration_status', { vaultPath })).content[0]!.text) as Status;
      expect(status.job.status).not.toBe('running');
      return status;
    },
    { timeout: 20_000, interval: 50 },
  );
}

/** Notion API の代わり。ページ作成は成功し、failPatch のときはリンクを書き換える PATCH だけが失敗する */
function fakeNotionFetch(failPatch: boolean): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
    const pathname = new URL(String(input)).pathname.replace('/v1', '');
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (pathname === '/users/me') return json({ id: 'bot-1', bot: { workspace_name: 'ws' } });
    // リンクを書き換える PATCH（update_content）だけを失敗させる。本文の追記（insert_content）は通す
    if (failPatch && init.method === 'PATCH' && String(init.body ?? '').includes('"update_content"')) return json({ code: 'validation_error', message: 'boom' }, 400);
    if (init.method === 'GET' && pathname.endsWith('/children')) return json({ results: [], has_more: false });
    const id = crypto.randomUUID();
    return json({ id, url: `https://www.notion.so/${id.replaceAll('-', '')}`, results: [] });
  }) as typeof fetch;
}

const PHRASE = 'correct-horse-battery-staple';
const PARENT = '11111111-2222-3333-4444-555555555555';
let root: string;
let vault: string;

beforeAll(async () => {
  await import('./index.js');
});

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'o2n-mcp-incomplete-')));
  vault = path.join(root, 'vault');
  await fs.mkdir(path.join(vault, '.obsidian'), { recursive: true });
  await fs.writeFile(path.join(vault, 'A.md'), '# A\n\n[[B]]\n');
  await fs.writeFile(path.join(vault, 'B.md'), '# B\n');
  await fs.mkdir(path.join(root, 'home'));
  vi.stubEnv('HOME', path.join(root, 'home'));
  vi.stubEnv('O2N_ALLOWED_VAULTS', vault);
  vi.stubEnv('O2N_ENABLE_MCP_WRITE', '1');
  vi.stubEnv('O2N_MCP_WRITE_TOKEN', PHRASE);
  vi.stubEnv('O2N_REQUESTS_PER_SECOND', '10');
  vi.stubEnv('NOTION_TOKEN', 'ntn_test');
});

afterEach(async () => {
  await waitForJobEnd(vault);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

async function runMigration(dryRun: boolean): Promise<Status> {
  const prepared = JSON.parse((await call('prepare_migration', { vaultPath: vault, parentPageId: PARENT, dryRun })).content[0]!.text) as { requestId: string };
  await call('commit_migration', { requestId: prepared.requestId, confirmationToken: PHRASE });
  return waitForJobEnd(vault);
}

describe('移行ジョブの結果に失敗・未完了の件数を出す', () => {
  it('リンク解決に失敗したノートが残った本実行は、未完了の件数と resume_migration の案内を返す', async () => {
    vi.stubGlobal('fetch', fakeNotionFetch(true));
    const status = await runMigration(false);
    // ジョブの結果を先に確かめる。ジョブがエラーで止まったとき、件数の違いではなくエラーの内容が出る
    expect(status.job.error).toBeUndefined();
    expect(status.job).toMatchObject({ status: 'done', failed: 0, incomplete: 1 });
    expect(status.noteStatusCounts).toEqual({ created: 1, done: 1 });
    expect(status.job.warning).toContain('resume_migration');
  });

  it('すべて終わった本実行と dry-run には付けない', async () => {
    vi.stubGlobal('fetch', fakeNotionFetch(false));
    const dry = await runMigration(true);
    expect(dry.job.error).toBeUndefined();
    expect(dry.job).toMatchObject({ status: 'done' });
    expect(dry.job).not.toHaveProperty('warning');
    const real = await runMigration(false);
    expect(real.job.error).toBeUndefined();
    expect(real.job).toMatchObject({ status: 'done' });
    expect(real.job).not.toHaveProperty('warning');
    expect(real.job).not.toHaveProperty('incomplete');
    expect(real.noteStatusCounts).toEqual({ done: 2 });
  });
});
