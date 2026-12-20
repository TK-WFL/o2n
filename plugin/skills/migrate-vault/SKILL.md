---
name: migrate-vault
description: Migrate an Obsidian vault into Notion with the o2n command-line tool. Use when the user wants to move, import or copy Obsidian notes (a folder of Markdown notes with [[wikilinks]], usually with a .obsidian folder) into Notion, scan or plan such a migration, run a dry run, resume a migration that stopped, or verify or report on one.
---

# Migrate an Obsidian vault to Notion with o2n

o2n is a command-line tool that the user installs once on their own computer. This plugin doesn't install it and doesn't download anything: you run the `o2n` command that is already there.

```bash
o2n <command> <arguments>
```

This plugin is written for o2n 0.8.2. Check the installed version before anything else, as in step 1.

## Rules

- Run each o2n command on its own with the Bash tool, so the user sees and approves every one. Don't wrap o2n commands in scripts, and don't add them to the user's permission allow list.
- Never install, update or download o2n or any other package yourself. When o2n is missing or too old, the user installs or updates it in their own terminal.
- Never ask for, read, print or pass on the Notion token. The user saves it in their own terminal, as described under step 3.
- Never start a real migration (`migrate` without `--dry-run`, or `resume`) until the user has seen the dry run result and said yes in this conversation.
- Don't open the user's notes unless they ask you to. The command output has the counts, paths and warnings you need.
- o2n never deletes or trashes Notion pages. When a note changed since the last run, it replaces that page's content.

## Steps

### 1. Check that o2n is installed

```bash
o2n --version
```

If the command is not found, ask the user to install the o2n command-line tool in a terminal of their own, outside this conversation, as the o2n repository's README at <https://github.com/TK-WFL/o2n#readme> explains, and wait until they say it is done. It needs Node.js 22.22.2 or later on 22, 24.15 or later on 24, or 26 and later (Node 23 and 25 are not supported). If the install fails, run `node --version` and tell the user what to install.

If it prints a version older than 0.8.2, ask the user to update o2n the same way before going on.

### 2. Vault and destination

Ask for the absolute path of the vault and the Notion page that should hold the migrated notes. The page ID is the 32 hexadecimal characters at the end of the page URL, before any `?`. For example, `https://www.notion.so/Notes-0123456789abcdef0123456789abcdef` has the ID `0123456789abcdef0123456789abcdef`.

### 3. Notion token

```bash
o2n whoami
```

If it says no token is saved, ask the user to open a terminal of their own, outside this conversation, and run:

```bash
o2n login --token
```

It asks for the token without showing it, checks it with Notion and saves it in `~/.o2n/credentials.json`. A personal access token is recommended: in Notion, open Developers, then Personal access tokens, then New token. Wait until the user says it is done, then run `whoami` again.

### 4. Scan

```bash
o2n scan "<vault>" --json
```

This only reads the vault. Summarize the notes, attachments and folders it found, the estimated block count, and any `blockLimitWarning`, skipped files or warnings.

### 5. Plan

```bash
o2n plan "<vault>" --parent <page-id>
```

This writes the plan to `<vault>/.o2n/plan.json`. o2n suggests turning some folders into Notion databases, and without a terminal it keeps them as page trees. Tell the user which folders were suggested and why. If they want those folders as databases, run the same command again with `--yes`. If they want to choose folder by folder, they can run the `plan` command in their own terminal, where it asks about each folder.

Other options, when the user asks for them:

- `--embed-mode inline`: put the text of an embedded note `![[Note]]` in place, instead of a link.
- `--link-style link`: write links between notes as URL links, instead of page mentions that show up as backlinks.
- `--no-inline-fields`: in database folders, don't turn Dataview `key:: value` fields into properties.

### 6. Dry run

```bash
o2n migrate "<vault>" --dry-run --quiet
```

Nothing is written to Notion. Report what would be created and any warnings. The full dry run report is in `<vault>/.o2n/report.dry-run.md`. Then ask the user whether to run the real migration.

### 7. Real migration

Only after the user said yes:

```bash
o2n migrate "<vault>" --quiet
```

A large vault can take longer than one Bash call allows. Run the command in the background, or suggest that the user runs it in their own terminal. If the run stops for any reason, continue it with `resume`, which also needs the user's yes:

```bash
o2n resume "<vault>" --quiet
```

Exit code 0 means every note was migrated, 1 means some notes failed or are unfinished, and 2 means o2n could not run. After exit code 1, show the report and offer to `resume`.

On Notion Business or Enterprise, the user can speed up large migrations by putting `O2N_REQUESTS_PER_SECOND=5` (1 to 10, default 2) in front of the command. Keep the default on Free and Plus.

### 8. Verify and report

```bash
o2n verify "<vault>" --deep --json
o2n report "<vault>"
```

`verify --deep` reads the Notion pages back and compares them with the vault, without changing anything. `report` shows `<vault>/.o2n/report.md`. Summarize mismatches, unresolved links and warnings, and give the user the Notion URL of the parent page.

## Common problems

- `404 Could not find page`: the token can't see the parent page. With a personal access token, the user needs access to that page. With an internal integration token, the page must be connected to the integration in Notion.
- `o2n` not found, although the user installed it: commands may be running in a sandbox that can't see the user's own tools, or the folder that holds it isn't on the PATH of the shell that Claude Code uses. Ask the user to run `o2n --version` in their own terminal.
- A saved token that `whoami` can't find, although the user ran `login --token`: commands may be running in a sandbox that can't see the user's home folder, as in Cowork. Mention the other edition below.

## The other edition: o2n-mcp

The same author publishes a second plugin, o2n-mcp, which runs o2n as a local MCP server. It adds a list of allowed vaults, keeps writing to Notion off until the user turns it on, asks for a confirmation phrase before a real migration, and works in Cowork. It is not part of this plugin. If the user asks for it, name it and point them to the o2n repository's README at <https://github.com/TK-WFL/o2n#readme>, which explains how to get it. Don't install or configure it yourself.
