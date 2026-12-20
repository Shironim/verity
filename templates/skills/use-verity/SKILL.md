---
name: use-verity
description: >-
  Run Verity diff-first verification (`verity_plan`, `verity_verify`, `verity_record_evidence`, `verity_dossier` or CLI `verity plan|verify|record|dossier|hook|stats|update`) across septum, strata, openapi-mcp, spector, checks, and JUnit. Use before risky edits, after edits before finishing/committing, or when attaching live UI evidence and waivers.
---
<!-- managed-marker: verity-skill-v2 -->

# Using Verity

Verity verifies changes directly from `git diff` into a fail-closed gate (`ALLOW` / `BLOCK`) bound to a SHA-256 `diff_fingerprint`. Zero `.md` contract files are required.

## Core Loop

1. **Before non-trivial edits (`verity_plan`):** Pass target `files` (or omit to inspect current diff). Check `matched_invariants`, duplicate/clone pairs, and blast-radius consumers before editing.
2. **After edits (`verity_verify`):** Run with `base: "HEAD"` and `candidate: "working-tree"` (or `"staged"` / `<sha>`). Pass `tier: "fast"` (CLI `--tier fast`) during iteration, `only_failed: true` (`--only-failed`) to re-run only failing/blocking layers, and `carry_forward_passed: true` (`--carry-forward-passed`) to reuse prior `PASS` layers. Use `verbosity: "summary"` (CLI `--summary --json`) on large diffs to keep output lean; default `compact` caps `related_files` and `ui_plan[].source_files` at 5 items.
3. **If `ui_plan` is non-empty (`verity_record_evidence`):** Verify each route in Chrome via Spector (`spector_tabs` → `spector_diagnose` → `spector_capture_screenshot`) and attach the result to `runId`.
4. **Before commit/PR (`verity_dossier`):** Confirm the latest run is `ALLOW` and not `STALE`.

## Non-Obvious Traps (Avoid These Failure Modes)

- **Never treat `UNKNOWN` or `UNVERIFIED` as `ALLOW`.** Both exit `2` (`gate: "BLOCK"`). Common causes: engine crash/timeout/`SQLITE_BUSY`, missing `required_engines`, zero active engines on a non-empty diff, or JUnit executing 0 test cases (`junit_no_cases_executed`).
- **Staged verification requires no unstaged drift on tracked files.** When running `candidate: "staged"` (e.g., atomic-commit batching), stage or stash unstaged edits on tracked files first—otherwise working-tree-backed layers (`strata`, `checks`, `junit`) fail closed with `STAGED_WORKING_TREE_DRIFT`.
- **1-byte edits invalidate the run (`DIFF_FINGERPRINT_MISMATCH`).** Never edit files between `verity_verify` and `verity_record_evidence` (or commit); re-run `verity_verify` after any edit.
- **Spector `planned_route` rules:**
  - *Static route:* omit `planned_route`, put the exact `ui_plan` target in `route`.
  - *Dynamic `[param]` route:* put the concrete Chrome HTTP(S) URL in `route` and the exact `ui_plan` template in `planned_route`.
  - *Unmapped `<dev-route-for-changed-ui>`:* never pass it directly as `route`. Pass the concrete local HTTP(S) URL in `route`, set `planned_route: "<dev-route-for-changed-ui>"`, and include at least one `screenshot_paths` artifact for `PASS` (or record a waiver).
- **Finding triage:**
  - `PARTIAL_CLONE_UPDATE`: update the twin file or consolidate the clone.
  - `FE_BE_CONTRACT_DRIFT`: update the untouched frontend caller (or declare OpenAPI `servers` / `engines.openapi.service_origins` if flagged as an ambiguous-origin `warning`).
  - `COVERAGE_GAP`: add tests or UI flow coverage for the newly added OpenAPI endpoint (`ENDPOINT_ADDED`).
  - `ENGINE_NOT_INSTALLED` / `ENGINE_NOT_INDEXED`: run the OS-specific install/init command from the dossier; Verity auto-detects binaries on the next run.

## Waivers & Configuration

- **One-off waiver:** Attach via `verity_record_evidence` (`waiver: { finding_id, reason, reviewer }`) bound to the current `diff_fingerprint`.
- **Recurring known-safe patterns:** Define `auto_waivers` in `.verity/invariants.yml` (`id`, `finding_id` glob, `reason`, optional `engine`, `detail_pattern`, `paths`).
- **Optional config files:** `.verity/invariants.yml` (`exempt_paths`, `invariants`, `auto_waivers`) and `.verity/config.json` (`checks[]`, `runner` with `{junit_report}`, `engines.*`).
