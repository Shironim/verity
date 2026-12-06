# Verity

**Diff-first verification orchestrator and fingerprint-bound evidence ledger for AI-assisted development.**

Verity connects specialist verification engines (`septum`, `strata`, `openapi-mcp`, `spector`, plus optional command `checks` and `junit` test runners) into one **$O(1)$ workspace-level verification run** and one fail-closed gate (`ALLOW` / `BLOCK`)—with zero mandatory `.md` contract files.

## Why Verity

Specialist MCP servers inspect their own layer well, but regressions slip through the gaps between them—and AI agents often edit files *after* tests pass and still claim success. Verity closes five concrete gaps:

1. **Cross-engine drift correlation:** Joins `openapi-mcp` breaking changes with `strata` outbound HTTP flows to block `FE_BE_CONTRACT_DRIFT` when a frontend caller was left untouched, and flags `PARTIAL_CLONE_UPDATE` when one file in a duplicate/template clone pair changes without its twin.
2. **Cryptographic anti-stale-pass (`diff_fingerprint`):** Binds every run, live `spector` UI check, and waiver to a SHA-256 `diff_fingerprint` of the exact workspace diff (including brand-new repos with unborn `HEAD`). A 1-byte edit invalidates attachments (`DIFF_FINGERPRINT_MISMATCH`) and marks dossiers `STALE` (exit `2`).
3. **Fail-closed stacked gate:** Engine errors, timeouts, `SQLITE_BUSY`, missing `required_engines`, and zero-engine runs (`UNVERIFIED`) all resolve to `BLOCK` (exit `2`)—never a false `ALLOW`.
4. **$O(1)$ monorepo-ready orchestration:** `verity_verify` executes workspace-level queries (`septum_boundary`, paginated `strata map_workspace`, `$ref`-scoped `openapi-mcp` check/diff) instead of per-file N+1 fan-out, and emits a representative `ui_plan` for live Chrome checks.
5. **Thin business invariants (`.verity/invariants.yml`):** Optional path-glob rules for cross-layer architectural invariants that static analyzers cannot infer on their own.

For module contracts and bounds, see [docs/feature/README.md](docs/feature/README.md).

## Installation & Quickstart

### Option 1: Standalone Binary (Recommended)

Precompiled single binaries require no Bun or Node.js runtime and verify SHA-256 checksums (`checksums.txt`) during installation:

**Linux & macOS:**

