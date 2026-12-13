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

// 計画の読み込みを、指定した回数目だけ失敗させる（0 なら失敗させない）
const planLoad = vi.hoisted(() => ({ failAt: 0, calls: 0 }));
vi.mock('./plan-store.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./plan-store.js')>();
  return {
    ...real,
    loadOrCreatePlan: async (...args: Parameters<typeof real.loadOrCreatePlan>) => {
      planLoad.calls += 1;
      if (planLoad.calls === planLoad.failAt) throw new Error('plan.json を読めません');
      return real.loadOrCreatePlan(...args);
    },
  };
});

async function call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  return (tools.get(name) as ToolHandler)(args);
}

let root: string;
let vault: string;

beforeAll(async () => {
  await import('./index.js');
});

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'o2n-mcp-start-')));
  vault = path.join(root, 'vault');
  await fs.mkdir(path.join(vault, '.obsidian'), { recursive: true });
  await fs.writeFile(path.join(vault, 'A.md'), '# A\n');
  await fs.writeFile(path.join(vault, 'B.md'), '# B\n');
  await fs.mkdir(path.join(root, 'home'));
  vi.stubEnv('HOME', path.join(root, 'home'));
  vi.stubEnv('O2N_ALLOWED_VAULTS', vault);
  vi.stubEnv('NOTION_TOKEN', '');
  planLoad.failAt = 0;
  planLoad.calls = 0;
});

async function waitForJobEnd(): Promise<void> {
  await vi.waitFor(async () => {
    const status = JSON.parse((await call('migration_status', { vaultPath: vault })).content[0]!.text) as { job: { status: string } };
    expect(status.job.status).not.toBe('running');
  });
}

afterEach(async () => {
  await waitForJobEnd();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

describe('移行ジョブの同時開始', () => {
  it('同じ vault への resume_migration が同時に届いても、開始するのは1つだけ', async () => {
    await call('get_plan', { vaultPath: vault });
    const results = await Promise.all([
      call('resume_migration', { vaultPath: vault, dryRun: true }),
      call('resume_migration', { vaultPath: vault, dryRun: true }),
    ]);
    const started = results.filter((r) => r.content[0]!.text.startsWith('移行を開始しました'));
    expect(started).toHaveLength(1);
  });

  it('同じ requestId の commit_migration が同時に届いても、受け付けるのは1回だけ', async () => {
    const prepared = JSON.parse((await call('prepare_migration', { vaultPath: vault, parentPageId: 'parent-page', dryRun: true })).content[0]!.text) as { requestId: string };
    const results = await Promise.all([
      call('commit_migration', { requestId: prepared.requestId }),
      call('commit_migration', { requestId: prepared.requestId }),
    ]);
    expect(results.filter((r) => r.content[0]!.text.startsWith('移行を開始しました'))).toHaveLength(1);
    expect(results.filter((r) => r.isError && r.content[0]!.text.includes('requestId が見つかりません'))).toHaveLength(1);
  });

  it('計画の読み込みに失敗して開始できなかった vault は、あとで開始し直せる', async () => {
    await call('get_plan', { vaultPath: vault });
    // 1回目は resume_migration 自身、2回目が開始処理の中での読み込み
    planLoad.calls = 0;
    planLoad.failAt = 2;
    await expect(call('resume_migration', { vaultPath: vault, dryRun: true })).rejects.toThrow('plan.json を読めません');
    const retried = await call('resume_migration', { vaultPath: vault, dryRun: true });
    expect(retried.content[0]!.text).toMatch(/^移行を開始しました/);
  });
});
