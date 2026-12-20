---
title: Adapters & Configuration
description: Reference for Verity's 6 verification engines, live binary discovery, .verity/config.json, .verity/invariants.yml, and the .verity/runs/ ring buffer.
badge: Reference
---

Verity runs with zero mandatory config files and discovers compatible ecosystem engines dynamically on every run. Optional `.verity/config.json` and `.verity/invariants.yml` files add command checks, JUnit suites, engine overrides, and path-glob architectural invariants.

## Ecosystem & Runner Matrix (6 Engines)

| Engine | Tested Version Range | Activation (`shouldRun`) | `verify` Mode ($O(1)$) | `plan` Mode |
| :--- | :--- | :--- | :--- | :--- |
| **`septum`** (`@dimassetoid/septum-mcp`) | `>=0.6.0 <0.9.0` | `.septum/septum.db` exists and diff non-empty | 1 call: `septum_boundary` (`scope: 'staged'` when `candidate === 'staged'`, `'working_tree'` for local diffs, or `'all'`, `max_bytes: 524_288`) | `septum_boundary` + `septum_symbol(locate + impact)` on up to 10 prioritized files (`batch = 4`) |
| **`strata`** (`@dimassetoid/strata-mcp`) | `>=0.13.0 <0.16.0` | `js_ts_files` or `ui_files` non-empty (or `openapi_files` when `.strata`, `src`, `app`, `pages`, or `components` exists) | `map_workspace(overview)` $\rightarrow$ parallel `health` / paginated `flows` & `routes` (`limit: 500`, `max_bytes: 262_144`, max 5 pages) + `component_tree` (up to 10 non-route UI files) | Same workspace views + `query_graph(impact)` on up to 10 prioritized files |
| **`openapi`** (`@dimassetoid/openapi-mcp`) | `>=0.2.0 <0.3.0` | `openapi_files` non-empty, or `.yml`/`.yaml`/`.json` changed alongside a shallow root spec | Materializes transitive YAML AST `$ref` closure into temp sandbox (max 128 files / 8 MiB) and runs `openapi-mcp check --strict --json` + `diff --fail-on-breaking --json` | Not run |
| **`spector`** (`@dimassetoid/spector`) | `>=1.2.0 <1.3.0` | Evaluated after `correlator` when `ui_plan` or recorded evidence is non-empty | Evaluates recorded evidence against `ui_plan`; pending routes emit `WARN` (`UI_VERIFICATION_PENDING`) or `FAIL` if `required_for_ui: true` | Not run |
| **`checks`** | Project commands | `.verity/config.json` defines `checks[]` | Runs up to 16 commands in batches of 4 via `spawnBoundedProcess` | Not run |
| **`junit`** | XML test runner | `.verity/config.json` defines `runner` with `{junit_report}` | Runs command, parses bounded XML (max 5 MiB, blocks `DOCTYPE`/`ENTITY`, up to 25 failed cases), deletes temp XML in `finally` | Not run |

### Live Binary Discovery (`resolveWorkspaceBinary`)

On every run, Verity resolves each engine binary in priority order:
1. Explicit `engines.<id>.command` override in `.verity/config.json`
2. Local `node_modules/.bin/<bin>` (including `.exe` / `.cmd` on Windows)
3. Active OS `PATH` via `Bun.which()`
4. Standard standalone installer directories (`~/.local/bin`, `~/.bun/bin`, `/usr/local/bin`, and `%LOCALAPPDATA%\bin` on Windows)

`inspectEngineReadiness` also compares installed versions (`--version`) against each engine's `min_version` and `tested_range`, emitting `compatibility_warning` when out of range. For `septum` and `strata`, `verity mcp` prefers an in-process bridge when importable (disable via `VERITY_DISABLE_INPROCESS=1`) and falls back to a warm LRU MCP stdio session pool (`MAX_POOLED_SESSIONS = 12`, 5-minute idle TTL).

---

## `.verity/config.json`

Optional workspace configuration file (max **256 KiB**, symlink-rejected).

