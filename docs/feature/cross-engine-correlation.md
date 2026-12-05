# Cross-Engine Drift Correlation

`correlateCrossEngineDrift` ([correlator.ts](../../src/core/correlator.ts)) joins outputs across `strata` and `openapi` against `diff.changed_files` to catch high-signal regressions invisible to any single engine in isolation.

## Correlated Findings

| Finding Code | Severity | Source Engines | Detection Rule |
| --- | --- | --- | --- |
| `PARTIAL_CLONE_UPDATE` | `warning` | `strata` (`duplicateCandidates`, `templateClones`) $\times$ `git diff` | Emitted when one file in a duplicate/template clone pair changed (`aChanged !== bChanged`) while its clone was untouched. |
| `FE_BE_CONTRACT_DRIFT` | `blocking` | `openapi` (`endpoint_changes` where `breaking === true`) $\times$ `strata` (`flows`) $\times$ `git diff` | Emitted when an untouched frontend file calls an endpoint that received a breaking OpenAPI change. |

## Indexed Segment-Safe URL Matching

`correlateCrossEngineDrift` pre-normalizes all workspace `flows` once and indexes them by trailing non-parameter segment (`flowsByTail` + `paramTailFlows`) before matching against breaking OpenAPI endpoints ($O(H + E_{\text{brk}})$ instead of $O(E_{\text{brk}} \cdot H)$ repeated parsing):

1. Strips query/hash and scheme+origin (preserving origin ports such as `http://localhost:3000/...`) before normalizing path segments (`${...}`, `:param`, `{...}` $\rightarrow$ `:param`).
2. Requires exact trailing segment match; if the frontend URL carries a base prefix before the endpoint path, only known API/version prefixes (`api`, `v1`, `rest`, `graphql` for multi-segment endpoints; `api`, `v1` for single-segment endpoints) match—preventing false positives like `/users/123/orders` matching `/orders`.

## Representative UI Verification Plan (`ui_plan`)

- Crosses modified `ui_files` (up to 10) with `strata` direct `routes` and non-route `component_tree` mappings to produce `ui_plan` targets (`suggested_checks: ['spector_diagnose', 'spector_capture_screenshot']`).
- **Representative Sampling (`selectRepresentativeRoutes`):** When more than 10 routes are affected (e.g. a mass UI refactor across a multi-frontend monorepo), routes are grouped by top-level path prefix (`/`, `/admin`, `/checkout`, `/orders`), sorted shallow-first within each group, and selected round-robin up to 10 routes so every app/area is represented instead of truncating alphabetically.
- Falls back to `<dev-route-for-changed-ui>` when UI files changed without Strata route mappings.
- Emits `ui_plan_source_files_truncated` or `ui_plan_routes_truncated` into `gate.limitations` whenever caps are exceeded.
