import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CommanderError, type Command } from 'commander';
import { describe, expect, it } from 'vitest';
import { createProgram } from './program.js';

/**
 * 説明文に書いた o2n のコマンドが、この CLI の定義でそのまま通ることを確かめる（#325）。
 *
 * 対象は、利用者や Claude が読む文書：リポジトリの README と、Claude のプラグイン（plugin/、plugin-mcp/）の
 * README・スキル。MCP なしのプラグイン（plugin/）では、スキルに書いたコマンドを Claude がそのまま実行するので、
 * 無いサブコマンドや、別のサブコマンドのオプションを書くと、利用者の手元で初めて失敗する。
 *
 * コマンドは CLI と同じ定義（createProgram）に解析させる。動作（action）は空に差し替えるので、
 * ファイルにも Notion にも触れない。
 */
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** 文書に書かれたコマンド 1 つ */
interface Written {
  file: string;
  line: number;
  /** `npx @tk_wfl/o2n-cli` や `o2n` のあとに続く部分 */
  args: string[];
  /**
   * true: `npx @tk_wfl/o2n-cli …` や、コードブロックの行頭の `o2n …` と書いた、そのまま実行する形。
   * 引数も足りている必要がある。
   * false: 文中の `o2n login --token` や、コマンド一覧の表のように、引数を省いてよい書き方
   */
  complete: boolean;
}

async function markdownFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(path.join(repoRoot, dir), { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) files.push(...(await markdownFiles(rel)));
    else if (entry.name.endsWith('.md')) files.push(rel);
  }
  return files.sort();
}

async function documents(): Promise<{ file: string; text: string }[]> {
  const files = ['README.md', 'README.en.md', ...(await markdownFiles('plugin')), ...(await markdownFiles('plugin-mcp'))];
  return Promise.all(files.map(async (file) => ({ file, text: await fs.readFile(path.join(repoRoot, file), 'utf-8') })));
}

