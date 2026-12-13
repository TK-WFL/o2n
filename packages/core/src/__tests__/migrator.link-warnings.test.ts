import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigration } from '../migrator.js';
import { createMockServer, jsonResponse, setupMigration } from './helpers/mock-notion.js';

let tmpDir: string;
beforeEach(async () => {
  tmpDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'o2n-link-warn-')));
  await fs.writeFile(path.join(tmpDir, 'Target.md'), '# Target\n');
  await fs.writeFile(path.join(tmpDir, 'Source.md'), '# Source\n\n[[Target]] と [[Target|別名]]\n');
});
afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

/** update_content の PATCH にだけ、指定した応答を返す */
function onLinkPatch(mock: ReturnType<typeof createMockServer>, respond: () => Response, pageMarkdown = ''): typeof fetch {
  return (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? 'GET';
    if (method === 'PATCH' && u.pathname.endsWith('/markdown') && String(init?.body ?? '').includes('"update_content"')) {
      await mock.fetchImpl(url, init);
      return respond();
    }
    if (method === 'GET' && u.pathname.endsWith('/markdown')) {
      await mock.fetchImpl(url, init);
      return jsonResponse({ markdown: pageMarkdown, truncated: false });
    }
    return mock.fetchImpl(url, init);
  }) as typeof fetch;
}

async function run(fetchImpl: typeof fetch) {
  const { inventory, plan, api, state } = await setupMigration(tmpDir, fetchImpl);
  const report = await runMigration({ vaultPath: tmpDir, plan, inventory, api, state, dryRun: false });
  return { report, state };
}

describe('リンク置き換え（update_content）の警告と一致なし', () => {
  it('warnings の no_match を報告に出し、ノートは先へ進める', async () => {
    const mock = createMockServer();
    const { report, state } = await run(
      onLinkPatch(mock, () =>
        jsonResponse({
          object: 'page_markdown',
          markdown: '',
          warnings: [
            { code: 'no_match', message: 'No match for old_str "⟦o2n-link-1⟧"' },
            { code: 'unsupported_tag', message: 'ignored' },
          ],
        }),
      ),
    );
    const warn = report.find((e) => e.path === 'Source.md' && e.category === 'warning' && e.message.includes('見つけられず置き換えられませんでした'));
    expect(warn?.message).toContain('1 件');
    expect(warn?.message).toContain('⟦o2n-link-1⟧');
    expect(warn?.message).not.toContain('ignored');
    expect(state.getNote('Source.md')?.status).not.toBe('created');
  });

  it('1 つも一致せず validation_error でも、ページにプレースホルダーが残っていなければ置き換え済みとして進める', async () => {
    const mock = createMockServer();
    const { report, state } = await run(
      onLinkPatch(mock, () => jsonResponse({ object: 'error', status: 400, code: 'validation_error', message: 'No edits matched' }, 400), '# Source\n\n<mention-page url="x"/> と [別名](x)\n'),
    );
    expect(state.getNote('Source.md')?.status).not.toBe('created');
    expect(report.some((e) => e.path === 'Source.md' && e.message.includes('リンク解決に失敗'))).toBe(false);
  });

  it('プレースホルダーが残っていれば失敗として扱い、resume で再試行できるよう created のまま残す', async () => {
    const mock = createMockServer();
    const { report, state } = await run(
      onLinkPatch(mock, () => jsonResponse({ object: 'error', status: 400, code: 'validation_error', message: 'No edits matched' }, 400), '# Source\n\n⟦o2n-link-0⟧ と ⟦o2n-link-1⟧\n'),
    );
    expect(state.getNote('Source.md')?.status).toBe('created');
    expect(report.some((e) => e.path === 'Source.md' && e.message.includes('リンク解決に失敗'))).toBe(true);
  });
});
