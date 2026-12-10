---
title: MCP Tools Overview
description: Four strict-schema MCP tools exposed by verity mcp over stdio with direct CLI parity.
badge: 4 Tools
---

Start the MCP server over `stdio` with:

```bash
verity mcp
```

Verity exposes four tools defined in `src/mcp/tools.ts`. Every tool enforces `additionalProperties: false` and rejects unknown keys, non-object payloads, or empty string arguments with structured `AdapterInputError` reports (`isError: true`).

## Tool Summary

| MCP Tool | CLI Equivalent | Purpose |
| :--- | :--- | :--- |
| [`verity_plan`](/docs/tools/plan-and-verify#verity_plan) | `verity plan` | Pre-edit triage: matched `.verity/invariants.yml` rules, clones, blast-radius consumers (`septum`/`strata`), and engine readiness. |
| [`verity_verify`](/docs/tools/plan-and-verify#verity_verify) | `verity verify` | $O(1)$ diff-first multi-engine verification, cross-engine drift correlation, `ui_plan` generation, and atomic ledger write. |
| [`verity_record_evidence`](/docs/tools/evidence-and-dossier#verity_record_evidence) | `verity record` | Attach live `spector` UI verification results or a `diff_fingerprint`-bound waiver and recompute the gate. |
| [`verity_dossier`](/docs/tools/evidence-and-dossier#verity_dossier) | `verity dossier` | Render the latest or specified run dossier in Markdown or JSON with live `STALE` detection. |

## MCP Workflow Prompts

Verity registers three MCP prompts to guide agent workflows:

1. **`plan-safe-change`** — Runs `verity_plan` on target files before editing to inspect matched invariants, clones, and downstream consumers.
2. **`verify-before-commit`** — Runs `verity_verify` over the diff, resolves blocking findings or `ui_plan` routes, and confirms `verity_dossier`.
3. **`record-ui-evidence`** — Guides `spector_diagnose` / `spector_capture_screenshot` inspection and attaches results via `verity_record_evidence`.

## Recommended Agent Workflow

1. **Before risky edits**: Call `verity_plan({ files })` to surface invariants, clone pairs, and downstream consumers.
2. **After edits**: Call `verity_verify()` to run all relevant engines in parallel and obtain a `run_id`, `gate`, and optional `ui_plan`.
3. **If `ui_plan` has routes**: Inspect those routes with Spector (`spector_diagnose`, `spector_capture_screenshot`) and attach the outcome via `verity_record_evidence({ runId, spector })`.
4. **Before finishing or committing**: Call `verity_dossier({ runId })` to confirm `gate: ALLOW` and verify the workspace is not `STALE`.
