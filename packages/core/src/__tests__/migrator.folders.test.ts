import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigration } from '../migrator.js';
import { parseMigrationPlan } from '../schemas.js';
import { StateStore } from '../state.js';
import { createMockServer, setupMigration } from './helpers/mock-notion.js';

let tmpDir: string;
beforeEach(async () => {
  tmpDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'o2n-folders-')));
  await fs.mkdir(path.join(tmpDir, 'Projects', 'Alpha'), { recursive: true });
  await fs.mkdir(path.join(tmpDir, 'Projects', 'Beta'), { recursive: true });
  await fs.writeFile(path.join(tmpDir, 'Projects', 'Alpha', 'a.md'), '# a');
  await fs.writeFile(path.join(tmpDir, 'Projects', 'Beta', 'b.md'), '# b');
});
afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('中間フォルダの階層（#135）', () => {
  it('Projects ページが作られ、Alpha / Beta はその子として作られる', async () => {
    const mock = createMockServer();
    const { inventory, plan, api, state } = await setupMigration(tmpDir, mock.fetchImpl);
    await runMigration({ vaultPath: tmpDir, plan, inventory, api, state, dryRun: false });

    const projectsId = state.snapshot.folders?.['Projects']?.notionId;
    expect(projectsId).toBeTruthy();
    const creates = mock.calls.filter((c) => c.method === 'POST' && c.path === '/pages');
    const parentOf = (title: string) =>
      (creates.find((c) => JSON.stringify((c.body as { properties?: unknown }).properties).includes(`"content":"${title}"`))?.body as { parent: { page_id: string } }).parent.page_id;
    expect(parentOf('Projects')).toBe('root-page');
    expect(parentOf('Alpha')).toBe(projectsId);
    expect(parentOf('Beta')).toBe(projectsId);
    expect(parentOf('a')).toBe(state.snapshot.folders?.['Projects/Alpha']?.notionId);
  });

  it('旧バージョンで子フォルダだけ作成済みの state を resume しても、空の中間フォルダページを後から作らない', async () => {
    const mock = createMockServer();
    const first = await setupMigration(tmpDir, mock.fetchImpl);
    // 旧バージョン相当: Projects を計画から外して移行（Alpha/Beta がルート直下に作成される）
    first.plan.folders = first.plan.folders.filter((f) => f.folderPath !== 'Projects');
    await runMigration({ vaultPath: tmpDir, plan: first.plan, inventory: first.inventory, api: first.api, state: first.state, dryRun: false });
    const before = mock.calls.filter((c) => c.method === 'POST' && c.path === '/pages').length;

    const second = await setupMigration(tmpDir, mock.fetchImpl);
    await runMigration({ vaultPath: tmpDir, plan: second.plan, inventory: second.inventory, api: second.api, state: second.state, dryRun: false });
    expect(mock.calls.filter((c) => c.method === 'POST' && c.path === '/pages').length).toBe(before);
    expect(second.state.snapshot.folders?.['Projects']).toBeUndefined();
  });
});

