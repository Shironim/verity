---
contract_schema: verity.feature.v2
feature_id: contracts.completeness-check
domain: contracts
owner: verity-maintainers
status: approved
revision: 3
approval_review:
  reviewer: user
  reviewed_at: "2026-11-13T19:38:48.000Z"
  reference: "user-review-2026-11-14"
implementation:
  key_files:
    - src/core/contracts/check.ts
    - src/core/contracts/index.ts
    - src/core/contracts/reader.ts
    - src/core/contracts/markdown.ts
    - src/core/contracts/completeness.ts
  test_files:
    - tests/feature-evidence-consistency.test.ts
    - tests/contracts-completeness.test.ts
    - tests/contracts-v2.test.ts
    - tests/contracts-markdown.test.ts
    - tests/review-context.test.ts
    - tests/dogfooding-contracts.test.ts
verifications:
  - id: VER-CTR-01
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
      - "contract obligation assessment::keeps a sourced non-applicability declaration distinct from verified PASS"
      - "contract obligation assessment::reports an unlinked requirement and keeps unexecuted scope obligations NOT_RUN"
      - "feature contract v2::reports unrepresented scope cases, missing oracle, and missing required verifier separately"
      - "feature contract v2::requires a review record before an approved contract is complete"
      - "feature contract v2::keeps file I/O failures distinct from malformed contract input"
      - "explicit Markdown contract compiler::parses streamlined 4-column invariant and 5-column scenario tables with synthesized scope cases and derived oracles"
      - "explicit Markdown contract compiler::rejects bullet-only lists with no table in Requirements, while permitting clarifying notes alongside an explicit table"
      - "review context declared mappings::emits static WEAK_TEST_ORACLE_SUSPECTED warnings from checkFeatureContractWithAudit and verity_contract_check without breaking COMPLETE status"
    required: true
  - id: VER-CTR-REFERENCE
    covers_scenarios: [SCN-CTR-REFERENCE]
    kind: junit
    test_case_ids:
      - "feature evidence consistency across operations::classifies changed inline and reference link destinations as normative"
    required: true
---

# verity contract check (MCP: `verity_check`)

Feature ID: `contracts.completeness-check`  
Domain: `contracts`  
Status: `draft`

## Tujuan dan kebutuhan bisnis

Sebelum mengandalkan verifikasi atau menulis test baru, pengguna dan agent harus mengetahui hubungan bisnis mana yang masih putus atau lemah dalam sebuah dokumen fitur: requirement tanpa invariant/non-applicability, invariant tanpa skenario, skenario tanpa dasar expected result/verifier, pertanyaan terbuka yang memblokir verifikasi, test deklaratif yang tidak memiliki assertion, serta catatan non-tabel atau diff `.md` terhadap baseline terakhir.

## Ruang lingkup dan batasan

- **Mencakup:** Kompilasi kontrak `verity.feature.v2` (baik tabel hibrida standar 3/4/5 kolom maupun tabel eksplisit 6/8 kolom), deteksi gap hubungan eksplisit (`completeness.ts`), audit statis kekuatan test deklaratif (`WEAK_TEST_ORACLE_SUSPECTED`), deteksi catatan/bullet di samping tabel pada seksi normatif (`SECTION_NOTES_OUTSIDE_TABLE`), dan diff dokumen `.md` terhadap `doc_baselines` SQLite (`PROSE_CONTEXT_CHANGED` / `EVIDENCE_STALE`, `document_diffs`), dengan kesetaraan CLI (`verity contract check --json` & text) dan MCP (`verity_check`, yang menggabungkan audit kontrak + evaluasi gate + `action_required`).
- **Non-Goals / Scope Exclusions:**
  - Tidak menjalankan test runner, tidak menyetujui kontrak (`status: approved`), dan tidak memodifikasi file kontrak secara otomatis.
  - Tidak melakukan *auto-linking* modulo palsu atau menginferensi tabel dari daftar bullet-only tanpa tabel.

## Mekanisme dan alur kerja

