---
contract_schema: verity.feature.v2
feature_id: discovery.workspace-inventory
domain: discovery
owner: verity-maintainers
status: approved
revision: 4
approval_review:
  reviewer: user
  reviewed_at: "2026-11-13T19:38:48.000Z"
  reference: "user-review-2026-11-14"
implementation:
  key_files:
    - src/core/verification/freshness.ts
    - src/core/discovery/polyglot-tests.ts
    - src/core/discovery/workspace.ts
    - src/core/discovery/project.ts
    - src/core/discovery/tests.ts
    - src/core/discovery/javascript-tests.ts
    - src/core/discovery/review.ts
  test_files:
    - tests/feature-evidence-consistency.test.ts
    - tests/project-discovery.test.ts
    - tests/test-discovery.test.ts
    - tests/javascript-test-declarations.test.ts
    - tests/cli-mcp-parity.test.ts
    - tests/review-context.test.ts
    - tests/transitive-staleness.test.ts
verifications:
  - id: VER-DISC-01
    covers_scenarios:
      - SCN-01
      - SCN-02
      - SCN-03
      - SCN-04
      - SCN-05
      - SCN-06
    kind: junit
    test_case_ids:
      - "project discovery::keeps monorepo package runners separate and reports evidence without running scripts"
      - "project discovery::returns project facts and questions when documentation and package manifests are absent"
      - "project discovery::filters ignore_patterns and classifies deprecated documents as historical without polluting signals"
      - "test discovery inventory::preserves lifecycle source, suite scope and helper evidence for assertion review"
      - "test discovery inventory::records static Bun declarations, context signals, hooks and explicit evidence states"
      - "test discovery inventory::extracts Vitest, Jest, and Playwright JS/TS test suites, cases, and mock signals"
      - "test discovery inventory::extracts AST test cases, suites, and assertion signals across Python, Go, Rust, PHP, Java, and C#"
      - "AST JavaScript test declarations::resolves imported aliases and namespace DSL including aliased lifecycle hooks"
      - "CLI and MCP discovery parity::hands business rules and structural gaps to the agent without claiming test coverage"
    required: true
  - id: VER-DISC-02
    covers_scenarios: [SCN-07, SCN-08, SCN-09, SCN-10]
    kind: junit
    test_case_ids:
      - "review context declared mappings::distinguishes declared JUnit mappings, non-JUnit verifiers and missing verifiers by scenario kind"
      - "review context declared mappings::keeps source-to-JUnit mapping unverified despite matching names and parameterized declarations"
      - "review context declared mappings::reports empty JUnit declarations and unspecified scenario kinds without implying a runnable mapping"
      - "review context declared mappings::counts true AST assertions and mocks accurately without false positives from comments or strings"
      - "review context declared mappings::surfaces classified document_diffs and PROSE_CONTEXT_CHANGED across discover, contract check (CLI & MCP) without false STALE"
      - "transitive dependency staleness & sqlite tracking::detects changes in non-key files imported transitively (hop 1 and hop 2)"
    required: true
  - id: VER-DISC-CONSISTENCY
    covers_scenarios: [SCN-DISC-CONSISTENCY]
    kind: junit
    test_case_ids:
      - "feature evidence consistency across operations::uses the same config and environment freshness without requiring SQLite"
    required: true
---

# verity_discover

Feature ID: `discovery.workspace-inventory`  
Domain: `discovery`  
Status: `draft`

## Tujuan dan kebutuhan bisnis

Agent yang memasuki workspace baru atau melanjutkan sesi kerja perlu memahami konteks proyek (stack, package, manifest, runner, konfigurasi keamanan/environment), inventaris test lintas bahasa beserta sinyal kualitasnya, status kesegaran fitur di `.verity/verity.db`, dan perubahan dokumen `.md` — semuanya secara **read-only** tanpa mengeksekusi script proyek dan tanpa menebak cakupan semantik dari nama file.

