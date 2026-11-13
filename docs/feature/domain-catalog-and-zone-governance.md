---
contract_schema: verity.feature.v2
feature_id: contracts.domain-catalog-and-zone-governance
domain: contracts
owner: verity-maintainers
status: approved
revision: 2
approval_review:
  reviewer: user
  reviewed_at: "2026-11-13T19:38:48.000Z"
  reference: "user-review-2026-11-14"
implementation:
  key_files:
    - src/core/storage/projection.ts
    - src/core/parser/module-resolution.ts
    - src/core/contracts/catalog.ts
    - src/core/contracts/domain.ts
    - src/core/contracts/diff.ts
    - src/core/storage/db.ts
    - src/core/storage/dependency-graph.ts
  test_files:
    - tests/dependency-resolution.test.ts
    - tests/storage-projection.test.ts
    - tests/contracts-catalog.test.ts
    - tests/contracts-markdown.test.ts
    - tests/transitive-staleness.test.ts
    - tests/verification-diagnostics.test.ts
verifications:
  - id: VER-GOV-01
    covers_scenarios:
      - SCN-01
      - SCN-02
      - SCN-03
      - SCN-04
      - SCN-05
    kind: junit
    test_case_ids:
      - "active contract catalog::uses configured roots, excludes templates, and reports duplicate active feature IDs"
      - "active contract catalog::does not follow contract symlinks"
      - "active contract catalog::reports dangling domain, shared-rule, and file references as invalid without parser claims"
      - "explicit Markdown contract compiler::separates normative_sha256 from context_sha256 and classifies FORMAT_ONLY_CHANGED, CONTEXT_PROSE_CHANGED, and NORMATIVE_CHANGED"
      - "transitive dependency staleness & sqlite tracking::detects changes in non-key files imported transitively (hop 1 and hop 2)"
    required: true
  - id: VER-GOV-ATOMIC
    covers_scenarios: [SCN-GOV-ATOMIC]
    kind: junit
    test_case_ids:
      - "atomic execution projections::rolls back feature, file and document writes when the run insert fails"
    required: true
---

# verity_domain_catalog_and_zone_governance

Feature ID: `contracts.domain-catalog-and-zone-governance`  
Domain: `contracts`  
Status: `draft`

## Tujuan dan kebutuhan bisnis

Ekosistem Verity membutuhkan mekanisme bersama lintas perintah untuk: (1) menemukan dan memvalidasi kepemilikan tunggal kontrak fitur dan domain (`domain-id#rule-id`), (2) memisahkan zona normatif dari narasi kontekstual pada file `.md` agar edit narasi oleh manusia tidak memicu loop verifikasi sia-sia, dan (3) melacak baseline dokumen serta dependensi transitif di `.verity/verity.db` secara lokal.

## Ruang lingkup dan batasan

- **Mencakup:**
  - Penemuan katalog kontrak & domain (`contracts.roots` default `.verity/contracts`, `domains.roots` default `.verity/domains` via `.verity/config.json`), pengecualian template/examples/symlink, isolasi domain cacat agar tidak memblokir fitur lain yang sah, dan deteksi duplikasi `feature_id`/`domain_id` serta dangling `shared_rules`/`key_files`/`test_files`.
  - Pemisahan zona `.md` berbasis AST Markdown (`diff.ts`): `normative_sha256` (YAML frontmatter + tabel Requirements/Invariants/Scenarios pada kontrak; YAML frontmatter pada domain) vs `context_sha256` (narasi Markdown, komentar, catatan di luar tabel), serta triase diff terklasifikasi (`NORMATIVE_CHANGED`, `CONTEXT_PROSE_CHANGED`, `FORMAT_ONLY_CHANGED`) dan aturan *One-Way Authority Anti-Loop*.
  - Indeks lokal SQLite `.verity/verity.db` (`db.ts`, `dependency-graph.ts`): tabel `features`, `feature_files`, `verification_runs`, dan `doc_baselines` serta resolusi graf import TS/JS transitif (termasuk re-export, `tsconfig.json` `paths`/`baseUrl`, dan `package.json#imports`) hingga 3 hop dari `key_files`.
- **Non-Goals / Scope Exclusions:**
  - Tidak pernah menulis ulang dokumen `.md` kontrak/domain secara otomatis dari perubahan kode (*One-Way Authority*).
  - Tidak mengeksekusi script proyek atau mengikuti symlink ke luar root workspace.

## Mekanisme dan alur kerja

1. **Resolusi Katalog:** Baca `contracts.roots` dan `domains.roots` dari `.verity/config.json` (tolak path keluar workspace atau symlink), validasi setiap domain `verity.domain.v1`, lalu petakan keunikan pemilik `feature_id` dan referensi `domain-id#rule-id`.
2. **Analisis Zona & Baseline `.md`:** Pada setiap dokumen kontrak atau domain, hitung `normative_sha256` dan `context_sha256`; saat baseline `doc_baselines` tersedia (dengan verifikasi integritas SHA-256 atas `baseline_text`), klasifikasikan delta menjadi `NORMATIVE_CHANGED`, `CONTEXT_PROSE_CHANGED`, atau `FORMAT_ONLY_CHANGED` per seksi.
3. **Pelacakan Transitif SQLite:** Dari `implementation.key_files`, telusuri import workspace TS/JS hingga `maxHops = 3` dan simpan ke `feature_files` di `.verity/verity.db` sehingga mutasi helper non-kunci terdeteksi otomatis sebagai `TRANSITIVE_DEPENDENCY_CHANGED`.

