# @tk_wfl/o2n-cli

CLI for **o2n** — migrates an Obsidian vault into a Notion workspace while preserving folder
structure, note-to-note links (wikilinks), frontmatter, and attachments.

- Repository / full docs: https://github.com/TK-WFL/o2n
- License: MIT

## Install

```bash
npx @tk_wfl/o2n-cli scan <vaultPath>
# or
npm install -g @tk_wfl/o2n-cli
```

Requires Node.js 22.22.2+ on 22, 24.15+ on 24, or 26 and later (Node 23 and 25 are not supported).

## Connect to Notion

```bash
export NOTION_TOKEN=ntn_xxx
# or save it once (paste at the hidden prompt, or pipe via stdin; never as an argument)
npx @tk_wfl/o2n-cli login --token
```

Simplest: a **personal access token** from Notion's developer portal (Personal access tokens →
New token). It writes with your own permissions, so no per-page connect step is needed.
If you use an internal integration token instead, the destination parent page must already be
connected to that integration in Notion (page → `...` menu → Connections).

## Commands

```bash
npx @tk_wfl/o2n-cli scan <vaultPath>
npx @tk_wfl/o2n-cli plan <vaultPath> --parent <NotionPageId>   # --embed-mode inline expands ![[note]] embeds in place
npx @tk_wfl/o2n-cli migrate <vaultPath> --plan <vaultPath>/.o2n/plan.json --dry-run
npx @tk_wfl/o2n-cli migrate <vaultPath> --plan <vaultPath>/.o2n/plan.json
npx @tk_wfl/o2n-cli resume <vaultPath>
npx @tk_wfl/o2n-cli verify <vaultPath>          # add --deep to compare against the real Notion pages
npx @tk_wfl/o2n-cli report <vaultPath>
```

Exit codes: `0` = fully succeeded, `1` = some notes failed, `2` = fatal error.

## Settings for the MCP server and the Claude plugin

These save the settings that `@tk_wfl/o2n-mcp-server` uses when its own environment leaves them
empty, for example in Cowork, which shows no plugin settings dialog. They are stored in
`~/.o2n/mcp-settings.json` (mode 600).

```bash
npx @tk_wfl/o2n-cli mcp allow <vaultPath>      # let the MCP server read this vault
npx @tk_wfl/o2n-cli mcp disallow <vaultPath>
npx @tk_wfl/o2n-cli mcp write on               # allow real runs and set the confirmation phrase
npx @tk_wfl/o2n-cli mcp write off
npx @tk_wfl/o2n-cli mcp status                 # never prints the phrase
```

`mcp allow` and `mcp write on` only work in an interactive terminal.

See the [main README](https://github.com/TK-WFL/o2n#readme) for the full command reference,
what gets converted, and the security model.
