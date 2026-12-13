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
  job: { status: string; error?: string };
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

/** Notion API の代わり。ページ作成には新しい ID を返し、それ以外は空の成功応答を返す */
function fakeNotionFetch(): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
    const pathname = new URL(String(input)).pathname.replace('/v1', '');
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (pathname === '/users/me') return json({ id: 'bot-1', bot: { workspace_name: 'ws' } });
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
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'o2n-mcp-parent-')));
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
  vi.stubGlobal('fetch', fakeNotionFetch());
});

afterEach(async () => {
  await waitForJobEnd(vault);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

async function storedParentPageId(): Promise<string> {
  return (JSON.parse(await fs.readFile(path.join(vault, '.o2n', 'plan.json'), 'utf-8')) as { parentPageId: string }).parentPageId;
}

describe('prepare_migration で渡した parentPageId と plan.json', () => {
  it('get_plan で先に計画ができていても、本実行のあと resume_migration で再開できる', async () => {
    await call('get_plan', { vaultPath: vault });
    expect(await storedParentPageId()).toBe('');

    const prepared = JSON.parse((await call('prepare_migration', { vaultPath: vault, parentPageId: PARENT, dryRun: false })).content[0]!.text) as { requestId: string };
    const committed = await call('commit_migration', { requestId: prepared.requestId, confirmationToken: PHRASE });
    expect(committed.content[0]!.text).toMatch(/^移行を開始しました/);
    expect((await waitForJobEnd(vault)).job.status).toBe('done');
    expect(await storedParentPageId()).toBe(PARENT);

    const resumed = await call('resume_migration', { vaultPath: vault, dryRun: false, confirmationToken: PHRASE });
    expect(resumed.content[0]!.text).toMatch(/^移行を開始しました/);
    const status = await waitForJobEnd(vault);
    expect(status.job.error).toBeUndefined();
    expect(status.job.status).toBe('done');
  });

  it('dry-run では plan.json の parentPageId を書き換えない', async () => {
    await call('get_plan', { vaultPath: vault });
    const prepared = JSON.parse((await call('prepare_migration', { vaultPath: vault, parentPageId: PARENT, dryRun: true })).content[0]!.text) as { requestId: string };
    await call('commit_migration', { requestId: prepared.requestId });
    await waitForJobEnd(vault);
    expect(await storedParentPageId()).toBe('');
  });
});
