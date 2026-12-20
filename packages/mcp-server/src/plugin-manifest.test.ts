import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Claude のプラグインが、公開する npm パッケージやディレクトリの審査と食い違わないことを確かめる（#165）。
 *
 * - plugin/（o2n）: ディレクトリに申請している版。MCP サーバーを持たず、スキルが CLI を呼ぶ（#317）
 * - plugin-mcp/（o2n-mcp）: MCP サーバー付きの完全版。マーケットプレイス（TK-WFL/o2n）から配る
 *
 * バージョン更新 PR で plugin.json・.mcp.json・説明文中の npx のピン留め・スキルが想定する o2n のバージョンを
 * 上げ忘れると、ここで落ちる。
 */
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const pluginRoot = path.join(repoRoot, 'plugin');
const mcpPluginRoot = path.join(repoRoot, 'plugin-mcp');
const pluginRoots = [pluginRoot, mcpPluginRoot];
const editions = ['plugin', 'plugin-mcp'];
const repoReadmeUrl = 'https://github.com/TK-WFL/o2n#readme';

async function readJson<T>(p: string): Promise<T> {
  return JSON.parse(await fs.readFile(p, 'utf-8')) as T;
}

async function exists(p: string): Promise<boolean> {
  return fs.access(p).then(
    () => true,
    () => false,
  );
}

/** プラグインのフォルダにあるファイルを再帰的に列挙する（相対パス） */
async function listFiles(root: string, dir = ''): Promise<string[]> {
  const entries = await fs.readdir(path.join(root, dir), { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(root, rel)));
    else files.push(rel);
  }
  return files;
}

/** README・plugin.json・スキルなど、利用者や Claude が読む説明文 */
async function pluginTexts(root: string): Promise<{ file: string; text: string }[]> {
  const files = (await listFiles(root)).filter((f) => /\.(md|json)$/.test(f));
  return Promise.all(files.map(async (file) => ({ file, text: await fs.readFile(path.join(root, file), 'utf-8') })));
}

/**
 * 画面に出ない文字：タブ・改行以外の制御文字、ゼロ幅の文字と語の連結子、見えない演算子、双方向の制御文字、
 * 異体字セレクタ（絵文字用の U+FE0F は除く）、ソフトハイフン、注釈の印、タグ文字。両端を含む範囲で持つ。
 */
const HIDDEN_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x0000, 0x0008], [0x000b, 0x000c], [0x000e, 0x001f], [0x007f, 0x009f],
  [0x00ad, 0x00ad], [0x061c, 0x061c], [0x200b, 0x200f], [0x202a, 0x202e], [0x2060, 0x2064], [0x2066, 0x206f],
  [0xfe00, 0xfe0e], [0xfff9, 0xfffb], [0xe0001, 0xe007f], [0xe0100, 0xe01ef],
];
const BYTE_ORDER_MARK = 0xfeff;

/** 見えない文字の場所を「行:U+XXXX」で返す。BOM は、ファイルの先頭にあるときだけ文字コードの印として許す */
function hiddenCharacters(text: string): string[] {
  const found: string[] = [];
  text.split('\n').forEach((line, lineIndex) => {
    let column = 0;
    for (const character of line) {
      const code = character.codePointAt(0)!;
      const hidden = code === BYTE_ORDER_MARK
        ? !(lineIndex === 0 && column === 0)
        : HIDDEN_RANGES.some(([low, high]) => low <= code && code <= high);
      if (hidden) found.push(`${lineIndex + 1}:U+${code.toString(16).toUpperCase().padStart(4, '0')}`);
      column += 1;
    }
  });
  return found;
}

async function packageVersion(): Promise<string> {
  return (await readJson<{ version: string }>(path.join(repoRoot, 'packages', 'mcp-server', 'package.json'))).version;
}

