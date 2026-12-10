---
title: verity_record_evidence & verity_dossier
description: Attach fingerprint-bound Spector UI evidence or waivers and render live-checked verification dossiers.
badge: Ledger
---

`verity_record_evidence` and `verity_dossier` close the verification loop by attaching live browser evidence or justified waivers to a sealed run and verifying freshness before review or commit.

## `verity_record_evidence`

Attaches live `spector` UI verification results and/or a structured `waiver` to an existing `runId` inside an exclusive `ledger` lock (`withEngineLock(..., 'ledger')`).

### Parameters

| Parameter | Type | Required | Description |
| :--- | :--- | :--- | :--- |
| `rootDir` | `string` | No | Workspace root directory (defaults to `process.cwd()`). |
| `runId` | `string` | **Yes** | Existing run UUID returned by `verity_verify`. |
| `spector` | `object` | No | Normalized live `spector` UI verification payload for an affected route. |
| `waiver` | `object` | No | Structured waiver `{ finding_id, reason, reviewer }` (all three strings required). |

### Spector Payload Shape

`normalizeSpectorEvidence` validates and normalizes the `spector` object:

```json
{
  "rootDir": "/path/to/repo",
  "runId": "550e8400-e29b-41d4-a716-446655440000",
  "spector": {
    "planned_route": "http://localhost:3000/products/[sku]",
    "route": "http://localhost:3000/products/mug",
    "status": "PASS",
    "source_files": ["apps/web/pages/products/[sku].vue"],
    "console_errors": [],
    "failed_requests": [],
    "layout_issues": [],
    "a11y_issues": [],
    "screenshot_paths": [".spector/product-mug.png"],
    "notes": "Verified desktop and mobile viewports after token update."
  }
}
```

- `route` (non-empty string) and `status` (`'PASS'` or `'FAIL'`) are required.
- **Static route**: Omit `planned_route` and set `route` to the exact `ui_plan` target.
- **Dynamic `[param]` route**: Set `route` to the concrete HTTP(S) URL verified in Chrome and `planned_route` to the exact `ui_plan` template. Set `engines.spector.base_url` in `.verity/config.json` to enforce origin matching.
- **Unmapped target (`<dev-route-for-changed-ui>`)**: Cannot be verified directly as `route`. Pass the concrete local HTTP(S) URL in `route`, set `planned_route: "<dev-route-for-changed-ui>"`, and include at least one `screenshot_paths` artifact for `PASS` (or record an explicit waiver).
- `notes` is trimmed and capped at `1,000` characters.
- Any `status: 'FAIL'`, console errors, failed HTTP requests, layout issues, or accessibility issues cause `evaluateSpectorLayer` to emit blocking `UI_REGRESSION_DETECTED` findings.

### `diff_fingerprint`-Bound Waivers & Anti-Stale Enforcement

Before mutating `.verity/runs/<uuid>.json`, `recordRunEvidence` re-runs `collectGitDiff(workspaceRoot, existing.base_ref, existing.candidate)`:

1. If the workspace diff changed by even 1 byte since `verity_verify` ran, `recordRunEvidence` rejects the update with **`DIFF_FINGERPRINT_MISMATCH`**.
2. Waivers are stored with `diff_fingerprint: existing.diff_fingerprint` and only suppress a `blocking` finding during `evaluateStackedGate` when **both** `waiver.finding_id === finding.id` **and** `waiver.diff_fingerprint === input.diff_fingerprint`.
3. Re-evaluating the gate preserves prior `ui_plan_source_files_truncated` and `ui_plan_routes_truncated` limitations.

CLI equivalent:

```bash
# Attach Spector evidence from JSON file
verity record --run-id <uuid> --spector-file .spector/report.json

# Record a fingerprint-bound waiver
verity record --run-id <uuid> \
  --finding-id "correlator:fe-be-drift:POST:/orders" \
  --reason "Frontend intentionally uses legacy endpoint behind feature flag" \
  --reviewer "dimas"
```

---

## `verity_dossier`

Renders a human-first 60-second verification dossier from the latest or a specific run record.

### Parameters

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `rootDir` | `string` | `process.cwd()` | Workspace root directory. |
| `runId` | `string` | latest run | Specific run UUID; when omitted, resolves `.verity/runs/latest.json` (`verity.latest.v1`) in $O(1)$. |
| `format` | `'markdown' \| 'json'` | `'markdown'` | Output format (`json` returns `{ run, stale, current_diff_fingerprint }`). |

### $O(1)$ Lookup, `STALE` Detection & Exit Codes

- **Fast lookup**: `loadLatestRun` reads `.verity/runs/latest.json` first and loads that run directly via `loadRunById`. If `latest.json` is absent or points to a missing/corrupt file, it falls back to scanning `.verity/runs/` (batched `lstat` of 32, validating up to the 25 newest valid `verity.run.v2` files).
- **Live freshness check**: `getRunDossier` computes the current `diff_fingerprint` via `collectGitDiff(workspaceRoot, run.base_ref, run.candidate)`. If `current_diff_fingerprint !== run.diff_fingerprint`:
  - Markdown output banners **`STALE: workspace changed after this run`**.
  - JSON output sets `stale: true`.
  - CLI `verity dossier` exits with **`2`** (`BLOCK` / `STALE`), even if the stored run had `gate: ALLOW`.
- **Missing or uninitialized engines**: Whenever relevant ecosystem engines are `missing` or `needs_init`, `renderDossierMarkdown` includes a **Missing or Uninitialized Verification Engines** section with OS-appropriate copy-paste install/init commands.
