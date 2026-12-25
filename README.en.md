<div align="center">

# o2n

**Obsidian → Notion migration tool**

Move an entire vault to Notion while keeping links, folder hierarchy, frontmatter and attachments intact.

[![npm](https://img.shields.io/npm/v/@tk_wfl/o2n-cli?label=o2n-cli&color=cb3837&logo=npm)](https://www.npmjs.com/package/@tk_wfl/o2n-cli)
[![npm](https://img.shields.io/npm/v/@tk_wfl/o2n-mcp-server?label=o2n-mcp-server&color=cb3837&logo=npm)](https://www.npmjs.com/package/@tk_wfl/o2n-mcp-server)
[![CI](https://github.com/TK-WFL/o2n/actions/workflows/ci.yml/badge.svg)](https://github.com/TK-WFL/o2n/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node](https://img.shields.io/badge/node-%5E22.22.2%20%7C%7C%20%5E24.15%20%7C%7C%20%3E%3D26-339933?logo=node.js&logoColor=white)

English | [日本語](README.md)

</div>

---

## 🤔 Why o2n?

Notion's built-in import does not understand Obsidian-specific syntax, so the bigger the vault, the less realistic manual clean-up becomes. o2n **analyzes the whole vault first and then converts it into Notion's data model**.

| Obsidian syntax | Built-in import | o2n |
|---|:---:|:---:|
| `[[note]]` wikilinks | ❌ plain text | ✅ page-to-page links (same-name notes and `aliases` resolved) |
| `![[image.png]]` attachments | ❌ not shown | ✅ uploaded and placed where they were |
| frontmatter | ❌ raw text | ✅ page metadata or **database properties** |
| `icon` / `cover` | ❌ | ✅ page icon and cover |
| `> [!note]` callouts | ❌ plain quote | ✅ all 13 types with color/icon, foldable ones become toggles |
| `==highlight==` | ❌ | ✅ colored highlights (Obsidian 1.14) |
| folder hierarchy | ⚠️ often flattened | ✅ reproduced as a page tree |
| failure midway | 🔁 start over | ✅ `resume` continues (no duplicates) |
| unconvertible content | 🤫 silently lost | ✅ listed in the report |

---

## 🚀 Get started in 3 minutes

**You need**: Node.js 22.22.2+ on 22, 24.15+ on 24, or 26 and later (Node 23 and 25 are not supported), a Notion token, and an Obsidian vault (the o2n-mcp plugin and the MCP server only accept vaults that contain a `.obsidian` folder)

The steps below use `npx`. If you install it with `npm i -g @tk_wfl/o2n-cli`, you can type `o2n` instead of `npx @tk_wfl/o2n-cli` (that is what `o2n …` means on this page).

### 1. Get a Notion token

In the [Notion developer portal → Personal access tokens](https://www.notion.so/developers/tokens) select **New token**, pick a name and an expiration, and copy the token (it is shown only once).

```bash
export NOTION_TOKEN=ntn_xxx
# or save it once (paste at the prompt; no env var needed afterwards)
npx @tk_wfl/o2n-cli login --token
```

> 💡 With a **personal access token (PAT)** there is no per-page "Connect" step, and the Free-plan block limit (see below) does not apply. Other options: [Connecting to Notion](#-connecting-to-notion).

### 2. Make a plan

```bash
npx @tk_wfl/o2n-cli plan <vaultPath> --parent <destination Notion page ID>
```

The page ID is the 32-character string at the end of the URL you get from **Copy link** on that page in Notion.

For each folder you choose "page tree" or "database" interactively (folders with consistent frontmatter are suggested as databases automatically).

### 3. Try it, then migrate

```bash
npx @tk_wfl/o2n-cli migrate <vaultPath> --dry-run   # simulate without writing
npx @tk_wfl/o2n-cli migrate <vaultPath>             # for real
npx @tk_wfl/o2n-cli verify  <vaultPath> --deep      # compare against the real Notion pages
```

If it stops halfway, `npx @tk_wfl/o2n-cli resume <vaultPath>` continues where it left off.

> 🧑‍💻 **Not comfortable with the command line?** Use o2n as a Claude plugin (Claude Code / Cowork) or an MCP server and just say "migrate this vault to Notion" → [Using it from Claude](#-using-it-from-claude-plugins-and-mcp-server)

---

## 📖 Commands

| Command | What it does | Main options |
|---|---|---|
| `scan <vault>` | Scan the vault and print counts and an estimated block count (no Notion access) | `--verbose` `--json` |
| `plan <vault>` | Create the migration plan (`.o2n/plan.json`) interactively | `--parent <id>` `--yes` `--embed-mode inline` `--link-style link` `--no-inline-fields` `--out <path>` |
| `migrate <vault>` | Migrate according to the plan | `--dry-run` `--plan <path>` `--parent <id>` `--quiet` `--verbose` |
| `resume <vault>` | Continue an interrupted or failed migration (idempotent) | `--quiet` `--verbose` |
| `verify <vault>` | Reconcile state with the vault; `--deep` also checks the real Notion pages (missing or trashed pages, missing attachments or headings, leftover link or attachment placeholders) | `--deep` `--json` |
| `report <vault>` | Show the latest report (`.o2n/report.md`) | |
| `login --token` | Save the Notion token (input is hidden) | |
| `logout` | Delete the saved token and disconnect from Notion | |
| `whoami` | Show the connected Notion workspace | |
| `mcp allow <vault>` / `mcp disallow <vault>` | Save or remove a vault the MCP server (o2n-mcp plugin) may read | |
| `mcp write on` / `mcp write off` | Save or clear write access to Notion and the confirmation phrase for the MCP server | |
| `mcp status` | Show the saved MCP settings and the ones actually in effect | |

- If you move or rename notes after migrating, `resume` detects it and moves/renames the same Notion page (if the content changed too, a new page is created)
- `migrate --dry-run` writes its report to `.o2n/report.dry-run.md` and never overwrites the real `report.md`
- `--embed-mode inline`: expand `![[note]]` embeds in place instead of linking (`![[note#heading]]` expands only that section)
- Exit codes: `0` all succeeded / `1` some failed, left incomplete, or mismatched / `2` fatal error

---

## 🔑 Connecting to Notion

There are two ways to provide the token. Neither takes it as a CLI argument (that would leak it into shell history).

- **Set the `NOTION_TOKEN` env var**
- **Save it with `o2n login --token`**: paste it at the prompt (input is hidden) or pipe it via stdin. o2n checks the token against Notion, then saves it to `~/.o2n/credentials.json` (mode 600), and the CLI and MCP server use it from then on. Remove it with `o2n logout`

```bash
npx @tk_wfl/o2n-cli login --token
```

If both exist, `NOTION_TOKEN` wins (an empty value counts as unset).

<details>
<summary><b>Option A: personal access token (PAT) — recommended</b></summary>

In the [developer portal → Personal access tokens](https://www.notion.so/developers/tokens) select **New token**, pick a name, the Notion API capability and an expiration (7 days to 1 year).

- Writes with your own permissions, so **no per-page "Connect" step is needed**
- Expiring, and workspace admins can list and revoke it
- Not subject to the Notion Free plan block limit
- Added in May 2026; older workspace settings expose it under the "Connections" tab

</details>

<details>
<summary><b>Option B: internal integration token</b></summary>

Create a workspace-level integration and use its token (same `ntn_` format). The destination parent page must be **connected** to that integration beforehand (page `…` menu → Connections); an unconnected page causes `404 Could not find page` at `plan` / `migrate` time.

</details>

<details>
<summary><b>Option C: browser login (disabled by default)</b></summary>

```bash
npx @tk_wfl/o2n-cli login
```

Disabled by default because the old OAuth polling flow allowed token theft. Only set `O2N_ENABLE_BROWSER_LOGIN=1` when intentionally testing the new loopback handoff flow. If you used `o2n login` with an older version, revoke and re-issue the Notion token. How it works is described under "Security".

</details>

---

## 🤖 Using it from Claude (plugins and MCP server)

### As a Claude plugin (Claude Code / Cowork)

There are two Claude plugins. This repository is also a plugin marketplace, so you can add it by its GitHub name, `TK-WFL/o2n`, and install either one. You only need one of them.

| Plugin | What it is | Where it works |
|---|---|---|
| **o2n** ([`plugin/`](plugin/)) | No MCP server. Its skill teaches Claude the o2n commands, and Claude runs them one at a time, asking you first. This is the edition submitted to the plugin directory | Claude Code |
| **o2n-mcp** ([`plugin-mcp/`](plugin-mcp/)) | The full edition with the MCP server. Claude works through tools. It reads only allowed vaults, keeps writing off by default and needs the confirmation phrase for real runs | Claude Code, Cowork |

In **Claude Code**, run:

```text
/plugin marketplace add TK-WFL/o2n
/plugin install o2n@o2n        # no MCP server
/plugin install o2n-mcp@o2n    # full edition with the MCP server
```

**If you already use `o2n@o2n`**: earlier versions of `o2n@o2n` started the MCP server, and the current o2n does not. Once you update it to 0.8.2 or later, its MCP tools are gone. To keep using them, run `/plugin uninstall o2n@o2n`, then `/plugin install o2n-mcp@o2n`.

o2n-mcp is a separate plugin, so the values you entered in o2n's settings dialog (vault paths, token, writing, confirmation phrase) do not carry over. Enter them again in the dialog that appears when you enable o2n-mcp. Settings you saved in a terminal with `o2n login --token`, `o2n mcp allow` and `o2n mcp write on` keep working as they are (this is how Cowork is set up).

To try local changes, load a cloned folder directly:

```bash
git clone https://github.com/TK-WFL/o2n.git
claude --plugin-dir ./o2n/plugin       # ./o2n/plugin-mcp for o2n-mcp
```

#### o2n (no MCP server)

This plugin doesn't install o2n itself. It uses the `o2n` command you installed. First, in a terminal of your own, install o2n and save your token. Claude never gets your token.

```bash
npm install -g @tk_wfl/o2n-cli   # install the o2n command; the same command updates it
o2n --version                    # check that it is installed
o2n login --token                # save your Notion token
```

Then ask "Migrate the vault at /Users/me/Notes to this Notion page", and Claude runs the scan, plan, dry run, real run and verification commands in order. The real run starts only after you have seen the dry run and said yes. If o2n is missing or older than the plugin needs, Claude tells you how to install or update it. In Cowork, commands run in an isolated sandbox that can't see the token saved in your home folder, so use o2n-mcp there. [plugin/README.md](plugin/README.md) lists what the plugin runs, reads, writes and sends.

#### o2n-mcp (full edition with the MCP server)

You enter the token and other values in the settings dialog shown when you enable it. In **Cowork**, add `TK-WFL/o2n` as a marketplace where you add plugins, then install o2n-mcp from it. After that, save the settings as described under "In Cowork" below.

| Setting | What it does |
|---|---|
| Allowed vault paths | Absolute paths of the vaults o2n may read, comma-separated. Everything else is refused |
| Notion token | A personal access token is recommended. Stored in the OS secure store. If empty, the token saved with `o2n login --token` is used |
| Allow writing to Notion | Off by default. While off, only scan, viewing the plan and dry run work. Changing the plan and real runs need write access and the confirmation phrase |
| Confirmation phrase | At least 16 characters. A real migration starts only when Claude passes this phrase |
| Notion requests per second | 1 to 10 (default 2) |

o2n-mcp works in Claude Code and Cowork, which can start local MCP servers. Chat on claude.ai does not start local MCP servers.

**In Cowork** there is no settings dialog, so save the settings in a terminal first. When the plugin settings are empty, the MCP server uses these saved values.

```bash
npx @tk_wfl/o2n-cli login --token          # Notion token
npx @tk_wfl/o2n-cli mcp allow <vaultPath>   # a vault it may read
npx @tk_wfl/o2n-cli mcp write on            # only when you want real runs; sets the confirmation phrase
```

`mcp allow` and `mcp write on` only work when run directly in a terminal, so Claude cannot grant itself access through a tool. The values are stored in `~/.o2n/mcp-settings.json` (mode 600). [plugin-mcp/README.md](plugin-mcp/README.md) lists what the plugin reads, writes and sends.

### Registering it directly in MCP settings

Register `npx -y @tk_wfl/o2n-mcp-server` in the MCP settings of Claude Desktop / Claude Code.

```json
{
  "mcpServers": {
    "o2n": {
      "command": "npx",
      "args": ["-y", "@tk_wfl/o2n-mcp-server"],
      "env": {
        "NOTION_TOKEN": "ntn_xxx",
        "O2N_ALLOWED_VAULTS": "/absolute/path/to/vault"
      }
    }
  }
}
```

| Tool | Purpose |
|---|---|
| `scan_vault` | Scan the vault (read-only) |
| `get_plan` / `update_plan` | Inspect / adjust the plan (`parentPageId` / `folders` / `skipList` / `embedMode` / `linkStyle` / `inlineFields`). Adjusting needs write access and the confirmation phrase |
| `prepare_migration` | Freeze what will be migrated (target, destination, counts) and return a `requestId` |
| `commit_migration` | Run the frozen request; real writes require the confirmation phrase (`confirmationToken` argument) |
| `resume_migration` / `cancel_migration` | Continue / stop at a note boundary |
| `migration_status` / `verify_migration` / `get_report` | Progress, verification, report |

🔒 **Safety by design**: only allowed vaults (`O2N_ALLOWED_VAULTS` or `o2n mcp allow`) can be accessed. Real writes are disabled by default: enable writing (`O2N_ENABLE_MCP_WRITE=1` or `true`, or `o2n mcp write on`), set a confirmation phrase (`O2N_MCP_WRITE_TOKEN`, or `o2n mcp write on`), and pass that phrase to `commit_migration`. Env vars with a value take precedence over the saved settings. Failures and refusals are returned with `isError`.

---

## 🔄 What gets converted

<details>
<summary><b>Open the conversion table</b></summary>

| Obsidian | In Notion |
|---|---|
| `[[note]]` | **Page mention** (shows up in Notion backlinks, follows renames). `plan --link-style link` for URL links |
| `[[note\|text]]`, `[[alias]]` via `aliases` | URL link keeping the text you wrote (resolved case-insensitively) |
| `[[note#heading]]` `[[#heading]]` `[x](note.md#heading)` | **Link to that heading** (page top if the heading is missing; reported) |
| `[[note#^id]]` | Link to the top of the page (Notion has no block references; recorded in the report) |
| `![[note]]` `![[note#heading]]` | Link by default. `--embed-mode inline` expands the body (cycles and depth > 2 fall back to a link) |
| `![[image.png\|300]]` `![fig](img/a.png)` `[doc](a.pdf)` `[[sheet.xlsx]]` | Uploaded and placed as image / PDF / audio / video / file blocks. Any format such as docx, xlsx, pptx, zip or csv (types Notion rejects are reported) |
| `![alt](https://…)` (external image URL) | Image block (not downloaded). Images inside lists, quotes, tables or headings, and linked images, can't be image blocks in Notion, so they become links and are reported |
| `[text](note.md#heading)` | Resolved like a wikilink (`.MD` too) |
| frontmatter | page_tree: leading metadata callout / database: properties (title, rich_text, number, checkbox, date, multi_select, url). Both `2026-08-20` and `2026-08-20 21:41` (Obsidian 1.16 format) become dates; impossible dates are not sent and stay in the leading callout |
| `icon` `cover` `banner` | Page icon (emoji, URL, vault image) and cover (URL, vault image) |
| `tags` (list or `a, b`) | multi_select |
| Dataview `key:: value` `[key:: value]` | Database properties in database mode (frontmatter wins; disable with `plan --no-inline-fields`) |
| `> [!type]` callouts | All 13 types and aliases mapped to color/icon. `[!type]-` becomes a toggle. Code blocks and nesting are kept. Custom types (hyphenated ones such as `my-type` too) get the default look; metadata after `\|` (`[!type\|no-icon]`) is dropped |
| `==text==` `==🔴text==` | Highlight (colored highlights keep their color) |
| `- [ ]` `- [x]` | To-do. `[/]` `[-]` etc. are normalized to unchecked with the original marker kept in the text |
| `#` … `####` | Headings (h5/h6 are downgraded to h4 and recorded) |
| Math `$…$` `$$…$$`, mermaid | `$…$` becomes inline math and `$$…$$` an equation block (one-line ones too). mermaid stays a code block |
| `%% comments %%` `<!-- comments -->` | Removed (even across code blocks) |
| `[^1]` footnotes, `^[inline footnotes]` | Expanded inline (references without a definition and unused definitions stay as text) |
| Trailing block IDs `^abc123` | Removed (hidden in Obsidian too) |
| Inline code and code blocks | Left untouched |
| Excalidraw notes | Migrated as the exported image (`.png` / `.svg`) when one exists, otherwise skipped |
| `.canvas` `.base`, Dataview results | Unsupported (recorded in the report) |

Because of how Notion works, two things look different from Obsidian (nothing is lost):

- Text that looks like a domain, such as `memo.md` in a sentence, is turned into a link to `http://memo.md` by Notion
- Code blocks without a language, or with one Notion doesn't know such as `dataview`, are shown as another language (for example JavaScript) in Notion

</details>

If 60%+ of a folder's direct notes share 3 or more frontmatter keys, o2n **suggests turning that folder into a database** (you decide in `plan`).

---

## ⏱ Time and limits

- **Estimate**: 1,000 notes + 500 attachments ≈ 4,000–5,000 API calls ≈ 30–40 minutes (default 2 req/s)
- On Business or higher, `O2N_REQUESTS_PER_SECOND=8` (1–10) shortens the run; notes are processed with the same parallelism (page order is preserved). 429 responses are honored via `Retry-After`
- When a write fails with a 5xx error, o2n does not resend it automatically, so pages and content are never created twice; the note is recorded as failed and `resume` retries it
- **Notion Free plan block limit** (since September 2026): multi-member Free workspaces have a lifetime cap of 1,000 blocks that is also enforced by the API ([reference](https://developers.notion.com/reference/workspace-block-limits)). `scan` / `plan` warn up front using the estimated block count; if the limit is hit, o2n stops immediately and `resume` continues later. PATs, paid plans and single-member Free workspaces are not affected

---

## 🛡 Security

- The token lives only in the `NOTION_TOKEN` env var or `~/.o2n/credentials.json` (mode 600, created by `o2n login --token`). The MCP allowed vaults and confirmation phrase in `~/.o2n/mcp-settings.json` get the same protection
- On Windows o2n does not check file modes or owners (Windows has no equivalent). The saved files are protected by the access rights Windows gives your user folder by default. The other checks, such as refusing symlinks, still run on Windows
- The vault itself is **always read-only**; o2n writes only inside `.o2n/`
- Only YAML frontmatter is parsed; `---js` / `---json` etc. skip just that note, safely
- Symlinks inside the vault are never followed. `.o2n/` and `~/.o2n/` are read and written with symlink / hardlink / TOCTOU protections
- `.o2n/state.json` is bound by signature to the vault, the plan and the Notion workspace, so mix-ups are detected. `verify` checks the signature too, so run it on the machine that ran the migration
- Hardened against ReDoS from malicious vaults
- No network traffic other than the Notion API (no telemetry). npm packages are published via Trusted Publishing (OIDC) **with provenance**
- The [privacy policy](PRIVACY.md) lists what o2n reads, sends and stores, and how to delete it
- If you find a vulnerability, please report it privately as described in [SECURITY.md](SECURITY.md) (GitHub security advisory), not in a public issue

<details>
<summary><b>How <code>o2n login</code> (OAuth) works and its trust model</b></summary>

- Notion OAuth (public integrations) requires a `client_secret`, which cannot ship in a CLI. Instead `services/auth-proxy` (a Cloudflare Worker) holds the secret and only exchanges the authorization code for a token
- In the new flow the CLI opens a temporary HTTP listener on `127.0.0.1`; after the exchange the Worker returns only a short-lived handoff code to loopback. The CLI POSTs its session secret plus the handoff code to the Worker, receives the token exactly once, and stores it in `~/.o2n/credentials.json`
- The `client_secret` is never present in the CLI, the MCP server or this repository (Worker environment only). The Worker never touches vault or Notion page contents
- Re-enabling it means trusting the Worker operator (TK-WFL or your own self-hosted instance). Using `NOTION_TOKEN` does not depend on that trust model. Deployment: [services/auth-proxy/README.md](services/auth-proxy/README.md)

</details>

---

## 🧑‍🔧 Development

```bash
npm install
npm run build
npm test
```

- After an intended change to the conversion, run `npx vitest run packages/core/src/__tests__/golden.test.ts -u` to update `fixtures/golden/`, review the diff, then commit
- When you add a CLI command or option, update the command table in this README too (a test checks it against the CLI definition)
- CI runs the tests on Windows and macOS as well as Linux

```
packages/
  core/          # scanner / planner / converter / migrator / state / notion / report
  cli/           # the o2n command (thin wrapper over core)
  mcp-server/    # stdio MCP server (thin wrapper over core)
plugin/        # Claude plugin o2n (no MCP server; a skill that runs the CLI), submitted to the plugin directory
plugin-mcp/    # Claude plugin o2n-mcp (MCP server launch settings and user settings)
services/
  auth-proxy/    # OAuth code-exchange proxy for `o2n login` (Cloudflare Worker)
fixtures/test-vault/  # test vault covering every supported syntax
fixtures/golden/      # the requests, report and state recorded from migrating the test vault
scripts/verify-release.mjs  # pre-publish npm package content/checksum verification
docs/
  e2e.md         # manual end-to-end runbook
  questions.md   # implementation decisions and real-workspace verification notes
  spec.md        # security boundary and persisted-data specification
```

Bug reports and requests go to [Issues](https://github.com/TK-WFL/o2n/issues). If some syntax converts badly, a small snippet helps a lot.

<div align="center">

MIT License · [TK-WFL](https://github.com/TK-WFL)

</div>
