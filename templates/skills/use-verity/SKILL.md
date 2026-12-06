---
name: use-verity
description: Use when running Verity MCP tools (verity_plan, verity_verify, verity_record_evidence, verity_dossier) or CLI commands (verity plan, verify, record, dossier, hook, stats, update) to verify git diffs across septum, strata, openapi-mcp, spector, command checks, and JUnit runners.
---
<!-- managed-marker: verity-skill-v2 -->

# Using Verity (Diff-First Verification Loop)

Verity requires **zero mandatory `.md` contracts**. It starts from `git diff`, computes a SHA-256 `diff_fingerprint`, orchestrates active engines (`septum`, `strata`, `openapi-mcp`, `spector`, plus optional `checks`/`junit` in `.verity/config.json`), and writes an atomic `verity.run.v2` run record under `.verity/runs/`.

## 1. Pre-Edit Triage (`verity_plan` / `verity plan`)

- Call `verity_plan` with `files` you intend to edit (or omit `files` to inspect current working-tree changes).
- Review `matched_invariants` (from optional `.verity/invariants.yml`), duplicate/clone pairs, and blast-radius consumers before editing.

## 2. Diff-First Verification (`verity_verify` / `verity verify`)

- Run after editing (`base: "HEAD"`, `candidate: "working-tree"`, `candidate: "staged"`, or an explicit commit ref `<sha>`).
- Pass `verbosity: "summary"` (or CLI `--summary --json`) on large UI diffs or multi-commit (`atomic-commit`) batches to get a lean payload (`run_id`, `diff_fingerprint`, `gate`, `layers` summary, `ui_plan`). Default `verbosity: "compact"` caps `related_files` and `ui_plan[].source_files` at 5 items per entry; use `verbosity: "full"` when complete lists are required.
- **Atomic-commit staged batching:** When splitting a dirty working tree into multiple commits, stage each commit batch explicitly (`git add <paths>`), run `verity_verify({ candidate: "staged", verbosity: "summary" })`, and commit. `verity hook verify-gate` automatically evaluates the `staged` index on `git commit` commands (when staged changes exist and `-a`/`--all` is not used) so remaining unstaged files in `working-tree` do not trigger false `STALE_VERIFICATION_RUN` blocks.
- **Fail-closed gate semantics:**
  - `ALLOW` (`PASS`, CLI exit `0`): zero unwaived blocking findings, zero failed/unknown engines, at least one active engine ran (or diff is empty), all blocking invariants satisfied.
  - `BLOCK` (`FAIL`, CLI exit `1`): unwaived `blocking` findings or failed required checks/tests.
  - `BLOCK` (`UNKNOWN` / `UNVERIFIED`, CLI exit `2`): engine error/timeout/`SQLITE_BUSY`, a `blocking` invariant missing a `required_engine`, or zero active engines ran on a non-empty diff. **Never treat `UNKNOWN` or `UNVERIFIED` as `ALLOW`.**
- Inspect `gate.unwaived_blocking`, `gate.warnings`, and `gate.limitations`:
  - **`PARTIAL_CLONE_UPDATE`:** One file in a Strata duplicate/template clone pair changed while its clone was untouched. Fix both or consolidate.
  - **`FE_BE_CONTRACT_DRIFT`:** A breaking OpenAPI endpoint change matches an untouched frontend caller detected by Strata. Update the caller or record a waiver.
  - **`BOUNDARY_VIOLATION` / `CIRCULAR_DEPENDENCY`:** Resolve architecture boundary or cycle issues flagged by Septum or Strata.
  - **`ENGINE_NOT_INSTALLED` / `ENGINE_NOT_INDEXED`:** Follow the OS-specific install/init command printed in the dossier; Verity detects installed binaries automatically on the next run.

## 3. Live UI Verification & Waivers (`verity_record_evidence` / `verity record`)

- If `ui_plan` lists affected routes:
  1. Open each target route via Spector MCP (`spector_tabs` -> `spector_diagnose` -> `spector_capture_screenshot`).
  2. Attach results via `verity_record_evidence` with `runId` and `spector: { route, status, source_files, console_errors, failed_requests, layout_issues, a11y_issues, screenshot_paths }`. Set `.verity/config.json` `engines.spector.required_for_ui: true` (or `require_spector: true` on critical `.verity/invariants.yml` paths) to make pending UI routes blocking.
- For intentional breaking changes, record an explicit waiver via `verity_record_evidence` (`waiver: { finding_id, reason, reviewer }`) or `verity record --run-id <uuid> --finding-id <id> --reason <text> --reviewer <name>`.
- For recurring known-safe framework patterns, configure rule-based `auto_waivers` in `.verity/invariants.yml` (`id`, `finding_id` glob, `reason`, optional `engine`, `detail_pattern`, `paths`)—matched findings/unknowns are waived automatically and recorded in `gate.waived_findings`.
- **Fingerprint lock:** Any workspace edit after `verity_verify` invalidates `diff_fingerprint` (`DIFF_FINGERPRINT_MISMATCH`); re-run `verity_verify` before attaching evidence or waivers.

## 4. Human Review Dossier (`verity_dossier` / `verity dossier`)

- Call `verity_dossier` (`format: "markdown"`) or run `verity dossier` (Markdown by default, `--json` for JSON) for a concise PR/review summary.
- **CLI Maintenance & Hooks:** `verity init` scaffolds harness hooks, starter `.verity/invariants.yml`, and starter `.verity/config.json` checks (auto-detecting `typecheck`/`test`/`build` in root and common app subdirectories such as `web/`); `verity hook <pre-edit|verify-gate> [--staged]` enforces invariant triage and verified-commit gates; `verity stats` summarizes telemetry; `verity update` self-updates binaries and engine versions.
- **Optional `.verity/invariants.yml` fields:** `exempt_paths`, `auto_waivers`, plus per-invariant `co_change_paths`, `required_engines`, `require_checks`, and `require_spector`.