```json
{
  "checks": [
    {
      "id": "typecheck",
      "kind": "typecheck",
      "command": ["bun", "run", "typecheck"],
      "required": true,
      "timeout_ms": 120000,
      "inputs": ["src", "tsconfig.json"]
    }
  ],
  "runner": {
    "command": ["bun", "test", "--reporter=junit", "--reporter-outfile={junit_report}"],
    "timeout_ms": 300000,
    "cwd": "."
  },
  "engines": {
    "septum": { "enabled": true, "timeout_ms": 60000 },
    "strata": { "enabled": true },
    "openapi": { "enabled": true },
    "spector": { "enabled": true, "required_for_ui": false }
  }
}
```

### Schema Limits & Rules

- **`checks[]`**: Maximum **16** command checks. Each check requires a unique `id` matching `^[A-Za-z][A-Za-z0-9._-]{0,127}$`, boolean `required`, and `command` (`1..128` args, max `4,096` chars/arg, no NUL bytes, must not contain `{junit_report}`). Supported `kind` values: `syntax`, `lint`, `typecheck`, `test`, `build`, `integration`, `security`, `custom` (default `custom`). `timeout_ms`: `1..3,600,000` (default `300,000`).
- **`runner`**: `command` must contain `{junit_report}` **exactly once**. `cwd` must stay inside the workspace root. `env` accepts up to `128` entries (value max `16,384` chars).
- **`engines`**: `septum` and `strata` accept `{ enabled?: boolean, command?: string[], timeout_ms?: integer (500..3,600,000) }`. `openapi` additionally accepts `service_origins?: string[]` (valid `http(s)` URLs used for cross-origin `FE_BE_CONTRACT_DRIFT` matching). `spector` accepts `{ enabled?: boolean, required_for_ui?: boolean, base_url?: string }` (`base_url` enforces origin matching for dynamic `planned_route` evidence).

---

## `.verity/invariants.yml`

Optional path-glob invariants (max **128 KiB**, symlink-rejected, parsed with strict YAML `uniqueKeys: true` and `maxAliasCount: 20`).

```yaml
exempt_paths:
  - "**/*.md"
  - "docs/**"

auto_waivers:
  - id: WAIVE-LEGACY-UI
    finding_id: "correlator:partial-clone:..."
    reason: "Intentional split during gradual migration."
    engine: strata

invariants:
  - id: INV-API-SYNC
    paths:
      - "src/routes/**"
    co_change_paths:
      - "openapi.yml"
    rule: "API route changes must update openapi.yml or include a justified waiver."
    severity: blocking
    required_engines:
      - septum
      - openapi
    require_checks:
      - typecheck
    require_spector: false
```

- **`exempt_paths`**: Paths excluded from invariant matching and `verify-gate` hook checks.
- **`auto_waivers`**: Optional rules (`id`, `finding_id`, `reason`, optional `engine`, `detail_pattern`, `paths`) that automatically waive matching `UNKNOWN` / non-blocking findings with an explicit audit trail.
- **`severity`**: `'blocking'` or `'warning'` (default `'warning'`).
- **`required_engines`**: If a matched `blocking` invariant lists an engine that is missing or `SKIPPED`, `evaluateStackedGate` escalates that engine to `unknown_engines` and resolves the gate to `BLOCK` (`verification: 'UNKNOWN'`).
- **`co_change_paths` / `require_checks` / `require_spector`**: Enforce co-change files, required passing check IDs, or attached Spector UI evidence.

---

## `.verity/runs/` Ring Buffer

Verification runs (`verity.run.v2`) are stored under `.verity/runs/<uuid>.json` with a pointer file `.verity/runs/latest.json` (`verity.latest.v1`) for $O(1)$ lookup:

- **Retention cap**: `DEFAULT_MAX_RETAINED_RUNS = 20`. `publishRunRecord` atomically prunes older UUID run files beyond the 20 newest runs (protecting the newly written `run_id`).
- **Size guard**: `MAX_RUN_BYTES = 10,000,000` (~10 MB) and `MAX_LATEST_POINTER_BYTES = 4,096`.
- **Atomic writes**: Records are written to a `0o600` `wx` `.pending` file, `fsync`-ed, linked/renamed into place, and `.pending` is cleaned up.