## Ruang lingkup dan batasan

- **Mencakup:**
  - Inventaris proyek berbatas (`max_files` default 10.000, baca manifest `<= 1 MB`, baca dokumen `<= 64 KB`), pengenalan batas package monorepo (`package.json`, `pyproject.toml`, `requirements.txt`, `go.mod`, `Cargo.toml`, `composer.json`, Maven/Gradle, `.csproj`, `Gemfile`, `Package.swift`), filter `ignore_patterns`, dan deteksi dokumen historis/deprecated.
  - Batas environment & keamanan: hanya membaca template env (`.env.example`, `.env.sample`, `.env.template`, `.env.defaults`), **tidak** membaca `.env` / `.env.local` live, serta menyamarkan/menghilangkan nilai variabel.
  - Inventaris test statis multi-framework: JS/TS (`Bun`, `Vitest`, `Jest`, `Playwright`) dan Tree-sitter AST untuk `pytest` (Python), `Go test`, `Cargo test` (Rust), `PHPUnit`, `JUnit` (Java), dan `xUnit` (C#), termasuk ekstraksi **test lifecycle hooks (`hook_contexts` & `setup_hooks`: `beforeEach`, `afterEach`, `beforeAll`, `afterAll`, `setUp`, `tearDown`, `TestMain`)** dan helper relatif satu package.
  - Perakitan `review_context` (`scope: known_declared_invariants`, `NOT_EXHAUSTIVE`, `NOT_ASSESSED`, `NOT_RUN`): `scenario_summary` (dengan `edge_guidance` kontekstual), `scenario_mappings`, `test_candidates` dengan AST `assertion_count`/`mock_count`/`quality_warnings` (`ZERO_ASSERTIONS`, `MOCK_HEAVY_TEST`, `SKIPPED_OR_TODO`), serta pembacaan read-only `.verity/verity.db` untuk `freshness_status`, `changed_transitive_files`, `advisory_signals`, dan `document_diffs`. Di MCP `verity_discover`, `review_context.features` mendukung filter opsional `featureId` dan `contractPath`.
- **Non-Goals / Scope Exclusions:**
  - Tidak menjalankan test runner atau script proyek.
  - Tidak mengikuti symlink (symlink dikecualikan dan dilaporkan eksplisit).
  - Tidak mengklaim bahwa kecocokan nama test dengan ID JUnit membuktikan cakupan semantik (`candidate_verification_mapping: UNVERIFIED`).

## Mekanisme dan alur kerja

1. Resolusi root workspace sekali, kecualikan direktori generated/VCS (`node_modules`, `vendor`, `dist`, `target`, `.git`), lalu inventarisasi konteks proyek, kandidat source (terbatas 100 file TS/JS), dan kebutuhan env/SAST.
2. Untuk tiap package root, pindai file test konvensional, ekstrak deklarasi suite/case/hook/helper serta sinyal AST assertion & mock asli (mengabaikan komentar, string, dan regex).
3. Muat katalog kontrak & domain aktif, lalu sambungkan `review_context` dengan membuka `.verity/verity.db` secara **read-only** untuk mengecek `freshness_status`, dependensi transitif berubah (`TRANSITIVE_DEPENDENCY_CHANGED`), catatan di luar tabel (`SECTION_NOTES_OUTSIDE_TABLE`), dan diff `.md` (`NORMATIVE_CHANGED` vs `CONTEXT_PROSE_CHANGED`).

## Kebutuhan dan perilaku yang diharapkan

| ID | Kebutuhan | Sumber |
| --- | --- | --- |
| DISC-01 | Memetakan stack, batas package monorepo, runner, dokumen relevan, kebutuhan env (hanya file contoh env, tanpa membaca `.env` live), dan konfigurasi SAST secara read-only tanpa menjalankan script. | Verity Product Specification |
| DISC-02 | Menginventarisasi domain, kontrak fitur aktif, dan diagnostik katalog; area terpotong batas ukuran/file atau bahasa belum didukung tetap dilaporkan sebagai hasil parsial, bukan dianggap kosong. | Verity Product Specification |
| DISC-03 | Mengelompokkan inventaris test lintas bahasa/framework beserta `hook_contexts` (`beforeEach`/`afterEach`/`setUp`/dll.), helper relatif, dan status eksplisit `UNREVIEWED`/`NOT_RUN`/`UNVERIFIED`. | Verity Product Specification |
| DISC-04 | Mengekspos sinyal kualitas AST pada `test_candidates` (`assertion_count`, `mock_count`, `quality_warnings`) dan menandai skenario yang tertaut ke test kosong/skipped dengan `WEAK_TEST_ORACLE_SUSPECTED`. | Verity Anti-Slop Policy |
| DISC-05 | Memisahkan dokumen historis/deprecated dan `ignore_patterns` agar tidak mencemari sinyal stack aktif atau inventaris fitur. | Verity Product Specification |
| DISC-06 | Membaca `.verity/verity.db` secara read-only (jika ada) untuk melaporkan `freshness_status`, rantai `changed_transitive_files`, serta membedakan diff `.md` normatif (`STALE`) dari edit narasi non-blocking (`PROSE_CONTEXT_CHANGED` + `document_diffs`). | Verity Zone & Freshness Spec |
| DISC-07 | Menghasilkan `scenario_summary` dan `scenario_mappings` dengan `edge_guidance` kontekstual sehingga tidak mendorong pembuatan skenario `edge` kosmetik saat tidak relevan. | Verity Anti-Slop Policy |
| DISC-CONSISTENCY-REQ | Freshness discovery berasal dari evidence JSON dan input hidup yang sama dengan gate, tanpa mewajibkan indeks SQLite. | CONTEXT_PROJECT.md; accepted consolidation plan 2026-11-13 |

## Invariant yang diketahui

| ID | Kebutuhan Terkait | Invariant | Kondisi Berlaku |
| --- | --- | --- | --- |
| DISC-INV-01 | DISC-01, DISC-03 | Discovery selalu read-only: tidak menjalankan test/script, tidak membaca `.env` live, dan tidak mengikuti symlink. | Setiap pemanggilan `verity discover` / `verity_discover`. |
| DISC-INV-02 | DISC-02, DISC-03, DISC-07 | Fakta source/test, `candidate_verification_mapping: UNVERIFIED`, dan `scenario_summary`/`edge_guidance` tidak pernah disamakan sebagai bukti cakupan semantik atau mendorong skenario `edge` kosmetik. | Dalam scope `review_context` yang dihasilkan. |
| DISC-INV-03 | DISC-04 | Komentar, literal string, atau regex tidak dihitung sebagai assertion AST; suite-aware matching membedakan kasus bernama sama di suite berbeda. | Saat menganalisis file test TS/JS dan AST didukung. |
| DISC-INV-04 | DISC-02, DISC-05 | Batas file/ekstraktor yang belum didukung menghasilkan status `partial` atau catatan keterbatasan eksplisit, bukan klaim tidak ada fitur/test. | Saat batas ukuran/jumlah atau bahasa unsupported tercapai. |
| DISC-INV-05 | DISC-06 | Edit narasi non-normatif pada `.md` tetap mempertahankan `freshness_status: CURRENT` di `review_context` sambil menyertakan `advisory_signals` & `document_diffs`, sedangkan mutasi zona normatif atau dependensi transitif menandai `STALE`. | Saat `.verity/verity.db` menyimpan baseline terverifikasi. |
| DISC-CONSISTENCY-INV | DISC-CONSISTENCY-REQ | Freshness discovery berasal dari evidence JSON dan input hidup yang sama dengan gate, tanpa mewajibkan indeks SQLite. | Dalam scope input dan evidence yang dideklarasikan. |

## Skenario penerimaan

| ID | Invariant | Tipe | Kondisi & Aksi | Hasil yang diharapkan |
| --- | --- | --- | --- | --- |
| SCN-01 | DISC-INV-01, DISC-INV-02 | happy | Proyek tanpa dokumen fitur lengkap atau monorepo multi-package | Setiap package/runner dipetakan terpisah tanpa eksekusi script; test dan fakta proyek dilaporkan dengan batasnya. |
| SCN-02 | DISC-INV-01, DISC-INV-03 | happy | File test JS/TS (`Bun`, `Vitest`, `Jest`, `Playwright`) dan lintas bahasa (`Python`, `Go`, `Rust`, `PHP`, `Java`, `C#`) termasuk lifecycle hooks (`beforeEach`, `setUp`) | Deklarasi test, `hook_contexts`, helper, serta sinyal assertion/mock asli terekstrak akurat tanpa terpicu komentar/string. |
| SCN-03 | DISC-INV-02 | happy | Workspace memiliki kontrak fitur, domain, dan file test deklaratif | `review_context` menghubungkan kandidat secara `UNVERIFIED`/`NOT_RUN` dan memaparkan gap struktural. |
| SCN-04 | DISC-INV-04 | unhappy | Dokumen deprecated atau file masuk `ignore_patterns` | Dokumen historis terfilter tanpa mencemari sinyal stack aktif. |
| SCN-05 | DISC-INV-03 | edge | Test memiliki komentar `expect(...)`, nol assertion, atau mock berlebihan | `assertion_count` tetap `0`, `quality_warnings` menandai `ZERO_ASSERTIONS` / `MOCK_HEAVY_TEST`, dan skenario tertaut mendapat `WEAK_TEST_ORACLE_SUSPECTED`. |
| SCN-06 | DISC-INV-04 | edge | Bahasa/framework belum didukung penuh atau melebihi batas file/ukuran | Output tetap berjalan dengan status `partial` dan alasan batas yang eksplisit. |
| SCN-07 | DISC-INV-02 | happy | Skenario memiliki verifier JUnit atau manual | `scenario_mappings` melaporkan verifier ID, `required_verifier_ids`, dan status `DECLARED_JUNIT`. |
| SCN-08 | DISC-INV-02 | edge | Nama test deklaratif sama dengan JUnit ID atau menggunakan parameterisasi (`test.each`) | `candidate_verification_mapping` tetap `UNVERIFIED`. |
| SCN-09 | DISC-INV-02 | unhappy | Skenario tidak memiliki verifier atau verifier JUnit tanpa `test_case_ids` | Status `NO_VERIFIER` dan `NO_JUNIT_TEST_IDS` dibedakan jelas. |
| SCN-10 | DISC-INV-05 | edge | Setelah `verity verify`, hanya prose `.md` diubah vs file dependensi transitif (hop 1/2) diubah | Edit prose menjaga `freshness_status: CURRENT` dengan `PROSE_CONTEXT_CHANGED` & `document_diffs`; perubahan dependensi transitif menandai `STALE` + `TRANSITIVE_DEPENDENCY_CHANGED`. |
| SCN-DISC-CONSISTENCY | DISC-CONSISTENCY-INV | edge | Config berubah setelah evidence berhasil direkam. | Discovery melaporkan STALE sesuai gate; database tidak dimutasi. |

## Pertanyaan terbuka dan catatan implementasi

- `open_questions: []` — Klasifikasi terperinci antara kandidat test yang benar-benar terpetakan ke runtime JUnit tetap ditandai `UNVERIFIED` sampai eksekusi runtime.
- Titik penelusuran: [`src/core/discovery/workspace.ts`](../../src/core/discovery/workspace.ts), [`src/core/discovery/project.ts`](../../src/core/discovery/project.ts), [`src/core/discovery/tests.ts`](../../src/core/discovery/tests.ts), [`src/core/discovery/review.ts`](../../src/core/discovery/review.ts).
