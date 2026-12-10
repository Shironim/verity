---
title: Installation & CLI
description: Install Verity via standalone binary (default) or Bun/npm, initialize repositories, and run all 9 CLI commands.
badge: Guide
---

Verity ships precompiled **standalone binaries** (default, zero runtime dependency) and is also published on npm as `@dimassetoid/verity` (requires **Bun `>= 1.4.0`** when running via Bun/npm). **Git** is required in target repositories.

## Option 1: Standalone Binary (Default)

Prebuilt executables bundle runtime dependencies and verify SHA-256 checksums (`checksums.txt`) during installation:

**Linux & macOS:**

```bash
curl -fsSL https://raw.githubusercontent.com/Shironim/verity/master/install.sh | bash
```

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/Shironim/verity/master/install.ps1 | iex
```

## Option 2: Install via Bun or npm

```bash
# Install globally with Bun
bun add -g @dimassetoid/verity

# Or install globally with npm (requires Bun >= 1.4.0 at runtime)
npm install -g @dimassetoid/verity
```

Verify the installation:

```bash
verity --version
# verity v0.4.2
```

## Build from Source

```bash
git clone https://github.com/Shironim/verity.git
cd verity
bun install
bun run build
bun run typecheck
bun test
bun link
```

Available workspace scripts in `verity`:

| Script | Command | Purpose |
| :--- | :--- | :--- |
| Typecheck | `bun run typecheck` | Run `tsc --noEmit` across the codebase |
| Test suite | `bun test` / `bun run test:fast` / `bun run test:unit` / `bun run test:e2e` | Run all tests, fast subset, in-process unit tests, or process/git/CLI/MCP E2E tests |
| Production build | `bun run build` | Bundle `dist/verity.js`, `dist/index.js`, and emit declarations |
| Compile binaries | `bun run compile:all` | Cross-compile standalone binaries with embedded templates |
| Package smoke test | `bun run package:smoke` | Pack `.tgz` and test installation outside the checkout |

## Quickstart

Initialize any Git repository (including an empty repository before its first commit), verify the diff, and render the dossier:

```bash
verity init --agent antigravity
verity verify --base HEAD
verity dossier
```

## Complete CLI Reference (9 Commands)

`plan`, `verify`, and `record` automatically emit human-readable Markdown in interactive TTY sessions and structured JSON when `--json` is passed or stdout is piped (non-TTY). Flag parsing (`parseArgs`) also accepts camelCase aliases (`--run-id` or `--runId`, `--spector-file` or `--spectorFile`) and rejects missing flag values before known flags.

| Command | Usage | Exit Codes |
| :--- | :--- | :--- |
| `plan` | `verity plan [--files <a,b>] [--query <text>] [--root <dir>] [--json]` | `0` ok, `1` error |
| `verify` | `verity verify [--base <ref>] [--candidate <ref\|working-tree\|staged>] [--engines <list>] [--root <dir>] [--summary] [--json]` | `0` `ALLOW`, `1` `FAIL`, `2` `UNKNOWN` / `UNVERIFIED` |
| `record` | `verity record --run-id <uuid> [--spector-file <path> \| --spector-json <json>] [--finding-id <id> --reason <text> --reviewer <name>] [--root <dir>] [--json]` | `0` `ALLOW`, `1` `FAIL`, `2` `UNKNOWN` / `UNVERIFIED` |
| `dossier` | `verity dossier [--run-id <uuid>] [--root <dir>] [--json]` | `0` `ALLOW && !stale`, `1` `FAIL`, `2` `UNKNOWN` / `UNVERIFIED` / `stale` |
| `init` | `verity init [--agent antigravity,claude-code,codex,opencode] [-p, --path <dir>] [--json]` | `0` ok, `1` error |
| `mcp` (`serve`) | `verity mcp` (or `verity serve`) | — (stdio JSON-RPC; diagnostics to `stderr`) |
| `hook` | `verity hook <pre-edit\|verify-gate> [--claude\|--codex\|--opencode\|--git] [--staged] [--file <path>] [--root <dir>]` | `0` allow/warn, `1` git block/error, `2` agent block |
| `stats` | `verity stats [--root <dir>] [--days <N>] [--json]` | `0` ok, `1` invalid `--days` |
| `update` | `verity update [version] [--check] [--engines] [--all] [--latest] [--root <dir>] [--json]` | `0` ok, `1` engine update failure / registry error |

### Command Highlights

- **`verity verify`**: Defaults to `--base HEAD` and `--candidate working-tree`. Use `--candidate staged` to verify staged changes only (fails closed with `STAGED_WORKING_TREE_DRIFT` on working-tree-backed layers if tracked files have unstaged edits—stage or stash unstaged edits first), `--engines septum,openapi` to scope a run, or `--summary` for lean JSON output.
- **`verity stats`**: Summarizes `.verity/verity.log` tool call latencies (`p50`/`p95`), hook decisions, `.verity/runs/` verdicts, and sibling logs from `strata`, `septum`, `spector`, and `openapi-mcp`.
- **`verity update`**: Updates `verity` across `standalone` (SHA-256 verified GitHub Release binary), `bun-global`, or `npm-global` installs, and supports `--engines` (within each engine's `tested_range`, or up to latest with `--latest`), `--all`, and `--check` (dry-run). Sibling updates delegate to each engine's `update <target>` command first, falling back to standalone installer scripts or `bun`/`npm`.
