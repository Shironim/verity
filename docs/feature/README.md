# Verity Feature Architecture

Verity verifies code changes starting directly from `git diff`—requiring zero mandatory `.md` specification files. In `verify` mode it executes $O(1)$ workspace-level queries across deterministic static and runtime engines, correlates cross-engine drift, evaluates a fail-closed stacked gate (`PASS` / `FAIL` / `UNKNOWN` / `UNVERIFIED`), and writes an atomic evidence record bound to the exact `diff_fingerprint`.

## End-to-End Execution Flow

```mermaid
flowchart LR
  Input["CLI / MCP Entrypoint"] --> Diff["collectGitDiff (raw diff + SHA-256 diff_fingerprint + buckets)"]
  Diff --> Inv["matchInvariantsForPaths (.verity/invariants.yml)"]
  Diff --> Ready["inspectEngineReadiness (cross-platform binary & index check)"]
  Diff --> FanOut["Parallel Engine Fan-Out"]
  FanOut --> Septum["septumAdapter (1-call septum_boundary)"]
  FanOut --> Strata["strataAdapter (paginated map_workspace)"]
  FanOut --> OpenAPI["openapiAdapter ($ref-scoped check & diff)"]
  FanOut --> Checks["runChecksLayer (.verity/config.json checks[])"]
  FanOut --> JUnit["runJUnitLayer ({junit_report} XML)"]
  Septum --> Corr["correlateCrossEngineDrift"]
  Strata --> Corr
  OpenAPI --> Corr
  Corr --> Spector["evaluateSpectorLayer (representative ui_plan vs evidence)"]
  Inv --> Gate["evaluateStackedGate (ALLOW / BLOCK)"]
  Ready --> Gate
  Spector --> Gate
  Gate --> Ledger["publishRunRecord (.verity/runs/<uuid>.json + latest.json + prune)"]
```

## Core Design Invariants

| Invariant | Enforcement Mechanism | Source |
| --- | --- | --- |
| **Zero mandatory specs** | `verity verify` runs on any Git repo (including unborn `HEAD` with 0 commits); `.verity/invariants.yml` and `.verity/config.json` are optional. | [orchestrator.ts](../../src/core/verification/orchestrator.ts), [git-diff.ts](../../src/core/foundation/git-diff.ts) |
| **$O(1)$ verify-mode fan-out** | `verify` runs workspace-level engine queries (`septum_boundary`, paginated `strata map_workspace` skipped on OpenAPI-only diffs without frontend dirs, `$ref`-scoped `openapi-mcp`) without per-file N+1 impact loops; supports `--only-failed` and `--carry-forward-passed` incremental re-runs. | [septum.ts](../../src/core/adapters/septum.ts), [strata.ts](../../src/core/adapters/strata.ts), [openapi.ts](../../src/core/adapters/openapi.ts), [orchestrator.ts](../../src/core/verification/orchestrator.ts) |
| **Fail-closed gate & no false green** | Unwaived `blocking` findings (`FAIL`), engine errors/timeouts/`SQLITE_BUSY`/missing `required_engine` (`UNKNOWN`), and zero-engine runs on non-empty diffs (`UNVERIFIED`) all yield `gate: 'BLOCK'`. | [policy.ts](../../src/core/verification/policy.ts), [engine-readiness.ts](../../src/core/readiness/engine-readiness.ts) |
| **Fingerprint-bound evidence** | `recordRunEvidence` rejects waivers and Spector attachments with `DIFF_FINGERPRINT_MISMATCH` if workspace files changed. | [orchestrator.ts](../../src/core/verification/orchestrator.ts) |
| **Atomic, bounded ledger** | Run records write via `O_CREAT \| O_EXCL` `.pending` + `fsync` + `link`/`rename`, update `latest.json` for $O(1)$ lookup, and auto-prune `.verity/runs/` to the 20 newest runs. | [evidence-store.ts](../../src/core/verification/evidence-store.ts) |
| **Typed finding codes** | Every `DriftFinding.code` is statically checked against `AssessmentReasonCode` (including `COVERAGE_GAP`). | [results.ts](../../src/core/foundation/results.ts) |

## Feature Specifications

| Feature Area | Scope | Document |
| --- | --- | --- |
| **Diff Collection & Invariants** | `collectGitDiff`, unborn `HEAD`, SHA-256 `diff_fingerprint`, file buckets, `.verity/invariants.yml` | [diff-and-invariants.md](./diff-and-invariants.md) |
| **Engine Adapters & Readiness** | `septum`, `strata`, `openapi`, `spector`, `checks`, `junit`, cross-platform binary readiness, locks | [engine-adapters.md](./engine-adapters.md) |
| **Cross-Engine Drift Correlation** | `PARTIAL_CLONE_UPDATE`, `FE_BE_CONTRACT_DRIFT`, `COVERAGE_GAP`, segment-safe URL matching, representative `ui_plan` | [cross-engine-correlation.md](./cross-engine-correlation.md) |
| **Stacked Gate, Waivers & Ledger** | `PASS`/`FAIL`/`UNKNOWN`/`UNVERIFIED` rules, fingerprint-bound waivers, `latest.json`, ring-buffer pruning, `dossier` | [gate-waivers-and-ledger.md](./gate-waivers-and-ledger.md) |
| **CLI, MCP Server & `init`** | Commands, TTY vs `--json` behavior, exit codes, MCP tools, harness init & engine readiness | [cli-mcp-and-init.md](./cli-mcp-and-init.md) |
