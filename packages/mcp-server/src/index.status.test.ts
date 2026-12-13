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

// state.json の読み取りを、指定した回数だけ「読み取り中に置き換えられた」エラーにする。
// 実行中のジョブが state.json を rename で置き換えるのと読み取りが重なった状況の再現
const stateRead = vi.hoisted(() => ({ failures: 0 }));
vi.mock('@tk_wfl/o2n-core', async (importOriginal) => {
  const real = await importOriginal<typeof import('@tk_wfl/o2n-core')>();
  return {
    ...real,
    readVaultStateFile: async (vaultPath: string, fileName: Parameters<typeof real.readVaultStateFile>[1]) => {
      if (fileName === 'state.json' && stateRead.failures > 0) {
        stateRead.failures -= 1;
        throw new real.LocalStateSecurityError(`${vaultPath}/.o2n/state.json: I/O中にファイルシステムentryが置き換えられました`);
      }
      return real.readVaultStateFile(vaultPath, fileName);
    },
  };
});

async function call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  return (tools.get(name) as ToolHandler)(args);
}

interface Status {
  job: { status: string; error?: string };
  noteStatusCounts?: Record<string, number>;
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

/** Notion API の代わり。gate が解決するまで最初の応答を返さず、ジョブを running のまま止めておく */
function fakeNotionFetch(gate: Promise<void>): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
    await gate;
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
let releaseNotion: () => void;

beforeAll(async () => {
  await import('./index.js');
});

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'o2n-mcp-status-')));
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
  vi.stubGlobal('fetch', fakeNotionFetch(new Promise<void>((resolve) => { releaseNotion = resolve; })));
  stateRead.failures = 0;
});

afterEach(async () => {
  stateRead.failures = 0;
  releaseNotion();
  await waitForJobEnd(vault);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

async function status(): Promise<Status> {
  return JSON.parse((await call('migration_status', { vaultPath: vault })).content[0]!.text) as Status;
}

async function startRealRun(): Promise<void> {
  const prepared = JSON.parse((await call('prepare_migration', { vaultPath: vault, parentPageId: PARENT, dryRun: false })).content[0]!.text) as { requestId: string };
  await call('commit_migration', { requestId: prepared.requestId, confirmationToken: PHRASE });
}

describe('migration_status と実行中ジョブの state.json 書き換え', () => {
  it('実行中に state.json の読み取りが書き換えと重なっても、読み直して件数を返す', async () => {
    await startRealRun();
    stateRead.failures = 2;
    const result = await status();
    expect(result.job.status).toBe('running');
    expect(result.noteStatusCounts).toEqual({});
    expect(stateRead.failures).toBe(0);
  });

  it('読み直しても重なり続けたら、noteStatusCounts を付けずにジョブの進捗だけ返す', async () => {
    await startRealRun();
    stateRead.failures = Number.POSITIVE_INFINITY;
    const result = await status();
    expect(result.job.status).toBe('running');
    expect(result).not.toHaveProperty('noteStatusCounts');
  });

  it('ジョブが実行中でなければ、置き換えの検知はそのままエラーにする', async () => {
    stateRead.failures = 1;
    await expect(status()).rejects.toThrow('置き換えられました');
  });
});
