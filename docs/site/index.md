---
title: Introduction
description: Diff-first verification orchestrator and fingerprint-bound evidence ledger for AI-assisted development.
badge: v0.4.2
---

**Verity** (`@dimassetoid/verity`) connects specialist static and runtime verification engines (`septum`, `strata`, `openapi-mcp`, `spector`, plus optional project command `checks` and `junit` suites) into one **$O(1)$ workspace-level verification run** and one fail-closed gate (`ALLOW` / `BLOCK`).

Verity starts directly from `git diff`—requiring **zero mandatory `.md` specification files**—and binds every run, live browser check, and waiver to a cryptographic SHA-256 `diff_fingerprint`.

## Why Verity Exists

Individual MCP servers inspect their own layer well, but production regressions slip through the seams between layers—and AI coding agents frequently modify files *after* a test pass and still report success. Verity closes five gaps:

1. **Cross-engine drift correlation**: Joins `openapi-mcp` breaking API changes with `strata` outbound HTTP flows to block `FE_BE_CONTRACT_DRIFT` when a frontend caller was left untouched, and flags `PARTIAL_CLONE_UPDATE` when one side of a duplicate/template clone pair changes without its twin.
2. **Cryptographic anti-stale-pass (`diff_fingerprint`)**: Binds every run record, live `spector` evidence attachment, and waiver to a SHA-256 `diff_fingerprint` of the exact workspace diff (including brand-new repos with an unborn `HEAD`). A 1-byte edit afterward throws `DIFF_FINGERPRINT_MISMATCH` on attachment and marks dossiers `STALE` (exit `2`).
3. **Fail-closed stacked gate**: Engine crashes, timeouts, `SQLITE_BUSY`, missing `required_engines`, and zero-engine runs on non-empty diffs (`UNVERIFIED`) all resolve to `gate: "BLOCK"`—never a false `ALLOW`.
4. **$O(1)$ monorepo-ready orchestration**: `verity_verify` executes workspace-level engine queries (`septum_boundary`, paginated `strata map_workspace`, `$ref`-scoped `openapi-mcp` `check`/`diff`) instead of per-file $N+1$ loops, and emits a representative `ui_plan` for live Chrome verification.
5. **Thin optional invariants (`.verity/invariants.yml`)**: Path-glob rules (`co_change_paths`, `require_checks`, `require_spector`, `required_engines`) for cross-layer architectural rules static analyzers cannot infer alone.

## The 4-Step Verification Loop

| Step | MCP Tool / CLI | What It Does |
| :--- | :--- | :--- |
| **1. Plan** | `verity_plan` / `verity plan` | Pre-edit triage: matches `.verity/invariants.yml`, checks `septum`/`strata` blast-radius consumers & clones, and reports engine readiness without running tests. |
| **2. Verify** | `verity_verify` / `verity verify` | Runs applicable engines in parallel from `git diff`, correlates cross-engine drift, generates `ui_plan`, and writes `.verity/runs/<uuid>.json`. |
| **3. Record** | `verity_record_evidence` / `verity record` | Attaches live `spector` UI check payloads or `diff_fingerprint`-bound waivers and re-evaluates the stacked gate atomically. |
| **4. Dossier** | `verity_dossier` / `verity dossier` | Renders the 60-second human review dossier in Markdown or JSON, verifying live workspace freshness (`STALE` check). |

## Fail-Closed Gate Semantics

Every run evaluates all layers, correlated findings, and matched invariants into one deterministic `StackedGateResult`:

| Verdict (`verification`) | Gate (`gate`) | CLI Exit Code | When It Occurs |
| :--- | :--- | :--- | :--- |
| `PASS` | `ALLOW` | `0` | At least one active engine verified the diff (or diff is empty) and zero unwaived blocking findings or `UNKNOWN` engines exist. |
| `FAIL` | `BLOCK` | `1` | One or more unwaived `blocking` findings or failed layers (`checks`, `junit`, `septum`, `openapi`, `spector`, `FE_BE_CONTRACT_DRIFT`, or blocking invariants). |
| `UNKNOWN` | `BLOCK` | `2` | Any engine timed out, crashed, hit `SQLITE_BUSY` / lock timeout, or a matched `blocking` invariant lists a missing/`SKIPPED` engine in `required_engines`. |
| `UNVERIFIED` | `BLOCK` | `2` | `changed_files_count > 0` and **zero** active engines ran (all static/runtime engines `SKIPPED` and no `spector` evidence recorded), emitting `NO_VERIFICATION_ENGINES_RAN`. |

## Diff File Classification Buckets

`classifyChangedFiles` maps each changed path (excluding `.verity/`, `.septum/`, and `.strata/`) into buckets that control adapter activation:

| Bucket | Matching Patterns | Consumers |
| :--- | :--- | :--- |
| `test_files` | `(tests\|__tests__\|spec\|e2e)/` or `*.test.*` / `*.spec.*` (short-circuits other buckets) | Excluded from source buckets |
| `openapi_files` | `(openapi\|swagger)([-_.][^/]+)?.(ya?ml\|json)` | `openapi`, `strata`, `correlator` |
| `config_files` | `package.json`, `tsconfig*.json`, `pnpm-workspace.yaml`, `go.mod`, `pyproject.toml`, `composer.json`, `Cargo.toml`, `.verity/*` | Run metadata |
| `ui_files` | `.vue`, `.svelte`, `.astro`, `.tsx`, `.jsx`, `.css`, `.scss`, `.sass`, `.less`, `.html` | `strata`, `correlator` (`ui_plan`) |
| `js_ts_files` | `.[cm]?[jt]sx?`, `.vue`, `.svelte`, `.astro` | `strata` |
| `backend_files` | `.go`, `.py`, `.php`, `.rs`, `.java`, `.cs`, `.rb`, `.kt`, `.scala`, `.sql`, `.[cm]?[jt]s` | `septum`, `strata` (`flows`) |

Brand-new repositories with zero commits (**unborn `HEAD`**) are supported automatically: Verity compares against Git's canonical empty tree SHA (`4b825dc642cb6eb9a060e54bf8d69288fbee4904`) and classifies all staged and untracked files as added (`A`).
