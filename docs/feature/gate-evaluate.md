---
contract_schema: verity.feature.v2
feature_id: verification.evidence-assessment
domain: verification
owner: verity-maintainers
status: approved
revision: 3
approval_review:
  reviewer: user
  reviewed_at: "2026-11-13T19:38:48.000Z"
  reference: "user-review-2026-11-14"
implementation:
  key_files:
    - src/core/verification/freshness.ts
    - src/core/verification/evaluate.ts
    - src/core/verification/policy.ts
    - src/core/verification/inputs.ts
    - src/core/verification/evidence-store.ts
  test_files:
    - tests/feature-evidence-consistency.test.ts
    - tests/verification-policy.test.ts
    - tests/verification-gate.test.ts
    - tests/verification-diagnostics.test.ts
    - tests/evidence-store.test.ts
    - tests/transitive-staleness.test.ts
verifications:
  - id: VER-GATE-01
    covers_scenarios:
      - SCN-01
      - SCN-02
      - SCN-03
      - SCN-04
      - SCN-05
      - SCN-06
      - SCN-07
      - SCN-08
    kind: junit
    test_case_ids:
      - "verification gate policy::allows a complete, approved, current required assessment as advisory only"
      - "verification gate policy::blocks NOT_RUN, stale evidence, draft contracts, and missing approval records"
      - "current evidence gate assembly::demonstrates 3-pillar freshness invalidation on contract, key_files, and test_files independently"
      - "current evidence gate assembly::invalidates evidence when a referenced cross-domain rule changes, without any Git repository"
      - "current evidence gate assembly::keeps gate CURRENT on Domain .md narrative prose edits and BLOCKs on domain YAML rule edits"
      - "current evidence gate assembly::surfaces SECTION_NOTES_OUTSIDE_TABLE without breaking ALLOW when prose notes sit beside a normative table"
      - "verification diagnostics::does not block a valid contract because an unrelated domain is malformed"
      - "versioned evidence store and execution identity::validates md_snapshots shapes fail-closed and falls back to strict raw SHA check when omitted"
    required: true
  - id: VER-GATE-CONSISTENCY
    covers_scenarios: [SCN-GATE-CONSISTENCY]
    kind: junit
    test_case_ids:
      - "feature evidence consistency across operations::uses the same config and environment freshness without requiring SQLite"
    required: true
---

# verity gate evaluate (MCP: `verity_check`)

Feature ID: `verification.evidence-assessment`  
Domain: `verification`  
Status: `draft`

## Tujuan dan kebutuhan bisnis

Pengguna dan agent perlu penilaian deterministik dan *fail-closed* apakah evidence tersimpan saat ini masih sah dan cukup untuk seluruh kewajiban kontrak yang dideklarasikan — sekaligus membedakan mutasi aturan bisnis/kode (`BLOCK` / `STALE`) dari penyuntingan narasi `.md` oleh manusia (`CURRENT` + `advisory_signals` & `document_diffs`). Di MCP, evaluasi gate ini digabung ke `verity_check` bersama audit kontrak statis dan sinyal `action_required` (`RESOLVE_CONTRACT_GAPS`, `STRENGTHEN_WEAK_TESTS`, `VERIFY_SEMANTIC_SYNC`).

## Ruang lingkup dan batasan

- **Mencakup:** Evaluasi kontrak aktif, kepemilikan katalog (`catalog_diagnostics` terisolasi), kebijakan gate murni (`evaluateGate`: selalu berlabel `advisory` dengan `scope`), validasi fail-closed struktur evidence (`md_snapshots`, `execution_context`, `input_snapshot`, konflik timestamp), pengecekan ulang hash 3-pilar + direktori check + dependensi transitif (`TRANSITIVE_DEPENDENCY_CHANGED`), serta triase zona `.md` kontrak & domain (`NORMATIVE_CHANGED` memblokir vs `CONTEXT_PROSE_CHANGED`/`FORMAT_ONLY_CHANGED` tetap `CURRENT` + `advisory_signals` & `document_diffs`).
- **Non-Goals / Scope Exclusions:** Tidak menjalankan runner/test, tidak mengedit kode atau dokumen `.md`, tidak menyetujui kontrak (`status: approved`), dan tidak memblokir fitur valid karena error sintaks di domain lain yang tidak berhubungan.

