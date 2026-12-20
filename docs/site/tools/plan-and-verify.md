---
title: verity_plan & verity_verify
description: Pre-edit blast-radius triage and O(1) diff-first verification with cross-engine drift correlation.
badge: Core
---

`verity_plan` and `verity_verify` form the front half of Verity's workflow: pre-edit risk triage before touching code, and $O(1)$ multi-engine verification over `git diff` afterward.

## `verity_plan`

Pre-edit triage inspects either explicit target files or the current working-tree diff **without running tests, OpenAPI diffs, or live browser checks**.

### Parameters

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `rootDir` | `string` | `process.cwd()` | Workspace root directory. |
| `files` | `string[]` | working-tree diff | Workspace-relative target files to inspect (paths escaping the workspace are rejected). |
| `query` | `string` | — | Optional task summary for context. |
| `verbosity` | `'summary' \| 'compact' \| 'full'` | `'compact'` | Response size mode: `compact` caps `consumers` at 20 items per entry; `summary` caps `consumers` at 10; `full` returns uncapped consumers. |

### What `verity_plan` Returns

- **`matched_invariants`**: Rules from `.verity/invariants.yml` matching `target_files` (excluding `exempt_paths`).
- **`engine_readiness`**: Live status (`ready`, `needs_init`, `missing`, `disabled`) and relevance for `septum`, `strata`, `openapi`, and `spector`.
- **`layers`**: Preflight `septum` and `strata` results only:
  - **`septum`**: Calls `septum_boundary` plus `septum_symbol(locate + impact)` on up to 10 prioritized target files (batched in groups of 4). Emits `septum_plan_impact_truncated` if more than 10 files were supplied.
  - **`strata`**: Calls `map_workspace` plus `query_graph(impact)` on up to 10 prioritized target files. Emits `strata_plan_impact_truncated` if truncated.
  - Candidate files are ordered via `prioritizeFilesByBlastRadius` so shared modules (`packages/`, `services/`, `api/`, `stores/`, `composables/`, `contracts/`, `schemas/`) and routing layers (`pages/`, `routes/`, `controllers/`) are inspected before leaf UI/styling files.
- **`limitations`**: Always includes `pre_edit_triage_does_not_execute_tests_or_live_ui`.

---

## `verity_verify`

Diff-first verification orchestrator starting directly from `git diff`.

### Parameters

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `rootDir` | `string` | `process.cwd()` | Workspace root directory. |
| `base` | `string` | `'HEAD'` | Base Git ref or commit SHA. Automatically falls back to `EMPTY_TREE_SHA` (`4b825dc642cb6eb9a060e54bf8d69288fbee4904`) when `HEAD` is unborn. |
| `candidate` | `string` | `'working-tree'` | Candidate Git ref/SHA, `'staged'`, or `'working-tree'`. |
| `engines` | `string[]` | all applicable | Optional subset filter: `septum`, `strata`, `openapi`, `spector`, `checks`, `junit`. |
| `tier` | `'fast' \| 'full'` | `'full'` | `fast` scopes matching test files and skips `build`/`integration`; `full` runs all configured checks. |
| `only_failed` | `boolean` | `false` | Re-runs only `FAIL`, `UNKNOWN`, and blocking `WARN` layers from the latest matching run (falls back to full verify if none matches). |
| `carry_forward_passed` | `boolean` | `false` | Carries forward previously `PASS` layers from the latest matching run marked `carried_forward_from_run:<run_id>`. |
| `verbosity` | `'summary' \| 'compact' \| 'full'` | `'compact'` | Response size mode: `compact` caps `related_files` & `ui_plan[].source_files` at 5 items; `summary` emits lean gate/layer counts; `full` returns the complete run record. |

### $O(1)$ Verify-Mode Fan-Out

In `verify` mode, Verity avoids per-file $N+1$ MCP tool calls and executes workspace-level operations in parallel (`Promise.all`):

