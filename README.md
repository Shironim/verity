# Verity

**Standalone-first diff verification gate, anti-theater auditor, and fingerprint-bound evidence ledger for AI-assisted development.**

Verity works **out of the box on any Git repository**—zero external MCP servers required—to audit diffs for verification theater, catch cross-layer config/lockfile/schema drift, run tiered & diff-scoped checks (`fast` vs `full`), and emit a fail-closed gate (`ALLOW` / `BLOCK`) plus PR-ready verification receipts bound to a SHA-256 `diff_fingerprint`. When specialist MCP enhancers (`septum`, `strata`, `openapi-mcp`, `spector`) are present, Verity automatically upgrades coverage (`enhanced` mode).

## Why Verity

AI coding agents frequently edit files *after* tests pass, weaken assertions to make gates green, or miss cross-layer pairs (`.env.example`, lockfiles, migrations, API callers). Verity closes these gaps locally and in CI:

1. **Anti-Theater Verification Integrity (`integrity`):** Audits git diff hunks (with exact line numbers and cross-file assertion move detection) for skipped tests (`.skip`, `xit`, `@pytest.mark.skip`, `t.Skip`), stripped or downgraded assertions (`TEST_ASSERTION_DOWNGRADED`), trivial assertions (`TRIVIAL_ASSERTION_ADDED`), empty test stubs (`EMPTY_TEST_CASE_ADDED`), empty `catch {}` / `except: pass` blocks (`EMPTY_CATCH_BLOCK_ADDED`), relaxed compiler/linter strictness (`CONFIG_STRICTNESS_RELAXED`), hardcoded secret/private key literals with value redaction (`SECRET_LITERAL_ADDED`), raw SQL string interpolation / `SELECT *` (`UNSAFE_SQL_PATTERN_ADDED`), unsafe shell execution (`UNSAFE_SHELL_EXEC_ADDED`), disabled TLS verification (`INSECURE_TLS_DISABLE_ADDED`), wildcard CORS (`WILDCARD_CORS_ADDED`), debug leftovers (`DEBUG_LEFTOVER_ADDED`), unsafe TS double-casts (`UNSAFE_TYPE_ESCAPE_ADDED`), unsafe dynamic execution / raw HTML sinks (`UNSAFE_EXEC_OR_HTML_ADDED`), unfinished markers (`UNFINISHED_MARKER_ADDED`), newly added type/lint bypasses (`@ts-ignore`, `eslint-disable`, `# type: ignore`, `// nolint`, explicit `any`), and substantial production edits without test deltas.
2. **Standalone Cross-Layer Contract & Config Drift:** Flags `ENV_CONFIG_DRIFT` (new env vars missing from `.env.example`/`.env.template`), `LOCKFILE_MANIFEST_DRIFT` (`package.json`, `go.mod`, `Cargo.toml`, `pyproject.toml` dependency edits without lockfile updates), and `SCHEMA_MIGRATION_SYNC` (migration/Prisma/Drizzle edits without model/query/test updates).
3. **Cryptographic Anti-Stale-Pass (`diff_fingerprint`):** Binds every verification run, live UI check, and waiver to a SHA-256 `diff_fingerprint` of the exact workspace diff (including brand-new repos with unborn `HEAD`). A 1-byte edit invalidates attachments (`DIFF_FINGERPRINT_MISMATCH`) and marks dossiers `STALE` (exit `2`).
4. **Tiered, Incremental & Diff-Scoped Execution (`fast` vs `full`):** `--tier fast` runs fast checks (`typecheck`, `lint`, diff-scoped `unit` tests) during agent iteration while `--tier full` runs the complete build/integration suite before commit or PR. Use `--only-failed` (`only_failed`) to re-run only previously failing/blocking layers and `--carry-forward-passed` (`carry_forward_passed`) to preserve previously `PASS` layers from the latest matching run. On OpenAPI-only diffs without frontend directories, Verity skips redundant `strata` runs automatically.
5. **Fail-Closed Stacked Gate, Coverage Gap & PR Receipts (`--format pr-markdown`):** Engine errors, timeouts, `SQLITE_BUSY`, missing `required_engines`, and zero-engine runs (`UNVERIFIED`) all resolve to `BLOCK` (exit `2`). The correlator emits a `COVERAGE_GAP` warning when `ENDPOINT_ADDED` has no changed test file or UI flow coverage in the diff. `verity dossier --format pr-markdown` emits a portable `Verity Verification Receipt` for code review.
6. **Progressive MCP Enhancement & Thin Invariants (`.verity/invariants.yml`):** Automatically correlates `septum`, `strata`, `openapi-mcp` (`FE_BE_CONTRACT_DRIFT`, `PARTIAL_CLONE_UPDATE`), and live `spector` Chrome checks when available, alongside optional path-glob invariants.