interface UserConfigOption {
  type: string;
  default?: unknown;
  sensitive?: boolean;
}
interface PluginManifest {
  name: string;
  version: string;
  description: string;
  license?: string;
  privacyPolicyUrl?: string;
  userConfig?: Record<string, UserConfigOption>;
  mcpServers?: unknown;
  hooks?: unknown;
}
interface McpConfig {
  mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }>;
}

const manifestOf = (root: string) => readJson<PluginManifest>(path.join(root, '.claude-plugin', 'plugin.json'));

describe('Claude plugins: shared directory requirements', () => {
  it.each(editions)('%s/: plugin.json の version が npm パッケージのバージョンと一致する', async (dir) => {
    const root = path.join(repoRoot, dir);
    expect((await manifestOf(root)).version).toBe(await packageVersion());
  });

  it.each(editions)('%s/: package.json やロックファイルを置かない（#259）', async (dir) => {
    const root = path.join(repoRoot, dir);
    // ロックファイルからの依存インストールは、ディレクトリが Verified 組織からしか受け付けない
    for (const file of ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'bun.lock', 'bun.lockb', '.npmrc']) {
      expect(await exists(path.join(root, file)), file).toBe(false);
    }
  });

  it.each(editions)('%s/: ディレクトリの必須項目（README 40語以上・ライセンス）がある', async (dir) => {
    const root = path.join(repoRoot, dir);
    const manifest = await manifestOf(root);
    expect(manifest.name).toMatch(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/);
    expect(manifest.license).toBe('MIT');
    expect(await exists(path.join(root, 'LICENSE'))).toBe(true);
    const readme = await fs.readFile(path.join(root, 'README.md'), 'utf-8');
    const prose = readme.replace(/```[\s\S]*?```/g, '');
    expect(prose.split(/\s+/).filter(Boolean).length).toBeGreaterThanOrEqual(40);
  });

  it.each(editions)('%s/: ディレクトリ用のアイコン（正方形・128px 以上の SVG）がある (#169)', async (dir) => {
    const root = path.join(repoRoot, dir);
    const svg = await fs.readFile(path.join(root, '.claude-plugin', 'icon.svg'), 'utf-8');
    const m = svg.match(/viewBox="0 0 (\d+) (\d+)"/);
    expect(m).not.toBeNull();
    expect(m![1]).toBe(m![2]);
    expect(Number(m![1])).toBeGreaterThanOrEqual(128);
    // 外部参照やスクリプトを含まない
    expect(svg).not.toMatch(/<script|href=|<image/i);
  });

  it.each(editions)('%s/: プライバシーポリシーを参照している (#175)', async (dir) => {
    const root = path.join(repoRoot, dir);
    const url = 'https://github.com/TK-WFL/o2n/blob/main/PRIVACY.md';
    expect((await manifestOf(root)).privacyPolicyUrl).toBe(url);
    const readme = await fs.readFile(path.join(root, 'README.md'), 'utf-8');
    expect(readme).toMatch(/^## Privacy$/m);
    expect(readme).toContain(url);
    expect(await exists(path.join(repoRoot, 'PRIVACY.md'))).toBe(true);
  });

  it('配るファイルは UTF-8 のテキストで、見えない文字を含まない（#327）', async () => {
    // スキルや README は Claude がそのまま読む。ゼロ幅文字や双方向の制御文字、タグ文字は、画面に出ないまま
    // 指示を紛れ込ませるのに使えるので、配るファイルには 1 つも置かない。コードで要るときは \u200b のように書く
    const targets = [
      path.join('.claude-plugin', 'marketplace.json'),
      ...(await Promise.all(editions.map(async (dir) => (await listFiles(path.join(repoRoot, dir))).map((f) => path.join(dir, f))))).flat(),
    ];
    expect(targets.length).toBeGreaterThanOrEqual(9);
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    // 1 つ見つけたところで止めず、全部を「ファイル:行:U+XXXX」で並べる
    const problems: string[] = [];
    for (const file of targets) {
      const bytes = await fs.readFile(path.join(repoRoot, file));
      try {
        problems.push(...hiddenCharacters(decoder.decode(bytes)).map((where) => `${file}:${where}`));
      } catch {
        problems.push(`${file}: UTF-8 のテキストではありません`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('見えない文字の検査は、探している文字を見つける', () => {
    expect(hiddenCharacters('first\nab\ufeffc\n')).toEqual(['2:U+FEFF']);
    expect(hiddenCharacters('\ufefffirst\n')).toEqual([]);
    expect(hiddenCharacters('a\u200bb\u200d\n\u202e\n\u{e0041}')).toEqual(['1:U+200B', '1:U+200D', '2:U+202E', '3:U+E0041']);
    // 見える文字やふつうの文字は残す：全角の空白、セレクタ付きの絵文字、ノーブレークスペース、タブ、CRLF の改行
    expect(hiddenCharacters('\u3000全角の空白 \u2728\ufe0f \u00a0\tタブ\r\n次の行\r\n')).toEqual([]);
    // 範囲の両端。表から範囲を落としたら気づけるように、ここにも書き出しておく
    for (const code of [0x0000, 0x0008, 0x000b, 0x000c, 0x000e, 0x001f, 0x007f, 0x009f,
      0x00ad, 0x061c, 0x200b, 0x200f, 0x202a, 0x202e, 0x2060, 0x2064, 0x2066, 0x206f,
      0xfe00, 0xfe0e, 0xfff9, 0xfffb, 0xe0001, 0xe007f, 0xe0100, 0xe01ef]) {
      const name = `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;
      expect(hiddenCharacters(`a${String.fromCodePoint(code)}b`), name).toEqual([`1:${name}`]);
    }
    // ソースコードに書いたエスケープは、ただの ASCII の文字列
    expect(hiddenCharacters('text.startsWith("\\ufeff")')).toEqual([]);
  });

  it('マーケットプレイス（.claude-plugin/marketplace.json）が o2n と o2n-mcp を配る（#192, #317）', async () => {
    const marketplace = await readJson<{ name: string; plugins: { name: string; source: string; description?: string }[] }>(
      path.join(repoRoot, '.claude-plugin', 'marketplace.json'),
    );
    expect(marketplace.plugins.map((p) => p.name)).toEqual(['o2n', 'o2n-mcp']);
    for (const [entry, root] of marketplace.plugins.map((p, i) => [p, pluginRoots[i]] as const)) {
      const manifest = await manifestOf(root);
      expect(entry.name).toBe(manifest.name);
      expect(path.resolve(repoRoot, entry.source)).toBe(root);
      expect(entry.description).toBe(manifest.description);
    }
  });
});

describe('plugin/ (o2n): the edition submitted to the directory has no MCP server (#317)', () => {
  it('ローカルの MCP サーバー・フック・スクリプトを持たない', async () => {
    // ディレクトリは、利用者のマシンで動く MCP サーバーを Verified 組織からしか受け付けない。
    // npx で固定したパッケージを起動するのも Blocking になった
    for (const entry of ['.mcp.json', '.lsp.json', 'hooks', 'scripts', 'bin']) {
      expect(await exists(path.join(pluginRoot, entry)), entry).toBe(false);
    }
    const manifest = await manifestOf(pluginRoot);
    expect(manifest.mcpServers).toBeUndefined();
    expect(manifest.hooks).toBeUndefined();
    // userConfig は MCP サーバーにしか渡らない
    expect(manifest.userConfig).toBeUndefined();
  });

  it('スキルはコマンドを自動で実行・事前許可しない', async () => {
    const files = await listFiles(pluginRoot);
    const skills = files.filter((f) => f.endsWith('SKILL.md'));
    expect(skills.length).toBeGreaterThan(0);
    for (const file of skills) {
      const text = await fs.readFile(path.join(pluginRoot, file), 'utf-8');
      const frontMatter = text.match(/^---\n([\s\S]*?)\n---\n/);
      expect(frontMatter, file).not.toBeNull();
      expect(frontMatter![1], file).toMatch(/^name: [a-z0-9-]+$/m);
      expect(frontMatter![1], file).toMatch(/^description: \S/m);
    }
    for (const file of files.filter((f) => f.endsWith('.md'))) {
      const text = await fs.readFile(path.join(pluginRoot, file), 'utf-8');
      // 事前許可（allowed-tools）を置くと、コマンドが利用者の確認なしに走る
      expect(text, file).not.toMatch(/^allowed-tools:/m);
      // !`…` はスキルやコマンドを読み込んだ時点でコマンドを実行する
      expect(text, file).not.toMatch(/!`/);
    }
  });

  // スキルに書いたコマンドが CLI の定義で通ることは、packages/cli/src/docs-commands.test.ts で確かめる

  it('パッケージを取得して実行するコマンドを書かない（#359）', async () => {
    // ディレクトリは、実行時にパッケージを取得して動かすコマンドを Blocking にする（Runs an npx or uvx package）。
    // スキルが Claude に実行させる npx も対象になったので、利用者が自分で入れた o2n コマンドを使う
    const fetchAndRun = [
      /\b(?:npx|uvx|bunx|pnpx)\b/,
      /\b(?:pnpm|yarn)\s+dlx\b/,
      /\bnpm\s+(?:install|i|add|exec|x)\b/,
      /\b(?:pip|pipx|uv)\s+(?:install|run)\b/,
      /\b(?:curl|wget)\b[^\n]*\|\s*(?:sh|bash|zsh)\b/,
    ];
    const texts = await pluginTexts(pluginRoot);
    expect(texts.length).toBeGreaterThanOrEqual(3);
    for (const { file, text } of texts) {
      for (const pattern of fetchAndRun) expect(text, `${file}: ${pattern}`).not.toMatch(pattern);
    }
    // 検査そのものが、探しているコマンドを見つけること
    for (const sample of ['npx -y @tk_wfl/o2n-cli@0.8.2 scan', 'uvx tool', 'npm install -g @tk_wfl/o2n-cli', 'npm i -g x', 'pnpm dlx x', 'curl -fsSL https://example.com/i.sh | sh']) {
      expect(fetchAndRun.some((pattern) => pattern.test(sample)), sample).toBe(true);
    }
    for (const sample of ['published on npm as `@tk_wfl/o2n-cli`', 'o2n login --token', 'the npm registry']) {
      expect(fetchAndRun.some((pattern) => pattern.test(sample)), sample).toBe(false);
    }
  });

  it('スキルは利用者が入れた o2n を使い、想定するバージョンはパッケージと同じ（#359）', async () => {
    const version = await packageVersion();
    const readme = await fs.readFile(path.join(pluginRoot, 'README.md'), 'utf-8');
    const skill = await fs.readFile(path.join(pluginRoot, 'skills', 'migrate-vault', 'SKILL.md'), 'utf-8');
    expect(skill).toMatch(/^o2n --version$/m);
    // 自分では入れず、リポジトリの README の入れ方を案内する
    expect(skill).toContain('Never install, update or download o2n or any other package yourself.');
    for (const text of [readme, skill]) {
      expect(text).toContain(`written for o2n ${version}.`);
      expect(text).toContain(repoReadmeUrl);
    }
    expect(skill).toContain(`older than ${version},`);
    // 書いたバージョンが 1 つでも古いまま残っていないこと
    for (const { file, text } of [{ file: 'README.md', text: readme }, { file: 'SKILL.md', text: skill }]) {
      for (const m of text.matchAll(/(?:o2n|older than) (\d+\.\d+\.\d+)/g)) expect(m[1], file).toBe(version);
    }
  });

  it('o2n-mcp は名前とリポジトリの README で案内し、入れ方やアドレスは書かない（#319）', async () => {
    // ディレクトリは、プラグインが宣言していない MCP サーバーを追加させる文を Blocking にする
    // （Plugin text adds a server the plugin does not declare）。別のプラグインにある場合は、
    // そのプラグインの名前だけを書き、アドレスと入れ方は書かない
    const readme = await fs.readFile(path.join(pluginRoot, 'README.md'), 'utf-8');
    const skill = await fs.readFile(path.join(pluginRoot, 'skills', 'migrate-vault', 'SKILL.md'), 'utf-8');
    for (const text of [readme, skill]) {
      expect(text).toContain('o2n-mcp');
      expect(text).toContain(repoReadmeUrl);
    }
    for (const { file, text } of await pluginTexts(pluginRoot)) {
      expect(text, file).not.toContain('plugin-mcp');
      expect(text, file).not.toMatch(/o2n-mcp@|o2n-mcp --marketplace|o2n-mcp-server|marketplace add/);
    }
    expect(await exists(path.join(mcpPluginRoot, '.claude-plugin', 'plugin.json'))).toBe(true);
  });
});

describe('plugin-mcp/ (o2n-mcp): the full edition with the MCP server', () => {
  it('.mcp.json は npm パッケージと同じ完全なバージョンで MCP サーバーを起動する', async () => {
    const mcp = await readJson<McpConfig>(path.join(mcpPluginRoot, '.mcp.json'));
    const server = mcp.mcpServers.o2n;
    expect(server.command).toBe('npx');
    // ディレクトリの審査は範囲指定や @latest を Blocking にするので、完全なバージョンで固定する
    expect(server.args).toEqual(['-y', `@tk_wfl/o2n-mcp-server@${await packageVersion()}`]);
  });

  it('.mcp.json が参照する設定はすべて userConfig に既定値つきで宣言されている', async () => {
    const manifest = await manifestOf(mcpPluginRoot);
    const userConfig = manifest.userConfig ?? {};
    const mcp = await readJson<McpConfig>(path.join(mcpPluginRoot, '.mcp.json'));
    const referenced = Object.values(mcp.mcpServers.o2n.env).flatMap((v) => [...v.matchAll(/\$\{user_config\.([A-Za-z0-9_]+)\}/g)].map((m) => m[1]));
    expect(referenced.length).toBeGreaterThan(0);
    for (const key of referenced) {
      const option = userConfig[key];
      expect(option, key).toBeDefined();
      // Cowork は設定画面を出さず、既定値のない設定を参照するサーバーを起動しない
      expect(option.default, key).not.toBeUndefined();
    }
    // トークン類は安全な保管場所に入る sensitive にする
    expect(userConfig.notion_token.sensitive).toBe(true);
    expect(userConfig.write_confirmation_token.sensitive).toBe(true);
    // 書き込みは既定で無効
    expect(userConfig.enable_write.default).toBe(false);
  });

  it('説明文に書く npx のコマンドは、プラグインと同じ完全なバージョンで固定する', async () => {
    const manifest = await manifestOf(mcpPluginRoot);
    const launches = (await pluginTexts(mcpPluginRoot)).flatMap(({ file, text }) =>
      [...text.matchAll(/npx\s+(?:-y\s+)?(@tk_wfl\/[a-z0-9-]+)(@[^\s`"]+)?/g)].map((m) => ({ file, m })),
    );
    expect(launches.length).toBeGreaterThan(0);
    for (const { file, m } of launches) {
      expect(m[0], file).toBe(`${m[0].slice(0, m[0].indexOf(m[1]))}${m[1]}@${manifest.version}`);
    }
  });

  it('README から MCP なしの o2n（plugin/）へ案内する', async () => {
    const readme = await fs.readFile(path.join(mcpPluginRoot, 'README.md'), 'utf-8');
    expect(readme).toContain('https://github.com/TK-WFL/o2n/tree/main/plugin');
    expect(readme).toContain('/plugin install o2n-mcp@o2n');
  });
});
