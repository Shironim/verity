# CLI, MCP Server & Workspace Initialization

Verity exposes identical core capabilities through its CLI ([src/cli/index.ts](../../src/cli/index.ts)) and MCP stdio server ([src/mcp/server.ts](../../src/mcp/server.ts)).

## CLI Commands & Exit Codes

| Command | Options | Output Mode (TTY vs `--json`) | Exit Codes |
| --- | --- | --- | --- |
| `verity plan` | `[--files <a,b>] [--query <text>] [--root <dir>] [--json]` | Human summary + engine readiness in TTY; JSON when `--json` or non-TTY | `0` ok, `1` input/runtime error |
| `verity verify` | `[--base <ref>] [--candidate <ref\|working-tree\|staged>] [--engines <list>] [--root <dir>] [--summary] [--json]` | Dossier Markdown in TTY; JSON `VerityRunRecord` (or lean summary with `--summary`) when `--json` or non-TTY | `0` `ALLOW`, `1` `FAIL`, `2` `UNKNOWN` / `UNVERIFIED` |
| `verity record` | `--run-id <uuid> [--spector-file <path> \| --spector-json <json>] [--finding-id <id> --reason <text> --reviewer <name>] [--root <dir>] [--json]` | Dossier Markdown in TTY; JSON `VerityRunRecord` when `--json` or non-TTY | `0` `ALLOW`, `1` `FAIL`, `2` `UNKNOWN` / `UNVERIFIED` |
| `verity dossier` | `[--run-id <uuid>] [--root <dir>] [--json]` | Dossier Markdown by default; `{ run, stale, current_diff_fingerprint }` with `--json` | `0` `ALLOW && !stale`, `1` `FAIL`, `2` `UNKNOWN` / `UNVERIFIED` / `stale` |
| `verity init` | `[--agent antigravity,claude-code,codex,opencode] [-p, --path <dir>] [--json]` | Interactive prompt + ANSI summary (including cross-platform engine readiness) in TTY; JSON when `--json` or non-TTY | `0` ok, `1` error |
| `verity hook` | `<pre-edit\|verify-gate> [--claude\|--codex\|--opencode\|--git] [--staged] [--file <path>] [--root <dir>]` | JSON (`pre-edit` `--claude`) or stderr reason; enforces diff-fingerprint-bound commits/stops (auto-selects staged-only when a harness hook intercepts a staged `git commit` command) | `0` allow, `1/2` block |
| `verity stats` | `[--root <dir>] [--days <N>] [--json]` | Telemetry summary for Verity runs, hooks, and engine latencies | `0` ok, `1` error |
| `verity update` | `[version] [--check] [--engines] [--all] [--latest] [--root <dir>] [--json]` | Updates standalone `verity` binary and/or ecosystem engines | `0` ok, `1` error |
| `verity mcp` (or `serve`) | — | JSON-RPC over `stdio` (diagnostics to `stderr`) | — |

- `parseArgs` ([arguments.ts](../../src/cli/arguments.ts)) supports camelCase flag aliases (`--run-id` / `--runId`) and numeric/dash values (e.g. `--reason -1`) while rejecting missing values before known flags (`--base --json`).

## MCP Tools & Prompts

Implemented in [tools.ts](../../src/mcp/tools.ts) and [prompts.ts](../../src/mcp/prompts.ts) with strict `additionalProperties: false` argument validation:

- `verity_plan({ rootDir?, files?, query?, verbosity?: 'summary' | 'compact' | 'full' })` — `compact` (default) caps `consumers` at 20 items per entry; `summary` caps `consumers` at 10; `full` returns uncapped consumers.
- `verity_verify({ rootDir?, base?, candidate?, engines?, verbosity?: 'summary' | 'compact' | 'full' })` — `compact` (default) caps `related_files` and `ui_plan[].source_files` at 5 items per entry (recording `related_files_count` / `source_files_count` when truncated); `summary` returns a lean payload (`run_id`, `diff_fingerprint`, `gate` counts, `layers` summary, `blocking_findings`, `warnings_summary`, `ui_plan`, and `evidence_path`).
- `verity_record_evidence({ rootDir?, runId, spector?, waiver? })`
- `verity_dossier({ rootDir?, runId?, format?: 'markdown' | 'json' })`
- Prompts: `plan-safe-change`, `verify-before-commit`, `record-ui-evidence`

## Supported `verity init` Harnesses

Implemented in [init.ts](../../src/core/init.ts) and [scaffold.ts](../../src/core/hooks/scaffold.ts) with non-destructive, symlink-safe writes for the 4 supported harnesses:

| Harness (`--agent`) | Skill Path | Hooks / Plugin | MCP Config File |
| --- | --- | --- | --- |
| `antigravity` *(default)* | `.agents/skills/use-verity/SKILL.md` | `.agents/hooks/verity-*.sh`, `.agents/hooks.json` *(copy globally)* | Global (`~/.gemini/antigravity/mcp_config.json` / `~/.gemini/antigravity-cli/mcp_config.json`) |
| `claude-code` | `.claude/skills/use-verity/SKILL.md` | `.claude/hooks/verity-*.sh`, `.claude/settings.json` (`PreToolUse`, `Stop`) | `.mcp.json` |
| `codex` | `.codex/skills/use-verity/SKILL.md` | `.codex/hooks/verity-*.sh`, `.codex/hooks.json` (`PreToolUse`) | `.codex/config.toml` |
| `opencode` | `.opencode/skills/use-verity/SKILL.md` | `.opencode/plugins/verity-guard.ts` (`execute.before`) | `opencode.json` |

`initializeWorkspace` also creates `.verity/invariants.yml` and starter `.verity/config.json` (detecting `typecheck`/`test`/`build` scripts from root `package.json` as well as common app subdirectories `web`, `app`, `frontend`, `backend`, `api`, `server`, `client` with `cwd` and lockfile-based `bun`/`pnpm`/`yarn`/`npm` detection) if absent, installs `.git/hooks/pre-commit` when `.git` exists (preserving custom hooks), appends `.verity/runs/`, `.verity/locks/`, and `.verity/verity.log*` to `.gitignore`, and inspects all four ecosystem engines (`septum`, `strata`, `openapi`, `spector`) via `inspectEngineReadiness`. Running `verity init` refreshes managed `SKILL.md` and `verity` MCP config entries by default without requiring `--force`.

For multi-commit (`atomic-commit`) workflows, `verity hook verify-gate` uses staged-only checking when invoked with `--git`, `--staged`, or when a harness hook (`claude`/`codex`/`opencode`/`generic`) intercepts a `git commit` command (excluding `-a`/`--all` and `merge`/`push`) while staged changes are non-empty. Note that `verity verify --candidate staged` fails closed (`STAGED_WORKING_TREE_DRIFT`) on working-tree-backed layers (`strata`, `checks`, `junit`) if tracked files have unstaged edits—stage or stash unstaged edits before running staged verification.
