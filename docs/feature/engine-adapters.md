# Engine Adapters, Readiness & Verification Runners

Verity runs applicable static engines, command checks, and JUnit test suites in parallel (`Promise.all` in [orchestrator.ts](../../src/core/verification/orchestrator.ts)) while serializing shared SQLite index access per engine via `.verity/locks/<engine>.lock` ([lock.ts](../../src/core/lock.ts)).

## Adapter Matrix

| Engine | Activation (`shouldRun`) | `verify` Mode (Default — $O(1)$ Core) | `plan` Mode (Pre-Edit Triage) | Fail-Closed & Limitation Signals |
| --- | --- | --- | --- | --- |
| **`septum`** ([septum.ts](../../src/core/adapters/septum.ts)) | `.septum/septum.db` exists and `backend_files` non-empty | **1 call:** `septum_boundary` (`scope: 'staged'` when `candidate === 'staged'`, `'working_tree'` for local edits, `'all'` for committed diffs or unborn `HEAD`, `max_bytes: 524_288`) | `septum_boundary` + `septum_symbol(locate + impact)` on up to 10 prioritized target files (`batch = 4`) | `SQLITE_BUSY` / lock timeout / session error $\rightarrow$ `UNKNOWN`; flags `septum_plan_impact_truncated` in `plan` mode |
| **`strata`** ([strata.ts](../../src/core/adapters/strata.ts)) | `js_ts_files`, `ui_files`, or `openapi_files` non-empty | `map_workspace(overview)` $\rightarrow$ parallel `health` / paginated `flows` & `routes` (`limit: 500`, `max_bytes: 262_144`, up to 5 pages) + `component_tree` **only** for up to 10 non-route UI components | Same workspace views + `query_graph(impact)` on up to 10 prioritized target files | Any `map_workspace` error or `SQLITE_BUSY` $\rightarrow$ `UNKNOWN`; flags `strata_*_paginated_truncated` or `strata_plan_impact_truncated` |
| **`openapi`** ([openapi.ts](../../src/core/adapters/openapi.ts)) | `openapi_files` non-empty, **or** a `.yml`/`.yaml`/`.json` file changed in a workspace with a shallow root OpenAPI spec | Resolves affected root specs via YAML AST `$ref` closure (with regex fallback for broken specs), materializes **only** the transitive `$ref` closure into a temp sandbox via `readGitFileAtCommit` / `readBoundedWorkspaceFile` (max 128 files / 8 MiB), runs `openapi-mcp check --strict --json` and `diff --fail-on-breaking --json` (skips `diff` on unborn `HEAD`) | Not run in `plan` mode | Non-zero crash, parse error, or timeout $\rightarrow$ `UNKNOWN`; rejects path traversal outside workspace; flags `openapi_diff_truncated` |
| **`spector`** ([spector.ts](../../src/core/adapters/spector.ts)) | Evaluated after `correlator` when `ui_plan` or recorded evidence is non-empty | Evaluates recorded live browser evidence (`PASS`/`FAIL`, console/HTTP/layout/a11y issues) against `ui_plan` routes | Not run in `plan` mode | Pending routes $\rightarrow$ `WARN` (`UI_VERIFICATION_PENDING`), or `FAIL` when `engines.spector.required_for_ui: true` |
| **`checks`** ([checks.ts](../../src/core/verification/checks.ts)) | `.verity/config.json` defines `checks[]` (max 16) | Runs commands in batches of 4 via `spawnBoundedProcess` (`SIGTERM` $\rightarrow$ `SIGKILL`) with redacted logs | Not run in `plan` mode | Timeout, signal, or start failure on a `required` check $\rightarrow$ `UNKNOWN`; non-zero exit $\rightarrow$ `FAIL` |
| **`junit`** ([junit.ts](../../src/core/verification/junit.ts)) | `.verity/config.json` defines `runner` with `{junit_report}` | Spawns runner, reads bounded XML (max 5 MiB, blocks `DOCTYPE`/`ENTITY`), maps suite errors and up to 25 failed cases, deletes temp `.junit.xml` in `finally` | Not run in `plan` mode | Timeout, signal, missing/invalid XML, or non-zero exit without XML errors $\rightarrow$ `UNKNOWN`; flags `junit_failed_cases_truncated` |

## Cross-Platform Binary Resolution & Engine Readiness

Implemented in [engine-readiness.ts](../../src/core/engine-readiness.ts) and [adapters/types.ts](../../src/core/adapters/types.ts):

- **Live Binary Discovery (`resolveWorkspaceBinary`):** On every invocation, Verity resolves each engine binary in order:
  1. Explicit `engines.<id>.command` override in `.verity/config.json`,
  2. Local `node_modules/.bin/<bin>` (including `.exe` / `.cmd` on Windows),
  3. Active OS `PATH` via `Bun.which()`,
  4. Standard standalone installer directories (`~/.local/bin`, `~/.bun/bin`, `/usr/local/bin`, and `%LOCALAPPDATA%\bin` on Windows) so newly installed standalone binaries work immediately.
- **Stack- & Diff-Aware Readiness (`inspectEngineReadiness`):** Reports `ready`, `needs_init` (binary present, SQLite index missing), `missing`, or `disabled` for all four ecosystem engines, emitting OS-appropriate copy-paste install commands (`install.ps1` on Windows PowerShell, `install.sh` on Linux/macOS, plus `bun`/`npm` alternatives).

## Locking, Process Bounds & Connection Reuse

- **In-Process Bridge & Warm MCP Session Pool ([in-process-bridge.ts](../../src/core/adapters/in-process-bridge.ts), [mcp-stdio-client.ts](../../src/core/adapters/mcp-stdio-client.ts)):** When running `septum` or `strata` without an explicit custom `engines.<name>.command`, `verity mcp` tries an in-process `InMemoryTransport` bridge (sharing `WorkspaceManager` / `AnalysisSupervisor` directly; disable with `VERITY_DISABLE_INPROCESS=1`) before falling back to a warm LRU stdio client pool (`MAX_POOLED_SESSIONS = 12`, `5m` idle TTL, 1x automatic reconnect, cleaned up on `server.onclose`).
- **Workspace Engine Locks ([lock.ts](../../src/core/lock.ts)):** Uses `O_CREAT | O_EXCL` lockfiles containing `{ pid, engine, acquired_at }`, breaks stale locks from dead PIDs (`process.kill(pid, 0)`) or age `> 180_000ms`, and throws `EngineLockTimeoutError` after `65_000ms`.
- **Bounded Subprocess Execution ([process.ts](../../src/core/verification/process.ts)):** Both `executeRunner` and `AdapterRuntime.runCommand` share `spawnBoundedProcess`, enforcing bounded `stdout`/`stderr` capture, 250ms stream-drain timeout, `SIGTERM` $\rightarrow$ `SIGKILL` escalation, and `redactKnownSecrets` / `safeCommand` masking for sensitive environment keys and CLI flags.
