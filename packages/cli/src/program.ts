import { Command } from 'commander';
import { scanCommand } from './commands/scan.js';
import { planCommand, PlanInputRequiredError } from './commands/plan.js';
import { migrateCommand } from './commands/migrate.js';
import { resumeCommand } from './commands/resume.js';
import { verifyCommand } from './commands/verify.js';
import { reportCommand } from './commands/report.js';
import { loginCommand, logoutCommand, whoamiCommand } from './commands/login.js';
import { loginWithTokenCommand } from './commands/login-token.js';
import { mcpAllowCommand, mcpDisallowCommand, mcpStatusCommand, mcpWriteCommand } from './commands/mcp.js';

/**
 * o2n のコマンド一式を組み立てる。解析（parseAsync）は呼び出し側が行う。
 *
 * 入口の index.ts から分けてあるのは、説明文に書いたコマンドがこの定義で通ることを
 * テスト（docs-commands.test.ts）から確かめるため。
 */
export function createProgram(version: string): Command {
  const program = new Command();
  program.name('o2n').description('Obsidian vault を Notion へ移行するツール').version(version);

  program
    .command('login')
    .description('Notion のトークンを保存する（NOTION_TOKEN の設定が不要になる）')
    .option('--token', '個人アクセストークン等を入力して保存する。トークンは引数に書かず、プロンプトに貼り付けるか標準入力で渡す')
    // 余分な引数（`login --token ntn_xxx` のように書かれたトークン）を commander がエラー文にそのまま
    // 表示しないよう、ここで受け取って値を出さずに断る
    .allowExcessArguments(true)
    .action(async (opts: { token?: boolean }, cmd: Command) => {
      if (cmd.args.length > 0) {
        console.error(
          'トークンを引数に書かないでください（シェルの履歴に残ります）。`o2n login --token` だけを実行し、表示されたプロンプトに貼り付けてください。' +
            '\n既に実行してしまった場合は、念のためトークンを再発行してください。',
        );
        process.exitCode = 2;
        return;
      }
      process.exitCode = opts.token ? await loginWithTokenCommand() : await loginCommand();
    });

  program
    .command('logout')
    .description('Notionとの連携を解除する')
    .action(async () => {
      process.exitCode = await logoutCommand();
    });

  program
    .command('whoami')
    .description('現在連携中のNotionワークスペースを表示する')
    .action(async () => {
      process.exitCode = await whoamiCommand();
    });

  const mcp = program
    .command('mcp')
    .description('MCP サーバー（Claude のプラグイン）の許可 vault・書き込み許可を保存する。Cowork など設定画面の無い環境向け');

  mcp
    .command('allow')
    .description('MCP サーバーがこの vault を読むことを許可する（ターミナルから実行したときのみ）')
    .argument('<vaultPath>', 'Obsidian vaultのパス')
    .action(async (vaultPath: string) => {
      process.exitCode = await mcpAllowCommand(vaultPath);
    });

  mcp
    .command('disallow')
    .description('vault の許可を取り消す')
    .argument('<vaultPath>', 'Obsidian vaultのパス')
    .action(async (vaultPath: string) => {
      process.exitCode = await mcpDisallowCommand(vaultPath);
    });

  mcp
    .command('write')
    .description('Notion への書き込みを on（確認フレーズを設定、ターミナルから実行したときのみ）/ off にする')
    .argument('<mode>', 'on | off')
    .action(async (mode: string) => {
      process.exitCode = await mcpWriteCommand(mode);
    });

  mcp
    .command('status')
    .description('保存された設定と、実際に使われる設定を表示する（確認フレーズの値は表示しない）')
    .action(async () => {
      process.exitCode = await mcpStatusCommand();
    });

  program
    .command('scan')
    .description('vaultを走査してインベントリを表示する（読み取りのみ）')
    .argument('<vaultPath>', 'Obsidian vaultのパス')
    .option('--verbose', '詳細ログを表示')
    .option('--json', '結果を JSON で出力する')
    .action(async (vaultPath: string, opts: { verbose?: boolean; json?: boolean }) => {
      await scanCommand(vaultPath, opts);
    });

  program
    .command('plan')
    .description('移行計画を対話式に生成する')
    .argument('<vaultPath>', 'Obsidian vaultのパス')
    .option('--out <path>', '計画ファイルの出力先')
    .option('--parent <pageId>', '移行先のNotion親ページID')
    .option('--yes', 'DB化提案をすべて自動承認する')
    .option('--embed-mode <mode>', 'ノート埋め込み ![[Note]] の扱い: link（既定、リンクに降格）| inline（本文をその場に展開）')
    .option('--link-style <style>', 'ノート間リンクの形式: mention（既定、Notion のバックリンクに現れる）| link（URL リンク）')
    .option('--no-inline-fields', 'データベースモードで Dataview のインラインフィールド（key:: value）をプロパティにしない')
    .action(async (vaultPath: string, opts: { out?: string; parent?: string; yes?: boolean; embedMode?: string; linkStyle?: string; inlineFields?: boolean }) => {
      if (opts.embedMode !== undefined && opts.embedMode !== 'link' && opts.embedMode !== 'inline') {
        console.error(`--embed-mode は link または inline を指定してください（指定値: ${opts.embedMode}）`);
        process.exitCode = 2;
        return;
      }
      if (opts.linkStyle !== undefined && opts.linkStyle !== 'mention' && opts.linkStyle !== 'link') {
        console.error(`--link-style は mention または link を指定してください（指定値: ${opts.linkStyle}）`);
        process.exitCode = 2;
        return;
      }
      try {
        await planCommand(vaultPath, { ...opts, embedMode: opts.embedMode as 'link' | 'inline' | undefined, linkStyle: opts.linkStyle as 'mention' | 'link' | undefined });
      } catch (err) {
        if (err instanceof PlanInputRequiredError) {
          console.error(err.message);
          process.exitCode = 2;
          return;
        }
        throw err;
      }
    });

  program
    .command('migrate')
    .description('移行を実行する')
    .argument('<vaultPath>', 'Obsidian vaultのパス')
    .option('--plan <path>', '計画ファイルのパス（省略時は <vaultPath>/.o2n/plan.json）')
    .option('--parent <pageId>', '移行先のNotion親ページID（計画ファイルの値を上書き）')
    .option('--dry-run', '書き込みAPIを呼ばずに計画のみ出力する')
    .option('--verbose', '詳細ログを表示')
    .option('--quiet', '進捗表示を抑え、結果の要約だけを出す')
    .action(async (vaultPath: string, opts: { plan?: string; parent?: string; dryRun?: boolean; verbose?: boolean; quiet?: boolean }) => {
      const code = await migrateCommand(vaultPath, opts);
      process.exitCode = code;
    });

  program
    .command('resume')
    .description('中断した移行を再開する')
    .argument('<vaultPath>', 'Obsidian vaultのパス')
    .option('--verbose', '詳細ログを表示')
    .option('--quiet', '進捗表示を抑え、結果の要約だけを出す')
    .action(async (vaultPath: string, opts: { verbose?: boolean; quiet?: boolean }) => {
      const code = await resumeCommand(vaultPath, opts);
      process.exitCode = code;
    });

  program
    .command('verify')
    .description('移行後検証（件数照合・未解決リンク数）。--deep で Notion の実ページと照合する')
    .argument('<vaultPath>', 'Obsidian vaultのパス')
    .option('--deep', 'Notion の実ページを取得し、ページの存在・プレースホルダー残り・添付数を照合する（読み取りのみ）')
    .option('--json', '結果を JSON で出力する')
    .action(async (vaultPath: string, opts: { deep?: boolean; json?: boolean }) => {
      const code = await verifyCommand(vaultPath, opts);
      process.exitCode = code;
    });

  program
    .command('report')
    .description('レポートを表示する')
    .argument('<vaultPath>', 'Obsidian vaultのパス')
    .action(async (vaultPath: string) => {
      const code = await reportCommand(vaultPath);
      process.exitCode = code;
    });

  return program;
}