1. Parse YAML frontmatter (`uniqueKeys: true`, penolakan duplikasi kepemilikan YAML vs Markdown) dan kompilasi tabel Markdown GFM (`Requirements` 3 kol, `Invariants` 4/6 kol, `Scenarios` 5/8 kol). Tabel 4/5 kolom mensintesiskan default `CASE-<INV>` dan menurunkan `oracle` secara deterministik hanya jika requirement tertaut tersedia.
2. Tolak bullet list tanpa tabel eksplisit di seksi normatif, namun izinkan catatan klarifikasi bila tabel sudah ada (sambil mencatatnya sebagai `SECTION_NOTES_OUTSIDE_TABLE`).
3. Jalankan `inspectContractCompleteness` (cek relasi, `non_applicability`, `open_questions` pemblokir, dan `approval_review` jika `status: approved`), lalu perkaya dengan audit non-fatal (`checkFeatureContractWithAudit`): inspeksi AST `test_files` (`ZERO_ASSERTIONS`/`SKIPPED_OR_TODO`) dan pembacaan read-only `.verity/verity.db` untuk memancarkan `document_diffs` dan warnings.

## Kebutuhan dan perilaku yang diharapkan

| ID | Kebutuhan | Sumber |
| --- | --- | --- |
| CTR-01 | Memeriksa satu kontrak fitur `verity.feature.v2` (format 3/4/5 kolom maupun 6/8 kolom) dan melaporkan gap requirement, invariant, scope case, scenario, oracle, dan verifier secara eksplisit tanpa *auto-linking* palsu. | Verity Hybrid Contract Standard |
| CTR-02 | Menolak daftar bullet tanpa tabel eksplisit pada seksi normatif, namun mengizinkan catatan klarifikasi di samping tabel sambil memancarkan peringatan `SECTION_NOTES_OUTSIDE_TABLE`. | Verity Zone & Freshness Spec |
| CTR-03 | Mempertahankan perbedaan status `COMPLETE` struktural, `draft`/`approved` (`approval_review` wajib bila approved), `NOT_APPLICABLE`, serta `verification_status: NOT_RUN`. | Verity Product Specification |
| CTR-04 | Memperlihatkan `open_questions` (`blocks_verification: true`) sebagai penghalang kelengkapan tanpa mendorong agent menghapus pertanyaan demi status `COMPLETE`. | Verity Product Specification |
| CTR-05 | Memancarkan peringatan statis `WEAK_TEST_ORACLE_SUSPECTED` ketika skenario tertaut ke test deklaratif tanpa assertion AST atau berstatus `skipped`/`todo`, serta melaporkan `document_diffs` jika baseline `.verity/verity.db` tersedia. | Verity Anti-Slop Policy |
| CTR-06 | Memisahkan error I/O (file hilang/tidak terbaca) dari error sintaks/validasi kontrak secara jelas. | Verity Product Specification |
| CTR-REFERENCE-REQ | Identitas sumber keputusan pada tabel Markdown mempertahankan tujuan link dan perubahan tujuan bersifat normatif. | CONTEXT_PROJECT.md; accepted consolidation plan 2026-11-13 |

## Invariant yang diketahui

| ID | Kebutuhan Terkait | Invariant | Kondisi Berlaku |
| --- | --- | --- | --- |
| CTR-INV-01 | CTR-01, CTR-03 | `COMPLETE` hanya menyatakan kecukupan relasi eksplisit yang dideklarasikan; relasi yang hilang atau oracle tanpa sumber requirement tidak pernah dipalsukan. | Setiap pemeriksaan kontrak v2. |
| CTR-INV-02 | CTR-02, CTR-05 | Pemeriksaan tetap statis dan read-only: tidak menjalankan test, tidak menulis/menyetujui kontrak, dan warnings/diff tidak merusak status struktural `COMPLETE`. | Saat `checkFeatureContractWithAudit` / `verity_check` berjalan. |
| CTR-INV-03 | CTR-01, CTR-04 | `open_questions` dengan `blocks_verification: true`, `status: approved` tanpa `approval_review`, atau `non_applicability` tanpa sumber menghalangi kelengkapan. | Evaluasi `inspectContractCompleteness`. |
| CTR-INV-04 | CTR-02, CTR-06 | Bullet-only tanpa tabel di seksi normatif, duplikasi seksi/kolom bersaing, YAML rusak, atau file tidak terbaca menghasilkan error eksplisit, bukan `COMPLETE`. | Parsing frontmatter & Markdown GFM. |
| CTR-REFERENCE-INV | CTR-REFERENCE-REQ | Identitas sumber keputusan pada tabel Markdown mempertahankan tujuan link dan perubahan tujuan bersifat normatif. | Dalam scope input dan evidence yang dideklarasikan. |

