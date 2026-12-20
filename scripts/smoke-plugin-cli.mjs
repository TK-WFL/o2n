#!/usr/bin/env node
// MCP なしの Claude プラグイン（plugin/、o2n）のスキルが想定する CLI のバージョンが npm にあって起動することを確かめる（#317、#359）。
//
// スキルは利用者が入れた `o2n` を使い、「written for o2n <version>」と書いたバージョンより古ければ更新を頼む。
// そのバージョンを `npx -y @tk_wfl/o2n-cli@<version> --version` で空のフォルダから起動する。npx は固定した
// バージョンを npm から取得するので、まだ公開されていなければ失敗する（npx を使うのはこの確認だけで、
// プラグインの文には書かない）。
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pluginRoot = path.join(repoRoot, 'plugin');
const skill = await fs.readFile(path.join(pluginRoot, 'skills', 'migrate-vault', 'SKILL.md'), 'utf-8');
const versions = new Set([...skill.matchAll(/written for o2n (\d+\.\d+\.\d+)/g)].map((m) => m[1]));
if (versions.size !== 1) {
  console.error(`smoke test failed: expected one o2n version in the skill, found ${[...versions].join(', ') || 'none'}`);
  process.exit(1);
}
const [expected] = versions;
const spec = `@tk_wfl/o2n-cli@${expected}`;

// 利用者のホーム（~/.o2n）に触れないよう、空のホームで起動する。作業フォルダも空にする
// （リポジトリの中で npx を実行すると、npm から取らずにワークスペースのパッケージを使ってしまう）
const home = await fs.mkdtemp(path.join(os.tmpdir(), 'o2n-smoke-cli-'));
// npm のプロキシや証明書の設定は引き継ぎ、o2n の設定（トークンなど）は渡さない
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(NOTION_TOKEN|O2N_)/.test(key)));
try {
  const { stdout } = await promisify(execFile)('npx', ['-y', spec, '--version'], {
    cwd: home,
    env: { ...env, HOME: home, USERPROFILE: home },
    timeout: 120_000,
    shell: process.platform === 'win32',
  });
  const version = stdout.trim();
  if (version !== expected) {
    console.error(`smoke test failed: ${spec} printed version ${version}`);
    process.exitCode = 1;
  } else {
    console.log(`cli: ${spec} -> ${version}`);
  }
} catch (err) {
  console.error(`smoke test failed: ${spec} did not start: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await fs.rm(home, { recursive: true, force: true });
}