describe('フォルダの作成に失敗したとき', () => {
  it('配下のノートとサブフォルダをルート直下に作らず、resume で正しい階層に作る', async () => {
    await fs.writeFile(path.join(tmpDir, 'root.md'), '# root');
    const mock = createMockServer();
    let failNext = true;
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const p = new URL(String(url)).pathname;
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as { markdown?: string }) : undefined;
      // 最初のフォルダページ（Projects）の作成だけ失敗させる
      if (failNext && init?.method === 'POST' && p === '/v1/pages' && body?.markdown === undefined) {
        failNext = false;
        return new Response(JSON.stringify({ code: 'validation_error', message: 'transient' }), { status: 400 });
      }
      return mock.fetchImpl(url, init);
    }) as typeof fetch;
    const parentsOf = () => mock.calls.filter((c) => c.method === 'POST' && c.path === '/pages').map((c) => (c.body as { parent: { page_id: string } }).parent.page_id);

    const first = await setupMigration(tmpDir, fetchImpl);
    const report1 = await runMigration({ vaultPath: tmpDir, plan: first.plan, inventory: first.inventory, api: first.api, state: first.state, dryRun: false });

    // ルート直下に作られたのは、どのフォルダにも属さない root.md だけ
    expect(parentsOf()).toEqual(['root-page']);
    expect(first.state.getNote('root.md')?.status).toBe('done');
    expect(first.state.getNote('Projects/Alpha/a.md')).toBeUndefined();
    expect(first.state.getFolder('Projects')?.status).toBe('failed');
    expect(first.state.getFolder('Projects/Alpha')).toBeUndefined();
    expect(report1.some((e) => e.category === 'warning' && e.path === 'Projects' && e.message.includes('resume'))).toBe(true);

    const second = await setupMigration(tmpDir, fetchImpl);
    await runMigration({ vaultPath: tmpDir, plan: second.plan, inventory: second.inventory, api: second.api, state: second.state, dryRun: false });

    const projects = second.state.getFolder('Projects')!;
    const alpha = second.state.getFolder('Projects/Alpha')!;
    expect(projects.status).toBe('created');
    expect(alpha.status).toBe('created');
    const created = mock.calls.filter((c) => c.method === 'POST' && c.path === '/pages');
    const noteA = created.find((c) => String((c.body as { markdown?: string }).markdown ?? '').includes('# a'));
    expect((noteA!.body as { parent: { page_id: string } }).parent.page_id).toBe(alpha.notionId);
    expect(second.state.getNote('Projects/Alpha/a.md')?.status).toBe('done');
    // ルート直下への作成は増えていない（Projects ページ自身を除く）
    expect(parentsOf().filter((id) => id === 'root-page').length).toBe(2);
  });
});

describe('Object.prototype と同名のフォルダ', () => {
  it('constructor / __proto__ というフォルダがある vault を scan → plan → dry-run → 移行 → resume できる', async () => {
    for (const d of ['constructor', '__proto__']) await fs.mkdir(path.join(tmpDir, d), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'constructor', 'c.md'), '---\nkind: x\nconstructor: 1\n---\n# c');
    for (const n of ['p1', 'p2']) await fs.writeFile(path.join(tmpDir, '__proto__', `${n}.md`), `---\nkind: y\nstatus: open\nrank: 1\n---\n# ${n}`);
    const mock = createMockServer();
    const first = await setupMigration(tmpDir, mock.fetchImpl);
    expect(first.plan.folders.find((f) => f.folderPath === '__proto__')?.mode).toBe('database');
    // plan.json に書いて読み直しても、__proto__ フォルダのプロパティ対応が残る
    const plan = parseMigrationPlan(JSON.parse(JSON.stringify(first.plan)));
    expect(plan.frontmatterMappings['__proto__']?.map((m) => m.key).sort()).toEqual(['kind', 'rank', 'status']);
    expect(plan.frontmatterMappings['constructor']).toBeUndefined();

    const dryState = await StateStore.load(tmpDir, 'root-page', { readOnly: true });
    await runMigration({ vaultPath: tmpDir, plan, inventory: first.inventory, api: first.api, state: dryState, dryRun: true });

    await runMigration({ vaultPath: tmpDir, plan, inventory: first.inventory, api: first.api, state: first.state, dryRun: false });
    const db = mock.calls.find((c) => c.method === 'POST' && c.path === '/databases');
    expect(Object.keys((db?.body as { initial_data_source: { properties: object } }).initial_data_source.properties).sort()).toEqual(['Name', 'kind', 'rank', 'status']);
    expect(first.state.getFolder('__proto__')?.kind).toBe('database');
    expect(first.state.getFolder('constructor')?.kind).toBe('page');
    expect(first.state.getFolder('toString')).toBeUndefined();

    // state.json を読み直しても __proto__ フォルダの記録が残り、resume で何も作り直さない
    const creates = () => mock.calls.filter((c) => c.method === 'POST' && (c.path === '/pages' || c.path === '/databases')).length;
    const before = creates();
    const second = await setupMigration(tmpDir, mock.fetchImpl);
    expect(second.state.getFolder('__proto__')?.notionId).toBe(first.state.getFolder('__proto__')?.notionId);
    await runMigration({ vaultPath: tmpDir, plan, inventory: second.inventory, api: second.api, state: second.state, dryRun: false });
    expect(creates()).toBe(before);
  });
});
