# Security Policy

Last updated: 2026-07-20

## Supported Versions

Only the latest published version is supported for security fixes.

## Reporting a Vulnerability

Please report security issues privately by opening a GitHub security advisory for this repository.
Do not include secrets, real Notion tokens, or private vault contents in reports.

Useful details:

- affected package and version
- exact command or MCP tool used
- minimal vault fixture if relevant
- whether `o2n login`, `NOTION_TOKEN`, or MCP was involved

## Current Security Notes

- Do not process untrusted vaults with versions older than this fix release.
- If you processed an untrusted vault with an older version, revoke and re-issue the Notion token.
- If you used the old browser OAuth login flow, revoke and re-issue the stored Notion token.
- Prefer `NOTION_TOKEN` until browser OAuth has been re-enabled and verified in your deployment.
- `o2n mcp allow` and `o2n mcp write on` refuse to run without an interactive terminal, so an agent calling the CLI through an ordinary tool cannot widen its own MCP access. This is a safeguard against accidental or automated changes, not a hard boundary: a process that can allocate a pseudo-terminal or edit `~/.o2n/mcp-settings.json` directly can still change the settings. The confirmation phrase only protects real runs while the agent does not know it, so do not let an agent generate or read it.

## Operational Hardening

- Set `O2N_ALLOWED_VAULTS` for MCP usage.
- Keep MCP writes disabled unless needed; enable with `O2N_ENABLE_MCP_WRITE=1` and a strong `O2N_MCP_WRITE_TOKEN`.
- Keep `OAUTH_ENABLED = "0"` in the auth proxy until the loopback handoff deployment is validated.
- Do not commit `.env`, `~/.o2n/credentials.json`, Cloudflare secrets, or Notion tokens.

## Repository Administrator Checklist

These settings cannot be enforced by a pull request. Repository administrators must verify them in GitHub:

- Protect `main` with a ruleset or branch protection: require pull requests, required CI and CodeQL checks, conversation resolution, and no force pushes or deletions.
- Enable secret scanning, push protection, and validity checks where available.
- Enable the dependency graph, Dependabot alerts, and Dependabot security updates.
- Review weekly GitHub Actions SHA update pull requests from Dependabot; do not replace pinned SHAs with mutable tags.
- Create an `npm-publish` environment restricted to `main`, add required reviewers, prevent self-review where available, and do not store an npm token in it.
- For each npm package, configure npm trusted publishing for this repository, `.github/workflows/publish.yml`, and the `npm-publish` environment.

## npm Release Runbook

1. Set the same new version in core, CLI, and MCP package manifests. CLI and MCP must depend on `@tk_wfl/o2n-core` at `^<same version>`, and the lockfile must match. Also set that version in `plugin/.claude-plugin/plugin.json` and `plugin-mcp/.claude-plugin/plugin.json`, in the `@tk_wfl/o2n-mcp-server@<version>` pin in `plugin-mcp/.mcp.json`, in every `npx @tk_wfl/...@<version>` command written in the READMEs and `plugin.json` of `plugin-mcp/`, and in the version that `plugin/`'s README and skill say they are written for (`written for o2n <version>`, and `older than <version>` in the skill).
2. Merge the version change to `main`; never publish from a dirty local checkout.
3. Dispatch **Publish npm packages** from `main` with that exact version and approve the protected `npm-publish` environment.
4. The unprivileged verification job installs from lockfiles, runs type checks, tests, full audits, clean builds, tarball inspection, and registry collision checks. It passes only fixed-name, checksummed tarballs through an immutable Actions artifact.
5. After environment approval, the OIDC-enabled job checks out no repository code and publishes only those verified tarballs with provenance. It publishes core first, confirms that version is visible on npm, then publishes CLI and MCP.
6. If a later publish fails, the workflow can be dispatched again from the same commit with the same version. A package already on npm is skipped only when its registry integrity equals the freshly built tarball; a same-version package with different contents stops the run, in which case inspect npm provenance and package contents before deciding how to recover.
7. After a successful publish, a separate job (the only one with `contents: write`) creates a **draft** GitHub Release tagged `v<version>` at the published commit, with notes generated from the merged PR titles. Review the notes and press "Publish release"; nothing is public until then. If a release for that tag already exists, the job skips.
8. The same job then fast-forwards the `plugin-release` branch to the published commit. Anthropic's plugin directory tracks `plugin/` on that branch, so the Claude plugin there only reaches directory users once the CLI version its skill expects exists on npm. The `plugin-mcp/` edition is served from `main` through the repository's plugin marketplace. Each plugin's `version` and pins must equal the package version; a unit test fails the build if they drift. Keep `plugin/` free of MCP servers, hooks and scripts, because the directory accepts local MCP servers only from Verified organizations (#317), and in its text name `o2n-mcp` without its location or install commands, because the directory refuses plugin text that adds a server the plugin does not declare (#319), keep commands that fetch and run a package (`npx`, `uvx`, `npm install` and the like) out of `plugin/`'s text, because the directory refuses them even when only the skill tells Claude to run them (#359): the skill uses the `o2n` command the user installed and points to the repository README for installing it, and keep `package.json` and lockfiles out of both plugins, because it accepts lockfile installs only from Verified organizations (#259).
9. When only `plugin/` changes between releases, merge the change, then dispatch **Release Claude plugin** from `main`. It starts the CLI version that the skill in `plugin/` is written for and starts the MCP server exactly as `plugin-mcp/.mcp.json` does, which fails if either version is not on npm, and then fast-forwards `plugin-release` to that commit. Changes to `plugin-mcp/` alone reach marketplace users when they are merged to `main`.
