# Stacked Gate, Waivers & Evidence Ledger

Verity separates advisory gate evaluation (`evaluateStackedGate`) from atomic evidence persistence (`evidence-store.ts`) and human reporting (`dossier.ts`).

## Stacked Gate Rules

Implemented in [policy.ts](../../src/core/verification/policy.ts):

- **Waiver Matching:** Waivers only suppress `blocking` findings when **both** `waiver.finding_id === finding.id` and `waiver.diff_fingerprint === input.diff_fingerprint`.
- **Layer Verdict Aggregation:**
  - `SKIPPED` $\rightarrow$ recorded in `skipped_engines`.
  - `UNKNOWN` $\rightarrow$ recorded in `unknown_engines`.
  - `FAIL` $\rightarrow$ recorded in `failed_engines` unless every blocking finding in that layer has a matching fingerprint-bound waiver.
- **Invariant Escalation:** Any `blocking` invariant in `matched_invariants` whose `required_engines` includes a missing or `SKIPPED` engine adds that engine to `unknown_engines` and emits an `INVARIANT_MATCHED` warning.
- **Engine Readiness Warnings & `UNVERIFIED` Protection:**
  - Relevant engines reported as `missing` or `needs_init` by `inspectEngineReadiness` emit `ENGINE_NOT_INSTALLED` / `ENGINE_NOT_INDEXED` warnings with OS-appropriate copy-paste install/init commands.
  - When `changed_files_count > 0` and zero active verification engines executed (all static/runtime engines `SKIPPED` and no recorded Spector evidence), `evaluateStackedGate` emits `NO_VERIFICATION_ENGINES_RAN` and resolves to **`UNVERIFIED` (`gate: 'BLOCK'`)** rather than returning a false `ALLOW`.
- **Final Verdict:**
  - `unwaived_blocking.length > 0 || failed_engines.length > 0` $\rightarrow$ `verification: 'FAIL'`, `gate: 'BLOCK'`.
  - Else `unknown_engines.length > 0` $\rightarrow$ `verification: 'UNKNOWN'`, `gate: 'BLOCK'`.
  - Else zero active engines on a non-empty diff $\rightarrow$ `verification: 'UNVERIFIED'`, `gate: 'BLOCK'`.
  - Else $\rightarrow$ `verification: 'PASS'`, `gate: 'ALLOW'`.

## Atomic Evidence Ledger (`.verity/runs/`)

Implemented in [evidence-store.ts](../../src/core/verification/evidence-store.ts):

- **Schema:** `verity.run.v2` (`VerityRunRecord`), stored at `.verity/runs/<uuid>.json`.
- **Atomic Writes:** `publishRunRecord` writes to a `0o600` `wx` `.pending` file, calls `fsync`, links to `<uuid>.json`, and removes `.pending`. `updateRunRecordAtomic` runs inside `withEngineLock(..., 'ledger')`, atomically replaces via `rename`, and unlinks `.pending` on error.
- **$O(1)$ Latest Pointer & Ring-Buffer Auto-Pruning:**
  - `publishRunRecord` atomically updates `.verity/runs/latest.json` (`verity.latest.v1`) and prunes older UUID run files beyond `DEFAULT_MAX_RETAINED_RUNS = 20`, keeping local disk usage bounded.
  - `loadLatestRun` reads `latest.json` first for **$O(1)$ direct lookup** (`loadRunById`). If `latest.json` is absent or points to a missing/corrupt record, it falls back safely to scanning `.verity/runs/` (batched `lstat` of 32, validating up to 25 newest valid `v2` records, skipping corrupt/legacy files when valid records exist).

## Fingerprint-Bound Evidence Attachment & Dossier

- **`recordRunEvidence`:** Re-computes `collectGitDiff(workspaceRoot, existing.base_ref, existing.candidate)` before writing Spector results or waivers; any change to the diff throws `DIFF_FINGERPRINT_MISMATCH`. Preserves `ui_plan_*` limitations when recomputing `gate`.
- **`getRunDossier` & `renderDossierMarkdown` ([dossier.ts](../../src/core/dossier.ts)):** Compares `run.diff_fingerprint` against live `collectGitDiff`, flags `STALE: workspace changed after this run` in Markdown (and `stale: true` / exit code `2` in CLI) when drifted, and renders a **Missing or Uninitialized Verification Engines** section with copy-paste commands whenever relevant engines are unavailable.