## Skenario penerimaan

| ID | Invariant | Tipe | Kondisi & Aksi | Hasil yang diharapkan |
| --- | --- | --- | --- | --- |
| SCN-01 | CTR-INV-01 | happy | Kontrak format 4/5 kolom lengkap masih berstatus `draft` | `completeness.status` bernilai `COMPLETE` dan `verification_status: NOT_RUN` dengan `scope_cases` & `oracle` tertaut sah. |
| SCN-02 | CTR-INV-01 | unhappy | Requirement tanpa invariant, invariant tanpa skenario, atau skenario tanpa oracle/required verifier | Gap `REQUIREMENT_WITHOUT_INVARIANT`, `SCENARIO_MISSING`, `SCENARIO_ORACLE_MISSING`, dan `SCENARIO_VERIFIER_MISSING` dilaporkan terpisah. |
| SCN-03 | CTR-INV-01 | happy | Requirement memiliki catatan `non_applicability` bersumber eksplisit | Dicatat sebagai `NOT_APPLICABLE` terpisah dari `PASS` tanpa meloloskan klaim verifikasi palsu. |
| SCN-04 | CTR-INV-04 | unhappy | Seksi `Requirements` hanya berisi bullet list tanpa tabel | Parsing gagal dengan pesan eksplisit bahwa tabel eksplisit wajib digunakan (`bullet inference is not supported`). |
| SCN-05 | CTR-INV-02 | edge | Kontrak valid memiliki bullet catatan klarifikasi di bawah tabel `Requirements` | Parsing tetap `COMPLETE` dan `warnings` memancarkan `SECTION_NOTES_OUTSIDE_TABLE` untuk ditinjau. |
| SCN-06 | CTR-INV-02 | unhappy | Skenario tertaut ke test dengan 0 assertion AST atau `test.skip` | `warnings` memancarkan `WEAK_TEST_ORACLE_SUSPECTED` dengan parity identik di core, MCP, dan CLI tanpa mematahkan `COMPLETE`. |
| SCN-07 | CTR-INV-04 | edge | File tidak ditemukan vs dokumen YAML/kolom rusak | Error I/O dibedakan dari error validasi kontrak (`ContractReadError`). |
| SCN-08 | CTR-INV-03 | unhappy | Kontrak berstatus `approved` tanpa `approval_review`, atau memiliki `open_questions` dengan `blocks_verification: true` | `completeness.status` bernilai `INCOMPLETE` dengan kode gap eksplisit sehingga persetujuan/pertanyaan terbuka tidak dapat dilewati diam-diam. |
| SCN-CTR-REFERENCE | CTR-REFERENCE-INV | edge | Tujuan link referensi berubah dengan label yang tetap sama. | Tujuan link tetap tersimpan pada kontrak dan diff memerlukan verification ulang. |

## Pertanyaan terbuka dan catatan implementasi

- `open_questions: []`
- Titik penelusuran: [`src/core/contracts/index.ts`](../../src/core/contracts/index.ts), [`src/core/contracts/markdown.ts`](../../src/core/contracts/markdown.ts), [`src/core/contracts/completeness.ts`](../../src/core/contracts/completeness.ts), [`src/cli/commands/contract.ts`](../../src/cli/commands/contract.ts).