1. **`septum`**: Normally one call to `septum_boundary` (`max_bytes: 524_288`). With an existing `HEAD`, candidate `staged` uses `scope: 'staged'`, candidate `working-tree` uses `scope: 'working_tree'`, and a commit/ref uses `scope: 'all'` with `snapshot: 'diff'`. If the baseline is missing, Verity retries the `all` audit without `snapshot`. An unborn `HEAD` uses `scope: 'all'` without a baseline diff.
2. **`strata`**: `map_workspace(overview)` followed by parallel `health`, paginated `flows` and `routes` (`limit: 500`, `max_bytes: 262_144`, up to 5 pages), and `component_tree` only for up to 10 non-route UI components. On OpenAPI-only diffs (`js_ts_files` and `ui_files` empty), `strata` runs only when `.strata`, `src`, `app`, `pages`, or `components` exists in the workspace root.
3. **`openapi`**: Resolves affected root specs via YAML AST `$ref` closure, copies only the transitive closure (up to 128 files / 8 MiB) into a temp sandbox, and runs `openapi-mcp check --strict --json` and `diff --fail-on-breaking --json` (skipping `diff` on unborn `HEAD`).
4. **`checks`** and **`junit`**: Runs optional `.verity/config.json` command `checks[]` (batches of 4) and `runner` (`{junit_report}` XML).

### Cross-Engine Drift Correlation

After the parallel fan-out completes, `correlateCrossEngineDrift` joins layer metadata against `diff.changed_files`:

| Code | Severity | Joined Signals | Behavior |
| :--- | :--- | :--- | :--- |
| **`FE_BE_CONTRACT_DRIFT`** | `blocking` *(or `warning` if origin is ambiguous)* | `openapi` (`endpoint_changes` where `breaking === true`) $\times$ `strata` (`flows`) $\times$ `git diff` | Emitted when an untouched frontend file calls an endpoint that received a breaking OpenAPI change. Cross-origin calls that do not match declared OpenAPI `servers` or `engines.openapi.service_origins` are skipped; cross-origin calls against specs with no declared origins downgrade to `warning`. |
| **`PARTIAL_CLONE_UPDATE`** | `warning` | `strata` (`duplicateCandidates`, `templateClones`) $\times$ `git diff` | Emitted when one file in a duplicate/template clone pair changed (`aChanged !== bChanged`) while its twin remained untouched. |
| **`COVERAGE_GAP`** | `warning` | `openapi` (`ENDPOINT_ADDED`) $\times$ `git diff` | Emitted when a newly added endpoint has no changed test file and no matching UI flow/route in the diff. |

#### Indexed Segment-Safe URL Matching

To match breaking endpoints against workspace outbound HTTP flows in $O(H + E_{\text{brk}})$ time, Verity pre-normalizes all flows once and indexes them by trailing non-parameter segment (`flowsByTail` + `paramTailFlows`):

1. Extracts origin and strips query strings/hashes before normalizing path parameters (`${...}`, `:param`, `{...}` $\rightarrow$ `:param`), preserving root `/` endpoints and origin ports (e.g., `http://localhost:3000/...`).
2. Matches against both the raw endpoint path and OpenAPI `servers` base-path variants, requiring an exact trailing segment match. If the frontend URL includes an extra base prefix, only known API/version prefixes (`api`, `v1`, `rest`, `graphql` for multi-segment endpoints; `api`, `v1` for single-segment endpoints) match—preventing false positives like `/users/123/orders` matching `/orders`.

### Representative `ui_plan` Generation

When `ui_files` changed in the diff, Verity crosses up to 10 changed UI files with `strata` direct `routes` and non-route `component_tree` mappings to emit `ui_plan` targets (`suggested_checks: ['spector_diagnose', 'spector_capture_screenshot']`):

- **`selectRepresentativeRoutes`**: When more than 10 routes are impacted (e.g., a layout/token refactor across a multi-app monorepo), routes are grouped by top-level prefix (`/`, `/admin`, `/checkout`, etc.), sorted shallow-first, and sampled round-robin up to 10 routes instead of alphabetical truncation.
- Falls back to `<dev-route-for-changed-ui>` when UI files changed without Strata route mappings (must be verified using a concrete HTTP(S) URL in `route` + `planned_route: "<dev-route-for-changed-ui>"` + `screenshot_paths`, or waived explicitly).
- Records `ui_plan_source_files_truncated` or `ui_plan_routes_truncated` in `gate.limitations` whenever caps are exceeded.