/** 引用符で囲んだ部分と、`<vault のパス>` のような置き場所は、空白を含んでいても 1 つの引数として数える */
function tokenize(rest: string): string[] {
  const withoutComment = rest.replace(/\s+#.*$/, '');
  return [...withoutComment.matchAll(/"[^"]*"|<[^>]*>|\S+/g)].map((m) => m[0].replace(/^"(.*)"$/, '$1'));
}

/** `<command>` や `…` のように、特定のコマンドを指していない書き方 */
function isGeneric(args: string[]): boolean {
  return args.length === 0 || /^(<|…)/.test(args[0]!);
}

const lineOf = (text: string, index: number) => text.slice(0, index).split('\n').length;

const topLevelCommands = new Set(createProgram('0.0.0').commands.map((command) => command.name()));

/**
 * `npx @tk_wfl/o2n-cli …` と、コードブロックの行頭の `o2n …`（MCP なしのプラグインのスキルは、利用者が入れた
 * o2n をこの形で呼ぶ、#359）と、文中の `o2n …`、`o2n` を省いて書いた `verify --deep` のような一部。
 * `o2n` を省いた書き方は、コマンド名で始まり、あとに何か続くものだけを拾う（`report` や `plan.json` は拾わない）
 */
function writtenCommands(file: string, text: string): Written[] {
  const found: Written[] = [];
  for (const m of text.matchAll(/npx[ \t]+(?:-y[ \t]+)?@tk_wfl\/o2n-cli(?:@[^\s`]+)?[ \t]+([^\n`]+)/g)) {
    const args = tokenize(m[1]!);
    if (!isGeneric(args)) found.push({ file, line: lineOf(text, m.index), args, complete: true });
  }
  for (const block of text.matchAll(/^```[^\n]*\n([\s\S]*?)^```/gm)) {
    const start = block.index + block[0].indexOf('\n') + 1;
    for (const m of block[1]!.matchAll(/^o2n[ \t]+([^\n]+)$/gm)) {
      const args = tokenize(m[1]!);
      if (!isGeneric(args)) found.push({ file, line: lineOf(text, start + m.index), args, complete: true });
    }
  }
  for (const m of text.matchAll(/`([^`\n]+)`/g)) {
    const words = tokenize(m[1]!);
    const args = words[0] === 'o2n' ? words.slice(1) : words;
    const named = words[0] === 'o2n' || (args.length >= 2 && topLevelCommands.has(args[0]!));
    if (named && !isGeneric(args)) found.push({ file, line: lineOf(text, m.index), args, complete: false });
  }
  return found;
}

/**
 * README の「コマンド一覧」の表。1 列目のコマンドと、3 列目の「主なオプション」を 1 つずつ組み合わせて返す
 * （`plan <vault>` の行の `--yes` なら `plan <vault> --yes`）。
 */
function commandTable(file: string, text: string): Written[] {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^## .*(コマンド一覧|Commands)\s*$/.test(l));
  if (start < 0) return [];
  const found: Written[] = [];
  for (let i = start + 1; i < lines.length && !lines[i]!.startsWith('## '); i += 1) {
    const cells = lines[i]!.split('|').map((c) => c.trim());
    // | `scan <vault>` | 役割 | `--verbose` `--json` |
    if (cells.length < 5 || !cells[1]!.startsWith('`')) continue;
    const commands = [...cells[1]!.matchAll(/`([^`]+)`/g)].map((m) => tokenize(m[1]!));
    const options = [...cells[3]!.matchAll(/`(--[^`]+)`/g)].map((m) => tokenize(m[1]!));
    for (const command of commands) {
      found.push({ file, line: i + 1, args: command, complete: true });
      for (const option of options) found.push({ file, line: i + 1, args: [...command, ...option], complete: true });
    }
  }
  return found;
}

/** CLI と同じ定義を、動作だけ空にして組み立てる */
function parser(): Command {
  const program = createProgram('0.0.0');
  const prepare = (command: Command) => {
    command.exitOverride();
    command.configureOutput({ writeOut: () => {}, writeErr: () => {} });
    // 動作を持つのは末端のコマンドだけ（`mcp` のように下にコマンドを持つものは、単独では使い方を出して終わる）
    if (command.commands.length === 0) command.action(() => {});
    command.commands.forEach(prepare);
  };
  prepare(program);
  return program;
}

/** 通れば null、通らなければ commander のエラーコード（commander.unknownOption など） */
async function problem(args: string[]): Promise<string | null> {
  try {
    await parser().parseAsync(args, { from: 'user' });
    return null;
  } catch (err) {
    if (err instanceof CommanderError) return err.code;
    throw err;
  }
}

async function check(written: Written): Promise<string | null> {
  const code = await problem(written.args);
  // `o2n --version` は、バージョンを出して終わる
  if (code === 'commander.version') return null;
  // 引数を省いてよい書き方では、引数が足りないことだけは問わない（無いコマンドや無いオプションは先に見つかる）
  if (!written.complete && code === 'commander.missingArgument') return null;
  return code;
}

const describeWritten = (w: Written) => `${w.file}:${w.line}: o2n ${w.args.join(' ')}`;

/** 末端のコマンドを `mcp allow` の形で並べる */
function leafCommands(command: Command, prefix: string[] = []): string[] {
  if (command.commands.length === 0) return [prefix.join(' ')];
  return command.commands.flatMap((child) => leafCommands(child, [...prefix, child.name()]));
}

describe('説明文に書いた o2n のコマンド（#325）', () => {
  it('README・プラグインの README・スキルに書いたコマンドは、CLI の定義で通る', async () => {
    const written = (await documents()).flatMap(({ file, text }) => writtenCommands(file, text));
    // 探し方が壊れて 1 件も見ていない、ということがないように
    expect(written.filter((w) => w.complete).length).toBeGreaterThanOrEqual(20);
    expect(written.filter((w) => !w.complete).length).toBeGreaterThanOrEqual(5);
    const failures: string[] = [];
    for (const w of written) {
      const code = await check(w);
      if (code !== null) failures.push(`${describeWritten(w)} -> ${code}`);
    }
    expect(failures).toEqual([]);
  });

  it('MCP なしのプラグイン（plugin/）のスキルは、移行の各段階のコマンドを書いている', async () => {
    const text = await fs.readFile(path.join(repoRoot, 'plugin', 'skills', 'migrate-vault', 'SKILL.md'), 'utf-8');
    const used = new Set(writtenCommands('SKILL.md', text).map((w) => w.args[0]));
    for (const name of ['whoami', 'login', 'scan', 'plan', 'migrate', 'resume', 'verify', 'report']) {
      expect(used, name).toContain(name);
    }
  });

  it.each(['README.md', 'README.en.md'])('%s のコマンド一覧の表は、CLI のコマンドとオプションに合っている', async (file) => {
    const text = await fs.readFile(path.join(repoRoot, file), 'utf-8');
    const rows = commandTable(file, text);
    expect(rows.length).toBeGreaterThan(0);
    const failures: string[] = [];
    for (const w of rows) {
      const code = await check(w);
      if (code !== null) failures.push(`${describeWritten(w)} -> ${code}`);
    }
    expect(failures).toEqual([]);

    // コマンドを足したら、表にも足す
    const listed = new Set(rows.map((w) => (w.args[0] === 'mcp' ? w.args.slice(0, 2).join(' ') : w.args[0])));
    expect([...listed].sort()).toEqual(leafCommands(createProgram('0.0.0')).sort());
  });

  it('文中に単独で書いたオプション（`--dry-run` など）は、どれかのコマンドにある', async () => {
    const known = new Set<string>();
    const collect = (command: Command) => {
      for (const option of command.options) if (option.long) known.add(option.long);
      command.commands.forEach(collect);
    };
    collect(createProgram('0.0.0'));
    const mentioned = (await documents()).flatMap(({ file, text }) =>
      [...text.matchAll(/`(--[a-z][a-z-]*)[^`]*`/g)].map((m) => ({ file, line: lineOf(text, m.index), option: m[1]! })),
    );
    expect(mentioned.length).toBeGreaterThan(0);
    const unknown = mentioned.filter((m) => !known.has(m.option)).map((m) => `${m.file}:${m.line}: ${m.option}`);
    expect(unknown).toEqual([]);
  });

  it('この確かめ方は、通らないコマンドを見つける', async () => {
    expect(await problem(['migrate', '<vault>', '--dry-run', '--quiet'])).toBeNull();
    expect(await problem(['mcp', 'allow', '/path/to/vault'])).toBeNull();
    // 別のサブコマンドのオプション
    expect(await problem(['migrate', '<vault>', '--deep'])).toBe('commander.unknownOption');
    expect(await problem(['scan', '<vault>', '--yes'])).toBe('commander.unknownOption');
    // 無いコマンド
    expect(await problem(['frobnicate'])).toBe('commander.unknownCommand');
    expect(await problem(['mcp', 'frobnicate'])).toBe('commander.unknownCommand');
    // 引数の過不足
    expect(await problem(['verify', '--deep'])).toBe('commander.missingArgument');
    expect(await problem(['scan', 'a', 'b'])).toBe('commander.excessArguments');
    expect(await problem(['plan', '<vault>', '--parent'])).toBe('commander.optionMissingArgument');
    // 引数を省いてよい書き方でも、無いオプションは見つける
    const fragment = (args: string[]) => check({ file: 'x', line: 1, args, complete: false });
    expect(await fragment(['mcp', 'allow'])).toBeNull();
    expect(await fragment(['verify', '--dry-run'])).toBe('commander.unknownOption');
    expect(await fragment(['mcp'])).not.toBeNull();
  });
});