For adapter contracts, configuration limits, and gate invariants, see [docs/site/index.md](docs/site/index.md) and [docs/site/reference/adapters-and-config.md](docs/site/reference/adapters-and-config.md).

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

## Optional Ecosystem Enhancers (Auto-Detected Cross-Platform)

Verity runs **standalone** with zero external MCP servers using `integrity` (anti-theater + cross-layer drift) and auto-detected command `checks`/`junit` runners. When any of the specialist engines below are installed (`node_modules/.bin`, active `PATH`, or standard standalone directories), Verity automatically enables them as progressive enhancers:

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
| `verity verify [--base HEAD] [--candidate working-tree\|staged\|<sha>] [--engines <list>] [--tier fast\|full] [--only-failed] [--carry-forward-passed] [--root <dir>] [--summary] [--json]` | Diff-first verification across `integrity`, configured `checks`/`junit`, and active enhancers (`septum`, `strata`, `openapi`, `spector`), plus atomic `.verity/runs/<uuid>.json` persistence (`--tier fast` scopes matching test files and skips `build`/`integration`; `--only-failed` re-runs only blocking/failed layers; `--carry-forward-passed` carries forward prior `PASS` layers). | `0` `ALLOW`, `1` `FAIL`, `2` `UNKNOWN` / `UNVERIFIED` |
| `verity record --run-id <uuid> [--spector-file ... \| --spector-json ...] [--finding-id ... --reason ... --reviewer ...] [--root <dir>] [--json]` | Attach live `spector` UI evidence or a `diff_fingerprint`-bound waiver. | `0` `ALLOW`, `1` `FAIL`, `2` `UNKNOWN` / `UNVERIFIED` |
| `verity dossier [--run-id <uuid>] [--format markdown\|pr-markdown\|json] [--root <dir>] [--json]` | Render the latest ($O(1)$ via `latest.json`) or specified verification dossier in Markdown, PR Receipt (`pr-markdown`), or JSON. | `0` `ALLOW && !stale`, `1` `FAIL`, `2` `UNKNOWN` / `UNVERIFIED` / `stale` |
| `verity init [--agent antigravity,claude-code,codex,opencode] [--profile backend-prod\|frontend-prod\|fullstack-prod] [-p, --path <dir>] [--json]` | Install the `use-verity` skill and MCP config (overwriting managed entries by default), hooks (`pre-edit` / `verify-gate` / git `pre-commit`), `.verity/invariants.yml`, starter `.verity/config.json` (with `--profile` enabling `integrity.strict: true`, profile invariants, and checks for installed security/lint tools), `.gitignore` rules, and report engine readiness. | `0` ok, `1` error |
| `verity hook <pre-edit\|verify-gate> [--claude\|--codex\|--opencode\|--git] [--staged] [--file <path>] [--root <dir>]` | Run non-blocking pre-edit invariant hints or fail-closed verify-gate commit/stop enforcement (supports staged `atomic-commit` batching). | `0` allow, `1/2` block |
| `verity stats [--root <dir>] [--days <N>] [--json]` | Show Verity telemetry, hook evaluations, run outcomes, rule/waiver trends, flaky checks, and connected MCP engine stats. | `0` ok, `1` error |
| `verity doctor [--root <dir>] [--strict] [--json]` | Validate `.verity/config.json`, `.verity/invariants.yml` (dead globs, expired `auto_waivers`), engine readiness, git hooks, `.verity/runs/`, and stale locks. | `0` OK/WARN, `1` ERROR (or WARN with `--strict`) |
| `verity verify-receipt [--run-id <uuid> \| --run-file <path>] [--base <ref>] [--candidate <ref>] [--fail-on-waived] [--max-age-minutes <N>] [--expect-base-sha <sha>] [--expect-agent <id>] [--root <dir>] [--json]` | Verify a stored run receipt (lookup prefers `.verity/runs/by-fingerprint/`) against the current Git diff fingerprint, gate status, waiver `expires_at` TTLs, `--fail-on-waived`, `--max-age-minutes`, `--expect-base-sha`, and `--expect-agent`. | `0` `PASS`, `1` `FAIL`, `2` `NOT_FOUND` |
| `verity update [version] [--check] [--engines] [--all] [--latest] [--root <dir>] [--json]` | Self-update `verity` and/or check/update compatible ecosystem engines. | `0` ok, `1` error |
| `verity mcp` | Start the Verity MCP server over `stdio` (uses in-process bridge for `septum`/`strata` when importable, or warm LRU MCP stdio session pool; override via `VERITY_DISABLE_INPROCESS=1`). | — |

