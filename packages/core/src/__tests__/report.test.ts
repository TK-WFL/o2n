import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildReport, diffRun, renderReportMarkdown, reportPath, writeReport } from '../report.js';
import type { StateFile } from '../types.js';

const state: StateFile = {
  version: 2,
  parentPageId: 'root',
  notes: {
    'a.md': { status: 'done', pageUrl: 'https://n/a' },
    'b.md': { status: 'done', pageUrl: 'https://n/b' },
    'c.md': { status: 'failed', error: 'boom' },
    'd.md': { status: 'skipped' },
  },
  files: {},
};

describe('report（#118）', () => {
  it('diffRun は新規/更新/変更なし/失敗に分ける', () => {
    expect(diffRun({ 'a.md': 'done', 'b.md': 'created' }, state)).toEqual({ created: [], updated: ['b.md'], unchanged: ['a.md'], failed: ['c.md'] });
    expect(diffRun({}, state).created.sort()).toEqual(['a.md', 'b.md']);
    // 本文を置き換えた（contentHash が変わった）done → done は「更新」
    const st2 = { ...state, notes: { 'a.md': { status: 'done' as const, contentHash: 'new' } } };
    expect(diffRun({ 'a.md': { status: 'done', contentHash: 'old' } }, st2).updated).toEqual(['a.md']);
    expect(diffRun({ 'a.md': { status: 'done', contentHash: 'new' } }, st2).unchanged).toEqual(['a.md']);
  });

  it('レンダリングに実行メタ・今回の差分・ページURL一覧を含む', () => {
    const md = renderReportMarkdown(buildReport(state, [{ category: 'warning', path: 'c.md', message: 'x' }], { startedAt: 0, finishedAt: 65_000, apiCalls: 1234, dryRun: false, before: { 'a.md': 'done' } }), state);
    expect(md).toContain('1分5秒');
    expect(md).toContain('1,234 回');
    expect(md).toContain('新規作成: 1件 / 更新・再開: 0件 / 変更なし: 1件 / 失敗: 1件');
    expect(md).toContain('- `a.md`: https://n/a');
    expect(md).toContain('## 警告 (1件)');
    expect(md).toContain('- `c.md`: boom');
  });

  it('run が無ければ従来通り（後方互換）', () => {
    const md = renderReportMarkdown(buildReport(state, []), state);
    expect(md).not.toContain('今回の実行');
    expect(md).toContain('- 成功: 2件');
  });

  it('ページ作成後の処理が終わっていないノートは 未完了 として数え、一覧にも出す（dry-run では出さない）', () => {
    const partial: StateFile = { ...state, notes: { ...state.notes, 'e.md': { status: 'created', pageUrl: 'https://n/e', error: 'リンク解決に失敗' } } };
    const run = { startedAt: 0, finishedAt: 1_000, apiCalls: 1, before: {} };
    const md = renderReportMarkdown(buildReport(partial, [], { ...run, dryRun: false }), partial);
    expect(md).toContain('- 未完了: 1件');
    expect(md).toContain('o2n resume');
    expect(md).toContain('- `e.md`: リンク解決に失敗');
    expect(renderReportMarkdown(buildReport(state, [], { ...run, dryRun: false }), state)).not.toContain('未完了');
    expect(renderReportMarkdown(buildReport(partial, [], { ...run, dryRun: true }), partial)).not.toContain('未完了');
  });

  it('スキップの件数は、走査で対象外にしたファイルと計画で外したノートを合わせ、冒頭と一覧で一致する（#347）', () => {
    const entries = [
      { category: 'skipped' as const, path: 'Canvas/diagram.canvas', message: 'canvas は対象外' },
      { category: 'skipped' as const, path: 'd.md', message: '同じパスは 1 件として数える' },
      { category: 'skipped' as const, path: 'x.base', message: '.base は対象外' },
    ];
    const withPlanSkip: StateFile = { ...state, notes: { ...state.notes, 'e.md': { status: 'skipped' } } };
    const md = renderReportMarkdown(buildReport(withPlanSkip, entries), withPlanSkip);
    expect(md).toContain('- スキップ: 4件');
    expect(md).toContain('## スキップ (4件)');
    expect(md).toContain('- `Canvas/diagram.canvas`: canvas は対象外');
    expect(md).toContain('- `d.md`: 同じパスは 1 件として数える');
    expect(md).toContain('- `e.md`: 移行計画でスキップに指定されています');

    // 走査で対象外にしたファイルだけのとき（テスト用 vault の dry-run と同じ形）
    const onlyScan: StateFile = { ...state, notes: { 'a.md': { status: 'done' } } };
    const md2 = renderReportMarkdown(buildReport(onlyScan, [entries[0]!, entries[2]!]), onlyScan);
    expect(md2).toContain('- スキップ: 2件');
    expect(md2).toContain('## スキップ (2件)');
  });

  it('dry-run のレポートは report.dry-run.md に書き、本番の report.md を上書きしない（#191）', async () => {
    const vault = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'o2n-report-')));
    try {
      await writeReport(vault, buildReport(state, [], { startedAt: 0, finishedAt: 1_000, apiCalls: 1, dryRun: false, before: {} }), state);
      const production = await fs.readFile(reportPath(vault), 'utf8');

      await writeReport(vault, buildReport(state, [], { startedAt: 0, finishedAt: 2_000, apiCalls: 2, dryRun: true, before: {} }), state, true);

      expect(await fs.readFile(reportPath(vault), 'utf8')).toBe(production);
      expect(path.basename(reportPath(vault, true))).toBe('report.dry-run.md');
      expect(await fs.readFile(reportPath(vault, true), 'utf8')).not.toBe(production);
    } finally {
      await fs.rm(vault, { recursive: true, force: true });
    }
  });
});