## Mekanisme dan alur kerja

1. Muat kontrak & katalog, lalu kumpulkan seluruh path input wajib (kontrak, `.verity/config.json`, `key_files`, dependensi transitif, `test_files`, domain terkait, dan input direktori `checks[]`).
2. Pilih evidence terbaru yang valid di `.verity/runs/` secara fail-closed (record korup di scope fitur langsung menjadi `INVALID` tanpa fallback ke `PASS` lama).
3. Cocokkan `contract_revision`, `execution_context`, dan hash SHA-256 setiap input; jika `.md` kontrak atau domain berubah, periksa `md_snapshots` & `doc_baselines`: perubahan zona normatif menandai `STALE` (`NORMATIVE_CHANGED`), sedangkan perubahan narasi saja tetap `CURRENT` sambil mengisi `advisory_signals` (`PROSE_CONTEXT_CHANGED`, `SECTION_NOTES_OUTSIDE_TABLE`) dan `document_diffs`.
4. Proyeksikan hasil ke `evaluateGate`: `ALLOW` hanya jika kontrak `COMPLETE`, `approved` dengan `approval_review`, `CURRENT`, serta seluruh kewajiban required `PASS`. CLI keluar dengan exit code `0` (`ALLOW`), `1` (proven required `FAIL`), atau `2` (`BLOCK`/`UNKNOWN`).

## Kebutuhan dan perilaku yang diharapkan

| ID | Kebutuhan | Sumber |
| --- | --- | --- |
| GATE-01 | Menilai kontrak aktif terhadap kewajiban yang dicatat dan evidence tersimpan terbaru secara deterministik tanpa mengeksekusi ulang test. | Verity Product Specification |
| GATE-02 | Memeriksa kelengkapan definisi, status persetujuan (`approved` + `approval_review`), kepemilikan katalog, hasil required verifiers/checks, dan kesesuaian `execution_context`. | Verity Product Specification |
| GATE-03 | Mengembalikan `ALLOW` berlabel `advisory` hanya jika semua syarat terpenuhi; menghasilkan `BLOCK` disertai reason codes yang jelas jika gagal, draft, atau bukti tidak cukup. | Verity Product Specification |
| GATE-04 | Mendeteksi evidence kedaluwarsa (`STALE`) ketika `key_files`, dependensi transitif, `test_files`, direktori input check, atau zona normatif kontrak/domain berubah. | Verity Zone & Freshness Spec |
| GATE-05 | Menjaga evidence tetap `CURRENT` dan gate tetap `ALLOW` saat hanya narasi kontekstual/formatting `.md` berubah, sambil memancarkan `advisory_signals` dan `document_diffs` terklasifikasi. | Verity Zone & Freshness Spec |
| GATE-06 | Memvalidasi bentuk persisted evidence (termasuk `md_snapshots`) secara fail-closed (`INVALID`), dan menjaga fallback ketat raw SHA pada evidence lama tanpa `md_snapshots`. | Verity Security & Storage Spec |
| GATE-07 | Memisahkan hasil per kewajiban, `business_verification`, `check_status`, dan `catalog_diagnostics` agar domain lain yang rusak tidak memblokir fitur valid. | Verity Catalog Specification |
| GATE-CONSISTENCY-REQ | Discovery dan gate memakai penilaian freshness yang sama serta tidak menulis state saat evaluasi. | CONTEXT_PROJECT.md; accepted consolidation plan 2026-11-13 |

## Invariant yang diketahui

