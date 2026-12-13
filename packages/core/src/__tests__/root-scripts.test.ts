import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * ルートの npm スクリプトが、新しく clone した状態（dist が無い状態）でも通る順にビルドすることを確かめる（#345）。
 *
 * cli と mcp-server は core の dist の型を読む。`--workspaces` はワークスペースを名前順（cli → core → …）に
 * 回すので、core より先に cli をビルドして失敗する。CI は core を先にビルドするので、順番が崩れても赤くならない。
 */
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const CORE_NAME = '@tk_wfl/o2n-core';
const BUILD_CORE_RE = /^npm run build (?:-w|--workspace) packages\/core$/;

interface PackageJson {
  name?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
}

async function readJson(file: string): Promise<PackageJson> {
  return JSON.parse(await fs.readFile(file, 'utf-8')) as PackageJson;
}

async function workspaces(): Promise<{ dir: string; pkg: PackageJson }[]> {
  const dirs = (await fs.readdir(path.join(repoRoot, 'packages'))).sort();
  const out: { dir: string; pkg: PackageJson }[] = [];
  for (const dir of dirs) {
    const file = path.join(repoRoot, 'packages', dir, 'package.json');
    const exists = await fs.stat(file).then(() => true, () => false);
    if (exists) out.push({ dir, pkg: await readJson(file) });
  }
  return out;
}

function segments(script: string): string[] {
  return script.split('&&').map((s) => s.trim());
}

describe('ルートの npm スクリプト（#345）', () => {
  it('core に依存するワークスペースがある', async () => {
    const dependents = (await workspaces()).filter(({ pkg }) => pkg.dependencies?.[CORE_NAME] !== undefined);
    expect(dependents.map(({ dir }) => dir)).toEqual(expect.arrayContaining(['cli', 'mcp-server']));
  });

  for (const name of ['build', 'typecheck']) {
    it(`${name} は最初に core をビルドする`, async () => {
      const root = await readJson(path.join(repoRoot, 'package.json'));
      const script = root.scripts?.[name];
      expect(script).toBeDefined();
      expect(segments(script!)[0]).toMatch(BUILD_CORE_RE);
    });
  }

  it('build はビルドスクリプトを持つワークスペースを残らずビルドする', async () => {
    const root = await readJson(path.join(repoRoot, 'package.json'));
    const rest = segments(root.scripts?.build ?? '').slice(1).join(' ');
    for (const { dir, pkg } of await workspaces()) {
      if (dir === 'core' || pkg.scripts?.build === undefined) continue;
      expect(rest, `packages/${dir} がビルドされない`).toMatch(new RegExp(String.raw`(?:-w|--workspace) packages/${dir}(?:\s|$)`));
    }
  });
});
