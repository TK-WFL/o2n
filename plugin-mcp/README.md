# o2n-mcp: Obsidian to Notion, with an MCP server

o2n moves an Obsidian vault into a Notion workspace while you talk with Claude. Folders become a page tree or databases, and `[[wikilinks]]` become page mentions that show up as backlinks. Frontmatter and Dataview `key:: value` fields become database properties. Images and other attachments are uploaded to Notion.

You can scan the vault and review the plan first. A dry run shows what would happen without touching Notion. Runs are resumable: if a run stops, the next one continues where it left off, and notes you moved, renamed or edited later update the same Notion pages.

This is the full edition of the o2n plugin. It starts o2n as a local MCP server, so Claude calls its tools directly, and it adds a list of allowed vaults, writing off by default and a confirmation phrase for real migrations. The lighter [o2n](https://github.com/TK-WFL/o2n/tree/main/plugin) plugin has no MCP server: Claude runs the o2n command-line tool instead, asking you before each command. You only need one of the two.

Full documentation lives in the [o2n repository](https://github.com/TK-WFL/o2n#readme). The Japanese guide is the main README there.

## Where it works

The plugin starts a local MCP server on your computer, because it has to read your vault from disk.

| Surface | Works? |
|---|---|
| Claude Code (terminal, IDE, desktop Code tab) | Yes. Claude Code asks for the settings below when you enable the plugin. |
| Cowork on your computer | Yes, after a one-time setup in a terminal. Cowork does not show the settings dialog, so save the settings with the commands under "Using it in Cowork". |
| Chat on claude.ai, desktop and mobile | No. Chat does not start local MCP servers. |

The MCP server needs Node.js 22 or later, because it is started with `npx`. The `o2n-cli` commands used for the Cowork setup below need Node.js 22.22.2 or later on 22, 24.15 or later on 24, or 26 and later (Node 23 and 25 are not supported).

## Installing

The [o2n repository](https://github.com/TK-WFL/o2n) is also a plugin marketplace, so you add it by its GitHub name, `TK-WFL/o2n`.

- **Claude Code**: run `/plugin marketplace add TK-WFL/o2n`, then `/plugin install o2n-mcp@o2n`.
- **Cowork**: add `TK-WFL/o2n` as a marketplace where you add plugins, then install o2n-mcp from it. Then follow "Using it in Cowork" below.

Earlier versions of `o2n@o2n` started this MCP server. If you used it that way, run `/plugin uninstall o2n@o2n` and install `o2n-mcp@o2n` instead; `o2n@o2n` 0.8.2 and later no longer has the MCP tools. The values you entered in the old plugin's settings dialog do not carry over, so enter them again when you enable o2n-mcp. Settings you saved with the o2n command-line tool keep working.

## Settings

| Setting | What it does |
|---|---|
| Allowed vault paths | Absolute paths of the vaults o2n may read, separated by commas. Every other folder is refused. |
| Notion token | A Notion personal access token, which is recommended, or an internal integration token. It is stored in your system's secure credential store. Leave it empty to use a token you saved with `npx @tk_wfl/o2n-cli@0.8.2 login --token`. |
| Allow writing to Notion | Off by default. While it is off, o2n only scans, shows the plan and runs dry runs. Changing the plan and real migrations need writing allowed and the confirmation phrase. |
| Confirmation phrase | At least 16 characters. A real migration starts only when Claude passes this exact phrase, so say it in chat only when you want the migration to run. |
| Notion requests per second | 1 to 10, default 2. Keep 2 or 3 on Notion Free and Plus. |

Create a personal access token in Notion under Developers, then Personal access tokens, then New token. It writes with your own permissions, so you do not need to connect pages to an integration.

If a setting is empty, o2n uses the value saved with the o2n command-line tool, described in the next section. A setting that has a value always wins.

## Using it in Cowork

Cowork does not ask for the settings above. Run these commands once in a terminal on the same computer instead.

```bash
npx @tk_wfl/o2n-cli@0.8.2 login --token
npx @tk_wfl/o2n-cli@0.8.2 mcp allow /path/to/your/vault
npx @tk_wfl/o2n-cli@0.8.2 mcp write on
```

- `login --token` asks for your Notion token without showing it, checks it with Notion and saves it.
- `mcp allow` adds a vault that o2n may read. `mcp disallow` removes it.
- `mcp write on` allows real migrations and sets the confirmation phrase. Leave the prompt empty to generate one. `mcp write off` turns writing off again.
- `mcp status` shows what is saved, without showing the phrase.

`mcp allow` and `mcp write on` only work when you run them yourself in a terminal. This stops Claude from granting itself access by running the command through a tool.

## How to use it

Ask Claude something like "Scan my vault at /Users/me/Notes and plan a migration to this Notion page", and give it the page URL. Claude then works through the steps below.

1. It scans the vault and shows the folders, notes and attachments it found.
2. It proposes a plan, for example which folders become databases. To change the plan, writing must be allowed and Claude needs your confirmation phrase.
3. It runs a dry run and reports what would be created.
4. With writing allowed and your confirmation phrase, it runs the real migration and reports progress.
5. It checks the result against Notion and writes a report into the vault.

The tools are `scan_vault`, `get_plan`, `update_plan`, `prepare_migration`, `commit_migration`, `resume_migration`, `cancel_migration`, `migration_status`, `verify_migration` and `get_report`.

## What the plugin runs, reads, writes and sends

- **Runs**: `npx -y @tk_wfl/o2n-mcp-server@0.8.2`, the exact version pinned in `.mcp.json`. npx downloads that package and its dependencies from the npm registry. The package is published from the public repository with npm provenance.
- **Reads**:
  - Markdown notes and attachments inside the allowed vault paths.
  - `~/.o2n/credentials.json` when the Notion token setting is empty.
  - `~/.o2n/mcp-settings.json` when the allowed vaults, writing or confirmation phrase settings are empty.
- **Writes, inside the vault**: a `.o2n/` folder with the plan, the migration state and the report.
- **Writes, in your home folder**: the MCP server writes only the key that signs the migration state in `~/.o2n/`. The token and the saved settings there are written by the command-line tool, never by the MCP server.
- **Sends**: note content, properties and attachments go only to the Notion API at `api.notion.com`, using your token. o2n has no telemetry and no other network destinations.
- **Changes in Notion**: it creates pages, databases and file uploads under the parent page you choose. When a note changed since the last run, it replaces that page's content with the new version. It never deletes or trashes Notion pages.

## Privacy

o2n sends nothing to its developer and has no telemetry. See the [privacy policy](https://github.com/TK-WFL/o2n/blob/main/PRIVACY.md) for what it reads, sends and stores, and how to delete it.

## License

MIT. See [LICENSE](LICENSE).

---

**日本語**：Obsidian の vault を、Claude との会話から Notion へ移行するプラグインの、MCP サーバー付きの完全版です。フォルダ構成、ウィキリンク、frontmatter、Dataview のフィールド、添付ファイルを保ったまま移します。dry run で確認してから本実行でき、途中で止まっても続きから再開できます。Claude Code と Cowork で使えます（Cowork では先にターミナルで設定を保存します）。以前 `o2n@o2n` で MCP サーバーを使っていた場合は、`/plugin uninstall o2n@o2n` のあと `/plugin install o2n-mcp@o2n` で入れ直してください（`o2n@o2n` は 0.8.2 から MCP のツールを持ちません）。古いプラグインの設定画面で入力した値は引き継がれないので、o2n-mcp を有効化したときにもう一度入力します。コマンドラインで保存した設定はそのまま使えます。MCP サーバーを使わない軽量版は [o2n](https://github.com/TK-WFL/o2n/tree/main/plugin) です。設定と使い方の詳細は [リポジトリの README](https://github.com/TK-WFL/o2n#readme) を見てください。
