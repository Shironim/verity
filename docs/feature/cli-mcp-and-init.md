# CLI, MCP Server & Workspace Initialization

Verity exposes identical core capabilities through its CLI ([src/cli/index.ts](../../src/cli/index.ts)) and MCP stdio server ([src/mcp/server.ts](../../src/mcp/server.ts)).

## CLI Commands & Exit Codes

| Command | Options | Output Mode (TTY vs `--json`) | Exit Codes |
| --- | --- | --- | --- |
| `verity plan` | `[--files <a,b>] [--query <text>] [--root <dir>] [--json]` | Human summary + engine readiness in TTY; JSON when `--json` or non-TTY | `0` ok, `1` input/runtime error |
| `verity verify` | `[--base <ref>] [--candidate <ref\|working-tree>] [--engines <list>] [--root <dir>] [--json]` | Dossier Markdown in TTY; JSON `VerityRunRecord` when `--json` or non-TTY | `0` `ALLOW`, `1` `FAIL`, `2` `UNKNOWN` / `UNVERIFIED` |
| `verity record` | `--run-id <uuid> [--spector-file <path> \| --spector-json <json>] [--finding-id <id> --reason <text> --reviewer <name>] [--root <dir>] [--json]` | Dossier Markdown in TTY; JSON `VerityRunRecord` when `--json` or non-TTY | `0` `ALLOW`, `1` `FAIL`, `2` `UNKNOWN` / `UNVERIFIED` |
| `verity dossier` | `[--run-id <uuid>] [--root <dir>] [--json]` | Dossier Markdown by default; `{ run, stale, current_diff_fingerprint }` with `--json` | `0` `ALLOW && !stale`, `1` `FAIL`, `2` `UNKNOWN` / `UNVERIFIED` / `stale` |
| `verity init` | `[--agent agents\|claude-code\|codex\|opencode\|antigravity] [-p, --path <dir>] [--json]` | Interactive prompt + ANSI summary (including cross-platform engine readiness) in TTY; JSON when `--json` or non-TTY | `0` ok, `1` error |
| `verity mcp` (or `serve`) | — | JSON-RPC over `stdio` (diagnostics to `stderr`) | — |

- `parseArgs` ([arguments.ts](../../src/cli/arguments.ts)) supports camelCase flag aliases (`--run-id` / `--runId`) and numeric/dash values (e.g. `--reason -1`) while rejecting missing values before known flags (`--base --json`).

## MCP Tools

Implemented in [tools.ts](../../src/mcp/tools.ts) with strict `additionalProperties: false` argument validation:

- `verity_plan({ rootDir?, files?, query? })`
- `verity_verify({ rootDir?, base?, candidate?, engines? })`
- `verity_record_evidence({ rootDir?, runId, spector?, waiver? })`
- `verity_dossier({ rootDir?, runId?, format?: 'markdown' | 'json' })`

## Supported `verity init` Harnesses

Implemented in [init.ts](../../src/core/init.ts) with non-destructive, symlink-safe writes:

| Harness (`--agent`) | Instructions File | Skill Path | MCP Config File |
| --- | --- | --- | --- |
| `agents` (default) | `AGENTS.md` | `.agents/skills/use-verity/SKILL.md` | `.agents/mcp.json` |
| `claude-code` | `CLAUDE.md` | `.claude/skills/use-verity/SKILL.md` | `.mcp.json` |
| `codex` | `AGENTS.md` | `.codex/skills/use-verity/SKILL.md` | `.codex/config.toml` |
| `opencode` | `AGENTS.md` | `opencode/skills/use-verity/SKILL.md` | `opencode.json` |
| `antigravity` | `AGENTS.md` | `.gemini/skills/use-verity/SKILL.md` | `.gemini/mcp_config.json` |

`initializeWorkspace` also creates `.verity/invariants.yml` if absent, appends `.verity/runs/` and `.verity/locks/` to `.gitignore` if not already ignored, and inspects all four ecosystem engines (`septum`, `strata`, `openapi`, `spector`) via `inspectEngineReadiness` to surface OS-appropriate install/init commands.
