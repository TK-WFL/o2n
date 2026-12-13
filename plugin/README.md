# o2n: Obsidian to Notion

o2n moves an Obsidian vault into a Notion workspace while you talk with Claude. Folders become a page tree or databases, and `[[wikilinks]]` become page mentions that show up as backlinks. Frontmatter and Dataview `key:: value` fields become database properties. Images and other attachments are uploaded to Notion.

You can scan the vault and review the plan first. A dry run shows what would happen without touching Notion. Runs are resumable: if a run stops, the next one continues where it left off, and notes you moved, renamed or edited later update the same Notion pages.

This plugin has no MCP server. Its skill teaches Claude to run the o2n command-line tool for you, one command at a time, and Claude Code asks you before each command. If you prefer tools to shell commands, or use Cowork, install the full edition, [o2n-mcp](#full-edition-with-an-mcp-server-o2n-mcp), instead.

Full documentation lives in the [o2n repository](https://github.com/TK-WFL/o2n#readme). The Japanese guide is the main README there.

## Where it works

| Surface | Works? |
|---|---|
| Claude Code (terminal, IDE, desktop Code tab) | Yes. Claude runs the commands on your computer and asks you first. |
| Cowork | Use [o2n-mcp](https://github.com/TK-WFL/o2n/tree/main/plugin-mcp) instead. Cowork runs commands in an isolated sandbox, which can't see the Notion token saved in your home folder. |
| Chat on claude.ai, desktop and mobile | No. |

The o2n command-line tool needs Node.js 22.22.2 or later (24.15 or later on Node 24).

## Installing

Install o2n from the plugin directory, or add the [o2n repository](https://github.com/TK-WFL/o2n) as a plugin marketplace by its GitHub name in Claude Code:

```text
/plugin marketplace add TK-WFL/o2n
/plugin install o2n@o2n
```

## Before you start: save your Notion token

Claude never asks for your token. Save it once in a terminal of your own:

```bash
npx -y @tk_wfl/o2n-cli@0.8.1 login --token
```

It asks for the token without showing it, checks it with Notion and saves it in `~/.o2n/credentials.json`, readable only by you. A personal access token is recommended: in Notion, open Developers, then Personal access tokens, then New token. It writes with your own permissions, so you do not need to connect pages to an integration. To remove the saved token, run `npx -y @tk_wfl/o2n-cli@0.8.1 logout`.

## How to use it

Ask Claude something like "Migrate my vault at /Users/me/Notes to this Notion page", and give it the page URL. Claude then works through these steps, and you approve each command:

1. It scans the vault and shows the folders, notes and attachments it found.
2. It writes a plan into the vault and tells you which folders o2n suggests turning into databases.
3. It runs a dry run and reports what would be created. Nothing is written to Notion.
4. When you say yes, it runs the real migration. If the run stops, it can resume where it left off.
5. It checks the result against Notion and shows the report.

## Full edition with an MCP server (o2n-mcp)

The same repository has a second plugin, [o2n-mcp](https://github.com/TK-WFL/o2n/tree/main/plugin-mcp). It runs o2n as a local MCP server, so Claude calls its tools instead of shell commands. It adds:

- a list of vaults o2n may read, refusing every other folder,
- writing to Notion off by default,
- a confirmation phrase that Claude must pass before a real migration,
- support for Cowork, with a one-time setup in a terminal.

Install it from the o2n marketplace in Claude Code:

```text
/plugin marketplace add TK-WFL/o2n
/plugin install o2n-mcp@o2n
```

Earlier versions of the `o2n` plugin in this marketplace started the MCP server themselves. That edition is now `o2n-mcp`, so install it to keep using the tools.

## What the plugin runs, reads, writes and sends

- **Runs**: nothing by itself. The plugin has no MCP server, hooks or scripts. Its skill tells Claude to run `npx -y @tk_wfl/o2n-cli@0.8.1 <command>`, always with that exact version, through Claude Code's Bash tool, which asks you first. npx downloads that package and its dependencies from the npm registry. The package is published from the public repository with npm provenance.
- **Reads**:
  - Markdown notes and attachments inside the vault you name.
  - `~/.o2n/credentials.json`, the token you saved with `login --token`.
- **Writes, inside the vault**: a `.o2n/` folder with the plan, the migration state and the reports.
- **Writes, in your home folder**: `~/.o2n/credentials.json` when you run `login --token`, and the key that signs the migration state.
- **Sends**: note content, properties and attachments go only to the Notion API at `api.notion.com`, using your token. o2n has no telemetry and no other network destinations.
- **Shows Claude**: the output of each command, such as counts, folder names, note paths, the plan, progress, the report and error messages. The commands don't print the full text of your notes.
- **Changes in Notion**: it creates pages, databases and file uploads under the parent page you choose. When a note changed since the last run, it replaces that page's content with the new version. It never deletes or trashes Notion pages.

## Privacy

o2n sends nothing to its developer and has no telemetry. See the [privacy policy](https://github.com/TK-WFL/o2n/blob/main/PRIVACY.md) for what it reads, sends and stores, and how to delete it.

## License

MIT. See [LICENSE](LICENSE).

---

**日本語**：Obsidian の vault を、Claude との会話から Notion へ移行するプラグインです。フォルダ構成、ウィキリンク、frontmatter、Dataview のフィールド、添付ファイルを保ったまま移します。dry run で確認してから本実行でき、途中で止まっても続きから再開できます。このプラグインは MCP サーバーを持たず、Claude が o2n のコマンドを 1 つずつ確認を取りながら実行します（Claude Code 向け）。MCP サーバー付きの完全版 [o2n-mcp](https://github.com/TK-WFL/o2n/tree/main/plugin-mcp) は、許可した vault だけを読み、本実行に確認フレーズを求め、Cowork でも使えます。`/plugin marketplace add TK-WFL/o2n` のあと `/plugin install o2n-mcp@o2n` で入れられます。設定と使い方の詳細は [リポジトリの README](https://github.com/TK-WFL/o2n#readme) を見てください。
