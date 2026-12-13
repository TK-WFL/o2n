---
name: migrate-vault
description: Migrate an Obsidian vault into Notion with the o2n command-line tool. Use when the user wants to move, import or copy Obsidian notes (a folder of Markdown notes with [[wikilinks]], usually with a .obsidian folder) into Notion, scan or plan such a migration, run a dry run, resume a migration that stopped, or verify or report on one.
---

# Migrate an Obsidian vault to Notion with o2n

o2n is a command-line tool published on npm as `@tk_wfl/o2n-cli`. Run it with the exact version this plugin was tested with, always written in full:

```bash
npx -y @tk_wfl/o2n-cli@0.8.2 <command> <arguments>
```

It needs Node.js 22.22.2 or later on 22, 24.15 or later on 24, or 26 and later (Node 23 and 25 are not supported). If a command fails before o2n starts, run `node --version` and tell the user what to install.

## Rules

- Run each o2n command on its own with the Bash tool, so the user sees and approves every one. Don't wrap o2n commands in scripts, and don't add them to the user's permission allow list.
- Never ask for, read, print or pass on the Notion token. The user saves it in their own terminal, as described under step 2.
- Never start a real migration (`migrate` without `--dry-run`, or `resume`) until the user has seen the dry run result and said yes in this conversation.
- Don't open the user's notes unless they ask you to. The command output has the counts, paths and warnings you need.
- o2n never deletes or trashes Notion pages. When a note changed since the last run, it replaces that page's content.

## Steps

### 1. Vault and destination

Ask for the absolute path of the vault and the Notion page that should hold the migrated notes. The page ID is the 32 hexadecimal characters at the end of the page URL, before any `?`. For example, `https://www.notion.so/Notes-0123456789abcdef0123456789abcdef` has the ID `0123456789abcdef0123456789abcdef`.

### 2. Notion token

```bash
npx -y @tk_wfl/o2n-cli@0.8.2 whoami
```

If it says no token is saved, ask the user to open a terminal of their own, outside this conversation, and run:

```bash
npx -y @tk_wfl/o2n-cli@0.8.2 login --token
```

It asks for the token without showing it, checks it with Notion and saves it in `~/.o2n/credentials.json`. A personal access token is recommended: in Notion, open Developers, then Personal access tokens, then New token. Wait until the user says it is done, then run `whoami` again.

### 3. Scan

```bash
npx -y @tk_wfl/o2n-cli@0.8.2 scan "<vault>" --json
```

This only reads the vault. Summarize the notes, attachments and folders it found, the estimated block count, and any `blockLimitWarning`, skipped files or warnings.

### 4. Plan

```bash
npx -y @tk_wfl/o2n-cli@0.8.2 plan "<vault>" --parent <page-id>
```

This writes the plan to `<vault>/.o2n/plan.json`. o2n suggests turning some folders into Notion databases, and without a terminal it keeps them as page trees. Tell the user which folders were suggested and why. If they want those folders as databases, run the same command again with `--yes`. If they want to choose folder by folder, they can run the `plan` command in their own terminal, where it asks about each folder.

Other options, when the user asks for them:

- `--embed-mode inline`: put the text of an embedded note `![[Note]]` in place, instead of a link.
- `--link-style link`: write links between notes as URL links, instead of page mentions that show up as backlinks.
- `--no-inline-fields`: in database folders, don't turn Dataview `key:: value` fields into properties.

### 5. Dry run

```bash
npx -y @tk_wfl/o2n-cli@0.8.2 migrate "<vault>" --dry-run --quiet
```

Nothing is written to Notion. Report what would be created and any warnings. The full dry run report is in `<vault>/.o2n/report.dry-run.md`. Then ask the user whether to run the real migration.

### 6. Real migration

Only after the user said yes:

```bash
npx -y @tk_wfl/o2n-cli@0.8.2 migrate "<vault>" --quiet
```

A large vault can take longer than one Bash call allows. Run the command in the background, or suggest that the user runs it in their own terminal. If the run stops for any reason, continue it with `resume`, which also needs the user's yes:

```bash
npx -y @tk_wfl/o2n-cli@0.8.2 resume "<vault>" --quiet
```

Exit code 0 means every note was migrated, 1 means some notes failed or are unfinished, and 2 means o2n could not run. After exit code 1, show the report and offer to `resume`.

On Notion Business or Enterprise, the user can speed up large migrations by putting `O2N_REQUESTS_PER_SECOND=5` (1 to 10, default 2) in front of the command. Keep the default on Free and Plus.

### 7. Verify and report

```bash
npx -y @tk_wfl/o2n-cli@0.8.2 verify "<vault>" --deep --json
npx -y @tk_wfl/o2n-cli@0.8.2 report "<vault>"
```

`verify --deep` reads the Notion pages back and compares them with the vault, without changing anything. `report` shows `<vault>/.o2n/report.md`. Summarize mismatches, unresolved links and warnings, and give the user the Notion URL of the parent page.

## Common problems

- `404 Could not find page`: the token can't see the parent page. With a personal access token, the user needs access to that page. With an internal integration token, the page must be connected to the integration in Notion.
- A saved token that `whoami` can't find, although the user ran `login --token`: commands may be running in a sandbox that can't see the user's home folder, as in Cowork. Mention the other edition below.

## The other edition: o2n-mcp

The same author publishes a second plugin, o2n-mcp, which runs o2n as a local MCP server. It adds a list of allowed vaults, keeps writing to Notion off until the user turns it on, asks for a confirmation phrase before a real migration, and works in Cowork. It is not part of this plugin. If the user asks for it, name it and point them to the o2n repository's README at <https://github.com/TK-WFL/o2n#readme>, which explains how to get it. Don't install or configure it yourself.
