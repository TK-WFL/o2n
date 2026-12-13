import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import matter from '@11ty/gray-matter';
import { describe, expect, it } from 'vitest';

/**
 * CI の設定のうち、壊れても CI 自身は赤くならないものを確かめる（#331）。
 *
 * - main の保護は、チェックを名前で指定している。ジョブの名前を変えると、そのチェックは二度と報告されず、
 *   どの PR もマージできなくなる。名前が変わったことは、変えた PR の CI には出ない
 * - test-min-node は「CLI が対応する最小の Node.js で動く」ことを確かめるジョブ。engines を上げて
 *   ジョブの版を上げ忘れても（その逆でも）、テストは通ってしまう
 */
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const workflowDir = path.join(repoRoot, '.github', 'workflows');

interface Step {
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}
interface Job {
  name?: string;
  strategy?: unknown;
  steps?: Step[];
}
interface Workflow {
  on?: Record<string, unknown>;
  jobs: Record<string, Job>;
}

/** ワークフローは YAML だけのファイルなので、frontmatter として読ませて YAML の解析を借りる */
async function readWorkflow(fileName: string): Promise<Workflow> {
  const text = await fs.readFile(path.join(workflowDir, fileName), 'utf-8');
  return matter(`---\n${text}\n---\n`).data as Workflow;
}

async function workflowFiles(): Promise<string[]> {
  return (await fs.readdir(workflowDir)).filter((name) => /\.ya?ml$/.test(name)).sort();
}

type Version = [number, number, number];

/** `^22.22.2 || ^24.15.0 || >=26` のような範囲の、それぞれの下限 */
function lowerBounds(range: string): Version[] {
  return range.split('||').map((part) => {
    const m = /^\s*(?:\^|>=)\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?\s*$/.exec(part);
    if (!m) throw new Error(`下限を読み取れない範囲です: ${part.trim()}`);
    return [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)];
  });
}

const compare = (a: Version, b: Version) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

function floor(range: string): Version {
  return lowerBounds(range).sort(compare)[0]!;
}

async function engines(pkg: string): Promise<string> {
  const json = JSON.parse(await fs.readFile(path.join(repoRoot, 'packages', pkg, 'package.json'), 'utf-8')) as {
    engines: { node: string };
  };
  return json.engines.node;
}

describe('CI の設定（#331）', () => {
  // main の保護が必須にしているチェックのうち、このリポジトリのジョブが出すもの。
  // 名前を変えるときは、先に main の保護（Settings > Branches）の側を変える
  it.each([
    ['ci.yml', 'test'],
    ['ci.yml', 'test-min-node'],
    ['codeql.yml', 'analyze'],
  ])('%s のジョブ %s は、必須チェックと同じ名前で PR ごとに報告される', async (fileName, jobId) => {
    const workflow = await readWorkflow(fileName);
    const job = workflow.jobs[jobId];
    expect(job, `${fileName} に ${jobId} が無い`).toBeDefined();
    // name や matrix を付けると、チェックの名前がジョブの ID と変わる（`test (ubuntu-latest)` など）
    expect(job!.name).toBeUndefined();
    expect(job!.strategy).toBeUndefined();
    expect(Object.keys(workflow.on ?? {})).toContain('pull_request');
  });

  it('test-min-node は、CLI の engines の下限と同じ Node.js で、engines を守らせて動かす', async () => {
    const job = (await readWorkflow('ci.yml')).jobs['test-min-node']!;
    const steps = job.steps ?? [];
    const setupNode = steps.find((step) => step.uses?.startsWith('actions/setup-node@'));
    const cliFloor = floor(await engines('cli'));

    expect(String(setupNode?.with?.['node-version'])).toBe(cliFloor.join('.'));
    // --engine-strict が無いと、依存パッケージがこの Node.js に対応していなくても入ってしまう
    expect(steps.map((step) => step.run)).toContain('npm ci --engine-strict');
    expect(steps.map((step) => step.run)).toContain('npm test');
  });

  it('CLI の engines の下限は、CLI が使う core と、同じ版で配る mcp-server の下限より低くない', async () => {
    const cliFloor = floor(await engines('cli'));
    for (const pkg of ['core', 'mcp-server']) {
      expect(compare(cliFloor, floor(await engines(pkg))), pkg).toBeGreaterThanOrEqual(0);
    }
  });

  it('ワークフローが使う外部のアクションは、コミットの SHA で固定している', async () => {
    const files = await workflowFiles();
    expect(files).toEqual(expect.arrayContaining(['ci.yml', 'codeql.yml', 'publish.yml']));
    const unpinned: string[] = [];
    let seen = 0;
    for (const fileName of files) {
      const workflow = await readWorkflow(fileName);
      for (const [jobId, job] of Object.entries(workflow.jobs)) {
        for (const step of job.steps ?? []) {
          if (step.uses === undefined || step.uses.startsWith('./')) continue;
          seen += 1;
          if (!/@[0-9a-f]{40}$/.test(step.uses)) unpinned.push(`${fileName} ${jobId}: ${step.uses}`);
        }
      }
    }
    expect(seen).toBeGreaterThan(0);
    expect(unpinned).toEqual([]);
  });

  it('下限の読み取りは、engines の書き方を正しく読む', () => {
    expect(floor('^22.22.2 || ^24.15.0 || >=26')).toEqual([22, 22, 2]);
    expect(floor('>=26 || ^24.15.0')).toEqual([24, 15, 0]);
    expect(floor('>=22')).toEqual([22, 0, 0]);
    expect(() => floor('22.x')).toThrow();
  });
});
