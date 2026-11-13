---
contract_schema: verity.feature.v2
feature_id: verification.mcp-unified-check
domain: verification
owner: verity-maintainers
status: approved
revision: 1
approval_review:
  reviewer: user
  reviewed_at: "2026-11-13T19:38:48.000Z"
  reference: "user-review-2026-11-14"
implementation:
  key_files:
    - src/mcp/tools.ts
    - src/core/contracts/check.ts
    - src/core/verification/evaluate.ts
  test_files:
    - tests/cli-mcp-parity.test.ts
    - tests/review-context.test.ts
    - tests/mcp-server.test.ts
verifications:
  - id: VER-MCP-CHECK-01
    covers_scenarios:
      - SCN-01
      - SCN-02
      - SCN-03
    kind: junit
    test_case_ids:
      - "CLI and MCP discovery parity::returns the same per-invariant gate report from CLI and MCP"
      - "CLI and MCP discovery parity::rejects malformed MCP paths rather than coercing objects to strings"
      - "review context declared mappings::emits static WEAK_TEST_ORACLE_SUSPECTED warnings from checkFeatureContractWithAudit and verity_contract_check without breaking COMPLETE status"
      - "review context declared mappings::surfaces classified document_diffs and PROSE_CONTEXT_CHANGED across discover, contract check (CLI & MCP) without false STALE"
      - "verification MCP surface::returns explicit errors for missing contracts and malformed arguments"
    required: true
---

# verity_check

Feature ID: `verification.mcp-unified-check`  
Domain: `verification`  
Status: `draft`

## Tujuan dan kebutuhan bisnis

AI agent membutuhkan satu pintu pemeriksaan *read-only* di MCP untuk memvalidasi kontrak `.md` sekaligus mengevaluasi kesiapan gate (`ALLOW`/`BLOCK`, `CURRENT`/`STALE`) beserta sinyal tindakan terstruktur (`action_required`) tanpa harus menebak perbedaan antara `contract check` dan `gate evaluate` dan tanpa mengeksekusi test runner.

## Ruang lingkup dan batasan

- **Mencakup:** Penggabungan hasil `checkFeatureContractWithAudit` (kelengkapan relasi, `WEAK_TEST_ORACLE_SUSPECTED`, `SECTION_NOTES_OUTSIDE_TABLE`) dan `evaluateContractGate` (`gate`, `evidence_freshness`, `document_diffs`, `changed_transitive_files`, `obligations`, `checks`) ke satu MCP tool `verity_check`, plus sinyal `action_required` (`RESOLVE_CONTRACT_GAPS`, `STRENGTHEN_WEAK_TESTS`, `VERIFY_SEMANTIC_SYNC`).
- **Non-Goals / Scope Exclusions:**
  - Tidak menjalankan test runner atau `checks[]` (tugas [`verity_verify`](verity_verify.md)).
  - Tidak menulis file kontrak atau menyetujui kontrak (`status: approved`).
  - Di CLI, `verity contract check` ([`contract-check.md`](contract-check.md)) dan `verity gate evaluate` ([`gate-evaluate.md`](gate-evaluate.md)) tetap terpisah untuk kebutuhan hook/CI ringan.

## Kebutuhan dan perilaku yang diharapkan

| ID | Kebutuhan | Sumber |
| --- | --- | --- |
| CHK-01 | Menyatukan validasi kontrak statis (`completeness`, `warnings`) dan evaluasi readiness gate (`ALLOW`/`BLOCK`, `CURRENT`/`STALE`) dalam satu MCP tool `verity_check` yang read-only. | Verity Simplified MCP Surface Spec |
| CHK-02 | Memancarkan sinyal terstruktur `action_required` (`RESOLVE_CONTRACT_GAPS`, `STRENGTHEN_WEAK_TESTS`, `VERIFY_SEMANTIC_SYNC`) agar agent tidak sekadar mengulang `verity_verify` tanpa memeriksa sinkronisasi `.md` ↔ code. | Verity Anti-Drift Policy |
| CHK-03 | Menolak argumen `filePath` yang kosong atau bertipe non-string dengan error terstruktur `INVALID_ARGUMENT`. | Verity MCP Adapter Contract |

## Invariant yang diketahui

| ID | Kebutuhan Terkait | Invariant | Kondisi Berlaku |
| --- | --- | --- | --- |
| CHK-INV-01 | CHK-01, CHK-02 | `verity_check` selalu read-only: tidak menjalankan test runner, tidak mengubah `.md`, dan mempertahankan konsistensi hasil gate dengan CLI `verity gate evaluate`. | Setiap pemanggilan MCP `verity_check` pada kontrak valid. |
| CHK-INV-02 | CHK-02 | Sinyal `STRENGTHEN_WEAK_TESTS` dan `VERIFY_SEMANTIC_SYNC` hanya muncul sesuai kondisi objektif (weak test warning atau evidence `STALE` non-prose), tanpa memblokir edit narasi `CONTEXT_PROSE_CHANGED`. | Saat memeriksa kontrak yang memiliki weak tests atau input berubah. |
| CHK-INV-03 | CHK-03 | Input `filePath` invalid/kosong ditolak eksplisit dengan `isError: true` sebelum membaca filesystem. | Sebelum proses audit dan gate berjalan. |

## Skenario penerimaan

| ID | Invariant | Tipe | Kondisi & Aksi | Hasil yang diharapkan |
| --- | --- | --- | --- | --- |
| SCN-01 | CHK-INV-01, CHK-INV-02 | happy | `verity_check` dipanggil pada kontrak lengkap dengan weak tests atau setelah edit narasi `.md` | Mengembalikan field gate yang setara dengan CLI, `completeness`, `warnings` (`WEAK_TEST_ORACLE_SUSPECTED`), `document_diffs`, serta `action_required` sesuai temuan. |
| SCN-02 | CHK-INV-03 | unhappy | `verity_check` dipanggil dengan `filePath` kosong atau objek `{ path: ... }` | Mengembalikan error MCP `isError: true` dengan pesan `Argument 'filePath' must be a non-empty string.`. |
| SCN-03 | CHK-INV-01, CHK-INV-02 | edge | Kontrak hanya mengalami edit narasi non-normatif (`CONTEXT_PROSE_CHANGED`) | Gate tetap `ALLOW` dan `evidence_freshness: CURRENT` tanpa memicu false `STALE`. |

## Pertanyaan terbuka dan catatan implementasi

- `open_questions: []`
- Titik penelusuran: [`src/mcp/tools.ts`](../../src/mcp/tools.ts), [`tests/cli-mcp-parity.test.ts`](../../tests/cli-mcp-parity.test.ts), [`tests/review-context.test.ts`](../../tests/review-context.test.ts).