## Kebutuhan dan perilaku yang diharapkan

| ID | Kebutuhan | Sumber |
| --- | --- | --- |
| GOV-01 | Menemukan kontrak dan domain dari root terkonfigurasi, mengecualikan template/examples/symlink, dan melaporkan duplikasi `feature_id` atau `domain_id` serta referensi `domain-id#rule-id`/file yang menggantung. | Verity Catalog Specification |
| GOV-02 | Mengisolasi error sintaks pada domain lain yang tidak terkait agar tetap muncul di `catalog_diagnostics` tanpa memblokir fitur yang valid. | Verity Catalog Specification |
| GOV-03 | Memisahkan hash zona normatif (`normative_sha256`) dari narasi kontekstual (`context_sha256`) sehingga edit whitespace/narasi tidak dianggap mutasi aturan bisnis. | Verity Zone & Freshness Spec |
| GOV-04 | Melacak graf dependensi transitif TS/JS (relatif, `tsconfig.json` paths, `package.json#imports`, re-exports) hingga 3 hop di `.verity/verity.db` tanpa mencampur state DB ke Git. | Verity Transitive Graph Spec |
| GOV-ATOMIC-REQ | Proyeksi feature, file, baseline dan run disinkronkan dalam satu transaksi tanpa ditimpa writer eksekusi yang lebih lama. | CONTEXT_PROJECT.md; accepted consolidation plan 2026-11-13 |

## Invariant yang diketahui

| ID | Kebutuhan Terkait | Invariant | Kondisi Berlaku |
| --- | --- | --- | --- |
| GOV-INV-01 | GOV-01 | Root di luar workspace, symlink kontrak/domain, atau duplikasi pemilik `feature_id` ditolak/dinonaktifkan secara eksplisit. | Saat katalog membaca roots dari konfigurasi atau default. |
| GOV-INV-02 | GOV-02 | Domain tidak valid di katalog tidak memblokir fitur di domain lain yang valid dan lengkap. | Evaluasi katalog lintas domain. |
| GOV-INV-03 | GOV-03 | Perubahan whitespace/formatting murni menghasilkan `FORMAT_ONLY_CHANGED`; perubahan prosa saja menghasilkan `CONTEXT_PROSE_CHANGED` (`requires_reverification: false`); perubahan YAML/tabel menghasilkan `NORMATIVE_CHANGED` (`requires_reverification: true`). | Komparasi zona dokumen kontrak dan domain. |
| GOV-INV-04 | GOV-04 | Mutasi pada helper transitif hop 1..3 yang di-import `key_files` memicu `TRANSITIVE_DEPENDENCY_CHANGED` dan menandai evidence `STALE`. | Saat fitur TS/JS telah diverifikasi ke `verity.db`. |
| GOV-ATOMIC-INV | GOV-ATOMIC-REQ | Proyeksi feature, file, baseline dan run disinkronkan dalam satu transaksi tanpa ditimpa writer eksekusi yang lebih lama. | Dalam scope input dan evidence yang dideklarasikan. |

## Skenario penerimaan

| ID | Invariant | Tipe | Kondisi & Aksi | Hasil yang diharapkan |
| --- | --- | --- | --- | --- |
| SCN-01 | GOV-INV-01 | unhappy | Dua file aktif memakai `feature_id` yang sama atau kontrak menunjuk symlink | Duplikasi dan symlink dilaporkan di diagnostik katalog serta dikecualikan dari status aktif. |
| SCN-02 | GOV-INV-01, GOV-INV-02 | unhappy | Kontrak merujuk `domain-id#rule-id` atau `key_files` yang tidak ada | Katalog menandai referensi menggantung secara eksplisit tanpa mengklaim analisis parser atas file. |
| SCN-03 | GOV-INV-03 | happy | Spasi tabel diubah vs bagian `## Catatan Tambahan` ditambah vs cell tabel requirement diubah | Masing-masing diklasifikasikan akurat sebagai `FORMAT_ONLY_CHANGED`, `CONTEXT_PROSE_CHANGED`, dan `NORMATIVE_CHANGED`. |
| SCN-04 | GOV-INV-04 | happy | File helper hop 1 dan hop 2 yang di-import `key_files` dimodifikasi setelah verifikasi | Sistem mendeteksi perubahan transitif beserta `imported_by` dan `hop`-nya sebagai `STALE`. |
| SCN-05 | GOV-INV-01 | edge | `contracts.roots` menunjuk direktori di luar batas workspace | Konfigurasi root luar workspace ditolak sebelum memindai file. |
| SCN-GOV-ATOMIC | GOV-ATOMIC-INV | edge | Penulisan run gagal setelah pembaruan tabel lain. | Seluruh transaksi rollback sehingga proyeksi eksekusi sebelumnya tetap utuh. |

## Pertanyaan terbuka dan catatan implementasi

- `open_questions: []`
- Untuk bahasa non-JS/TS, `key_files`, `test_files`, dan domain `.md` tetap dilacak hash-nya secara ketat; ekspansi graf transitif multi-bahasa di luar TS/JS belum diaktifkan.
- Titik penelusuran: [`src/core/contracts/catalog.ts`](../../src/core/contracts/catalog.ts), [`src/core/contracts/domain.ts`](../../src/core/contracts/domain.ts), [`src/core/contracts/diff.ts`](../../src/core/contracts/diff.ts), [`src/core/storage/db.ts`](../../src/core/storage/db.ts), [`src/core/storage/dependency-graph.ts`](../../src/core/storage/dependency-graph.ts).
