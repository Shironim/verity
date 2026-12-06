# Verity Verification Workflow

Use Verity to verify changes directly from `git diff` across architecture boundaries, frontend impact/clones, API contracts, command/JUnit checks, and live UI—with zero mandatory `.md` ceremony:

1. **Before non-trivial edits (`verity_plan` / `verity plan`):** Check `.verity/invariants.yml` matches, duplicate/clone risks, and blast-radius consumers on target files.
2. **After edits (`verity_verify` / `verity verify`):** Run diff-first verification (`base: "HEAD"`, `candidate: "working-tree"` or `"staged"`). Pass `verbosity: "summary"` (CLI `--summary`) on large diffs or multi-commit (`atomic-commit`) batches to keep responses lean while checking `gate`, `run_id`, and `ui_plan`. Verity fails closed (`gate: "BLOCK"`, `verification: "UNKNOWN"`) if an engine errors, times out, hits `SQLITE_BUSY`, or a blocking invariant's `required_engines` did not run. Inspect `gate.unwaived_blocking`, `gate.warnings`, and `gate.limitations` (including any `*_truncated` notices).
3. **If `ui_plan` lists affected routes:** Verify them with Spector MCP (`spector_diagnose`, `spector_capture_screenshot`) and attach the result via `verity_record_evidence` (or `verity record`).
4. **Before commit/PR (`verity_dossier` / `verity dossier`):** Generate the review dossier (`STALE` indicates workspace changes after the run) or record a justified waiver strictly bound to the current `diff_fingerprint` (or configure recurring known-safe rules via `auto_waivers` in `.verity/invariants.yml`).