### Multi-Agent & Runtime Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `VERITY_AGENT_ID` | unset | Optional agent identifier recorded in `run.provenance.agent_id` and aggregated in `verity stats` (`Runs by Agent`). |
| `VERITY_SESSION_ID` | unset | Optional orchestrator/session ID recorded in `run.provenance.session_id`. |
| `VERITY_AGENT_ROLE` | unset | Optional role (`orchestrator`, `worker`, `reviewer`, `ci`) recorded in `run.provenance.role`. |
| `VERITY_MAX_CONCURRENT_CHECKS` | `max(2, floor(cpus/2))` | Host-wide semaphore limit for heavy checks (`test`, `build`, `integration`, `security`). Set `0` to disable. |
| `VERITY_CHECK_CACHE` | enabled | Content-addressed cache for deterministic `PASS` checks (never caches `security`). Set `0`/`false`/`off` to disable. |

## MCP Tools

| Tool | Purpose |
| --- | --- |
| `verity_plan` | Pre-edit triage for target files or current diff (`{ rootDir?, files?, query?, verbosity?: 'summary' \| 'compact' \| 'full' }`). |
| `verity_verify` | Diff-first verification and atomic run persistence (`{ rootDir?, base?, candidate?, engines?, tier?: 'fast' \| 'full', only_failed?, carry_forward_passed?, verbosity?: 'summary' \| 'compact' \| 'full' }`). |
| `verity_record_evidence` | Attach `spector` UI evidence or waivers bound to `diff_fingerprint` (`{ rootDir?, runId, spector?, waiver? }`). |
| `verity_dossier` | Render the verification dossier in `markdown`, `pr-markdown`, or `json` (`{ rootDir?, runId?, format? }`). |

### Record live UI evidence (`spector`)

Open a concrete HTTP(S) URL in Spector, run the checks listed in `ui_plan`, and attach the result to `verity_record_evidence` (or `verity record --run-id <uuid> --spector-file <file>`):

```json
{
  "runId": "<run UUID>",
  "spector": {
    "planned_route": "http://localhost:3000/products/[sku]",
    "route": "http://localhost:3000/products/mug",
    "status": "PASS",
    "screenshot_paths": ["artifacts/product-mug.png"]
  }
}
```

- **Static route:** Omit `planned_route` and set `route` to the exact `ui_plan` target.
- **Dynamic `[param]` route:** Set `route` to the concrete HTTP(S) URL verified in Chrome and `planned_route` to the exact `ui_plan` template. Set `engines.spector.base_url` to enforce origin matching.
- **Unmapped target (`<dev-route-for-changed-ui>`):** Cannot be verified directly as `route`. Pass the concrete local HTTP(S) URL in `route`, set `planned_route: "<dev-route-for-changed-ui>"`, and include at least one `screenshot_paths` artifact for `PASS` (or record an explicit waiver).
- **Freshness:** Evidence is rejected with `DIFF_FINGERPRINT_MISMATCH` if workspace files changed after `verity_verify`.

## Optional Configuration

- **`.verity/invariants.yml`** — Top-level `exempt_paths`, `auto_waivers` (`id`, `finding_id`, `reason`, optional `engine`, `detail_pattern`, `paths`, `expires_at`, `max_scope_files`), plus path-glob invariants (`id`, `paths`, `co_change_paths`, `rule`, `severity: blocking|warning`, `required_engines`, `require_checks`, `require_spector`). Max 128 KiB.
- **`.verity/config.json`** — Optional `checks[]` (up to 16 command checks, auto-detected by `verity init` from root and app subdirectories like `web/`), `runner` (JUnit XML command containing `{junit_report}`), `integrity` (`enabled`, `strict`, `require_test_delta`, `flag_console_log`, `ignore_paths`, and per-rule `rules` overrides: `"off" \| "warning" \| "blocking"`), and `engines` overrides (`septum`, `strata`, `openapi` `enabled`/`command`/`timeout_ms`, plus `openapi.service_origins`; `spector.enabled`, `spector.required_for_ui`, `spector.base_url`). Max 256 KiB.

## Development Scripts (Local vs CI)

| Script | Scope | Command |
| --- | --- | --- |
| Lint (layer gate) | CI & Local | `bun run lint` |
| Typecheck | CI & Local | `bun run typecheck` |
| CI-safe test suite (unit + mocked E2E, no external MCP binaries) | CI & Local | `bun run test:ci` (or `bun test` / `bun run test:fast`) |
| Unit / E2E subsets | CI & Local | `bun run test:unit` / `bun run test:e2e` |
| Local live ecosystem verification (uses installed `septum`, `strata`, etc.) | Local only | `bun run test:local` |
| Production build & declarations | CI & Local | `bun run build` |
| Packaged tarball smoke test | CI & Local | `bun run package:smoke` |

## License

MIT
