import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigration } from '../migrator.js';
import { startsWithHeading1 } from '../notion-blocks.js';
import { createMockServer, dropLeadingHeading1, setupMigration } from './helpers/mock-notion.js';

/**
 * Notion は POST /pages の markdown の先頭が見出し 1 だと、その見出しを取り除く（本物の API で確認、
 * docs/questions.md §28）。o2n は本文なしでページを作り、本文は insert_content で入れる（#349）
 */
let tmpDir: string;
beforeEach(async () => {
  tmpDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'o2n-h1-')));
  await fs.writeFile(path.join(tmpDir, 'Heading.md'), '# 見出しA\n\n本文\n');
  await fs.writeFile(path.join(tmpDir, 'Plain.md'), '本文だけ\n\n# 途中の見出し\n');
});
afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('先頭が見出し 1 のノート（#349）', () => {
  it('本文なしでページを作り、見出しを含む本文を insert_content で入れるので、見出しが残る', async () => {
    const mock = createMockServer();
    const { inventory, plan, api, state } = await setupMigration(tmpDir, mock.fetchImpl);
    await runMigration({ vaultPath: tmpDir, plan, inventory, api, state, dryRun: false });

    const pageId = state.getNote('Heading.md')!.pageId!;
    const create = mock.createdPages().find((p) => p.id === pageId)!;
    expect(create.call.body).not.toHaveProperty('markdown');
    expect(create.call.body).not.toHaveProperty('markdown_version');
    const insert = mock.calls.find((c) => c.method === 'PATCH' && c.path === `/pages/${pageId}/markdown`);
    expect(insert?.body).toMatchObject({ type: 'insert_content', insert_content: { position: { type: 'end' } }, markdown_version: 'v2' });
    expect((insert!.body as { insert_content: { content: string } }).insert_content.content).toMatch(/^# 見出しA\n/);
    expect(mock.getPageMarkdown(pageId)).toMatch(/^# 見出しA\n/);
    expect(state.getNote('Heading.md')?.status).toBe('done');
    // verify --deep が比べる見出しの数（#351）
    expect(state.getNote('Heading.md')?.headings).toBe(1);
    expect(state.getNote('Plain.md')?.headings).toBe(1);
  });

  it('先頭が見出し 1 でなければ、これまでどおり POST /pages に本文を付ける', async () => {
    const mock = createMockServer();
    const { inventory, plan, api, state } = await setupMigration(tmpDir, mock.fetchImpl);
    await runMigration({ vaultPath: tmpDir, plan, inventory, api, state, dryRun: false });

    const pageId = state.getNote('Plain.md')!.pageId!;
    const create = mock.createdPages().find((p) => p.id === pageId)!;
    expect((create.call.body as { markdown: string }).markdown).toContain('# 途中の見出し');
    expect(mock.calls.some((c) => c.method === 'PATCH' && c.path === `/pages/${pageId}/markdown` && (c.body as { type?: string }).type === 'insert_content')).toBe(false);
  });
});

describe('startsWithHeading1', () => {
  it('最初の空でない行が見出し 1 のときだけ true', () => {
    expect(startsWithHeading1('# A\n\n本文')).toBe(true);
    expect(startsWithHeading1('\n\n# A')).toBe(true);
    expect(startsWithHeading1('   # A')).toBe(true);
    expect(startsWithHeading1('#')).toBe(true);
    expect(startsWithHeading1('## A')).toBe(false);
    expect(startsWithHeading1('    # A')).toBe(false); // 4 字下げはコード
    expect(startsWithHeading1('#tag')).toBe(false);
    expect(startsWithHeading1('<callout>\n# A\n</callout>')).toBe(false);
    expect(startsWithHeading1('本文\n\n# A')).toBe(false);
    expect(startsWithHeading1('')).toBe(false);
    expect(startsWithHeading1(undefined)).toBe(false);
  });
});

describe('モックの見出し 1 の扱い（実機に合わせる）', () => {
  it('先頭の見出し 1 がそれだけなら取り除き、2 つあれば残す', () => {
    expect(dropLeadingHeading1('# A\n\n本文')).toBe('本文');
    expect(dropLeadingHeading1('# A\n\n本文\n\n# B')).toBe('# A\n\n本文\n\n# B');
    expect(dropLeadingHeading1('## A\n\n本文')).toBe('## A\n\n本文');
    expect(dropLeadingHeading1('<p />\n\n# A')).toBe('<p />\n\n# A');
  });
});