| ID | Kebutuhan Terkait | Invariant | Kondisi Berlaku |
| --- | --- | --- | --- |
| GATE-INV-01 | GATE-01, GATE-02, GATE-04, GATE-05 | Evidence hilang, korup (`INVALID`), `STALE` (mutasi zona normatif kontrak/domain, `key_files`, dependensi transitif, `test_files`), atau kontrak `draft` selalu menghasilkan `BLOCK`; edit narasi non-normatif `.md` tetap `CURRENT` dengan `advisory_signals`. | Dalam scope fitur yang dideklarasikan dokumen ini. |
| GATE-INV-02 | GATE-02, GATE-07 | Kegagalan required verifier atau required check (`FAIL`/`UNKNOWN`) tidak pernah tertutupi oleh hasil `PASS` pada kewajiban lain. | Agregasi kebijakan gate. |
| GATE-INV-03 | GATE-06 | Record korup atau `md_snapshots` hasil manipulasi selalu menghasilkan `INVALID`/`BLOCK` tanpa pernah jatuh mundur ke `PASS` yang lebih lama. | Dekoding boundary evidence di `.verity/runs/`. |
| GATE-INV-04 | GATE-03, GATE-07 | Keputusan `ALLOW` selalu berlabel `advisory` pada scope deklaratif (`declared_invariants_only`) dan tidak dipengaruhi oleh error domain lain yang tidak terkait. | Setiap laporan `ContractGateReport`. |
| GATE-CONSISTENCY-INV | GATE-CONSISTENCY-REQ | Discovery dan gate memakai penilaian freshness yang sama serta tidak menulis state saat evaluasi. | Dalam scope input dan evidence yang dideklarasikan. |

## Skenario penerimaan

| ID | Invariant | Tipe | Kondisi & Aksi | Hasil yang diharapkan |
| --- | --- | --- | --- | --- |
| SCN-01 | GATE-INV-01, GATE-INV-04 | happy | Kontrak `approved` lengkap dan seluruh required checks/tests `PASS` dengan evidence `CURRENT` | Gate mengembalikan `ALLOW` (`advisory`) dengan scope & keterbatasan eksplisit. |
| SCN-02 | GATE-INV-01 | unhappy | Seluruh test `PASS`, tetapi kontrak masih `draft` atau `approval_review` tidak ada | Gate mengembalikan `BLOCK` (`CONTRACT_NOT_APPROVED`), sementara hasil test tetap terlihat `PASS`. |
| SCN-03 | GATE-INV-02 | unhappy | Satu required test `FAILED`/`SKIPPED` atau required technical check gagal | Gate mengembalikan `BLOCK` sambil mempertahankan visibilitas kewajiban lain yang lulus. |
| SCN-04 | GATE-INV-01 | edge | Setelah `verify`, hanya narasi/komentar/catatan luar tabel pada `.md` kontrak atau domain yang diubah | `evidence_freshness` tetap `CURRENT`, gate tidak `BLOCK` oleh `EVIDENCE_STALE`, dan `advisory_signals` + `document_diffs` (`CONTEXT_PROSE_CHANGED` / `SECTION_NOTES_OUTSIDE_TABLE`) muncul. |
| SCN-05 | GATE-INV-01 | edge | Setelah `verify`, zona normatif kontrak/domain (tabel atau YAML), `key_files`, `test_files`, atau dependensi transitif berubah | `BLOCK` dengan `evidence_freshness: STALE` (`EVIDENCE_STALE` / `TRANSITIVE_DEPENDENCY_CHANGED`) dan `document_diffs` (`NORMATIVE_CHANGED`). |
| SCN-06 | GATE-INV-04 | edge | Domain lain yang tidak berhubungan memiliki error sintaks | Error tampil di `catalog_diagnostics` tanpa memblokir fitur yang valid. |
| SCN-07 | GATE-INV-03 | unhappy | Evidence di `.verity/runs/` memiliki `md_snapshots` korup/manipulasi atau file JSON cacat | Gate mengembalikan `BLOCK` dengan `evidence_freshness: INVALID`, tidak memakai ulang `PASS` lama. |
| SCN-08 | GATE-INV-03 | edge | Evidence lama tidak memiliki `md_snapshots`, lalu dokumen `.md` diedit | Sistem aman jatuh mundur ke pengecekan raw SHA ketat dan menandai `STALE` / `BLOCK`. |
| SCN-GATE-CONSISTENCY | GATE-CONSISTENCY-INV | edge | Source, dependency test, config atau environment berubah sesudah verification. | Kedua operasi melaporkan freshness yang sama dan gate memblokir evidence yang sudah tidak berlaku. |

## Pertanyaan terbuka dan catatan implementasi

- `open_questions: []`
- Titik penelusuran: [`src/core/verification/evaluate.ts`](../../src/core/verification/evaluate.ts), [`src/core/verification/policy.ts`](../../src/core/verification/policy.ts), [`src/core/verification/evidence-store.ts`](../../src/core/verification/evidence-store.ts).