```sh
curl -fsSL https://raw.githubusercontent.com/Shironim/verity/master/install.sh | bash
```

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/Shironim/verity/master/install.ps1 | iex
```

*(Binaries for `linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64`, and `windows-x64.exe` are published on [GitHub Releases](https://github.com/Shironim/verity/releases).)*

### Option 2: Via Bun or npm

Requires **Bun `>= 1.4.0`**:

```sh
bun add -g @dimassetoid/verity
# or
npm install -g @dimassetoid/verity
```

Or initialize and verify any Git repository (including a brand-new repo before its first commit):

```sh
verity init --agent antigravity
verity verify --base HEAD
verity dossier
```

## Ecosystem Engines (Auto-Detected Cross-Platform)

Verity works out of the box with zero configuration and checks installed engine binaries live on every run (`node_modules/.bin`, active `PATH`, and standard standalone installer directories across Linux, macOS, and Windows). When a relevant engine is missing or uninitialized, `verity init`, `verity plan`, and `verity verify` print OS-appropriate copy-paste install commands.

| Engine | Package | Role in Verity |
| --- | --- | --- |
| **`septum`** | `@dimassetoid/septum-mcp` | 1-call architecture boundary & circular dependency gate (`septum_boundary`) + pre-edit symbol impact (`verity_plan`) |
| **`strata`** | `@dimassetoid/strata-mcp` | Workspace clones, cycles, state hotspots, outbound HTTP flows & routes (`map_workspace`) + pre-edit impact (`verity_plan`) |
| **`openapi-mcp`** | `@dimassetoid/openapi-mcp` | Strict OpenAPI/Swagger diagnostics and `$ref`-scoped breaking-change diff (including child `$ref` schema edits) |
| **`spector`** | `@dimassetoid/spector` | Agent-in-the-loop live Chrome layout, WCAG 2.2 contrast, and screenshot verification bound to `diff_fingerprint` |

## CLI Commands

`plan`, `verify`, and `record` print human-readable Markdown in interactive TTY sessions and JSON automatically when piped or passed `--json`.

| Command | Purpose | Exit Codes |
| --- | --- | --- |
| `verity plan [--files a,b] [--query "..."] [--root <dir>] [--json]` | Pre-edit triage: matched `.verity/invariants.yml`, clones, blast-radius consumers, and engine readiness. | `0` ok, `1` error |
| `verity verify [--base HEAD] [--candidate working-tree\|staged\|<sha>] [--engines <list>] [--root <dir>] [--summary] [--json]` | $O(1)$ diff-first verification across active engines, cross-engine drift correlation, and atomic `.verity/runs/<uuid>.json` write (auto-pruned ring buffer; `--summary` emits lean JSON). | `0` `ALLOW`, `1` `FAIL`, `2` `UNKNOWN` / `UNVERIFIED` |
| `verity record --run-id <uuid> [--spector-file ... \| --spector-json ...] [--finding-id ... --reason ... --reviewer ...] [--root <dir>] [--json]` | Attach live `spector` UI evidence or a `diff_fingerprint`-bound waiver. | `0` `ALLOW`, `1` `FAIL`, `2` `UNKNOWN` / `UNVERIFIED` |
| `verity dossier [--run-id <uuid>] [--root <dir>] [--json]` | Render the latest ($O(1)$ via `latest.json`) or specified verification dossier in Markdown or JSON. | `0` `ALLOW && !stale`, `1` `FAIL`, `2` `UNKNOWN` / `UNVERIFIED` / `stale` |
| `verity init [--agent antigravity,claude-code,codex,opencode] [-p, --path <dir>] [--force] [--json]` | Install `use-verity` skill, harness instructions, MCP config, hooks (`pre-edit` / `verify-gate` / git `pre-commit`), `.verity/invariants.yml`, starter `.verity/config.json`, `.gitignore` rules, and report engine readiness. | `0` ok, `1` error |
| `verity hook <pre-edit\|verify-gate> [--claude\|--codex\|--opencode\|--git] [--staged] [--file <path>] [--root <dir>]` | Run non-blocking pre-edit invariant hints or fail-closed verify-gate commit/stop enforcement (supports staged `atomic-commit` batching). | `0` allow, `1/2` block |
| `verity stats [--root <dir>] [--days <N>] [--json]` | Show Verity telemetry, hook evaluations, run outcomes, and connected MCP engine stats. | `0` ok, `1` error |
| `verity update [version] [--check] [--engines] [--all] [--latest] [--root <dir>] [--json]` | Self-update `verity` and/or check/update compatible ecosystem engines. | `0` ok, `1` error |
| `verity mcp` | Start the Verity MCP server over `stdio` (uses in-process bridge for `septum`/`strata` when importable, or warm LRU MCP stdio session pool; override via `VERITY_DISABLE_INPROCESS=1`). | — |

## MCP Tools

| Tool | Purpose |
| --- | --- |
| `verity_plan` | Pre-edit triage for target files or current diff (`{ rootDir?, files?, query? }`). |
| `verity_verify` | Diff-first multi-engine verification and atomic run persistence (`{ rootDir?, base?, candidate?, engines?, verbosity?: 'summary' \| 'compact' \| 'full' }`). |
| `verity_record_evidence` | Attach `spector` UI evidence or waivers bound to `diff_fingerprint` (`{ rootDir?, runId, spector?, waiver? }`). |
| `verity_dossier` | Render the verification dossier in `markdown` or `json` (`{ rootDir?, runId?, format? }`). |

## Optional Configuration

- **`.verity/invariants.yml`** — Top-level `exempt_paths`, `auto_waivers` (`id`, `finding_id`, `reason`, optional `engine`, `detail_pattern`, `paths`), plus path-glob invariants (`id`, `paths`, `co_change_paths`, `rule`, `severity: blocking|warning`, `required_engines`, `require_checks`, `require_spector`). Max 128 KiB.
- **`.verity/config.json`** — Optional `checks[]` (up to 16 command checks, auto-detected by `verity init` from root and app subdirectories like `web/`), `runner` (JUnit XML command containing `{junit_report}`), and `engines` overrides (`septum`, `strata`, `openapi` `enabled`/`command`/`timeout_ms`; `spector.enabled`, `spector.required_for_ui`, `spector.base_url`). Max 256 KiB.

## Development Scripts

| Script | Command |
| --- | --- |
| Typecheck | `bun run typecheck` |
| Full test suite | `bun test` (or `bun run test:fast`) |
| Production build & declarations | `bun run build` |
| Packaged tarball smoke test | `bun run package:smoke` |

## License

MIT
