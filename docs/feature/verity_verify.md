---
contract_schema: verity.feature.v2
feature_id: verification.execution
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
    - src/core/storage/projection.ts
    - src/core/verification/run.ts
    - src/core/verification/checks.ts
    - src/core/verification/junit.ts
    - src/core/verification/config.ts
    - src/core/verification/evidence-store.ts
    - src/core/verification/inputs.ts
  test_files:
    - tests/storage-projection.test.ts
    - tests/feature-evidence-consistency.test.ts
    - tests/verification-run.test.ts
    - tests/command-checks.test.ts
    - tests/verification-diagnostics.test.ts
    - tests/verification-flow.test.ts
    - tests/evidence-store.test.ts
verifications:
  - id: VER-EXEC-01
    covers_scenarios:
      - SCN-01
      - SCN-02
      - SCN-03
      - SCN-04
      - SCN-05
      - SCN-06
    kind: junit
    test_case_ids:
      - "disposable verification project flow::moves from discovered and NOT_RUN evidence through execution to scoped ALLOW, then blocks a proven regression"
      - "disposable verification project flow::keeps a skipped required test UNKNOWN and visible after a green runner process"
      - "command checks and business verification::blocks a syntax error in a file not imported by green business tests, and restores PASS after repair"
      - "command checks and business verification::keeps required startup failures and timeouts UNKNOWN without erasing passed business results"
      - "versioned evidence store and execution identity::publishes complete JSON atomically and never exposes pending files as committed records"
      - "versioned evidence store and execution identity::fingerprints effective command overrides without persisting environment values"
    required: true
  - id: VER-EXEC-INPUTS
    covers_scenarios: [SCN-EXEC-INPUTS]
    kind: junit
    test_case_ids:
      - "feature evidence consistency across operations::invalidates imported test helpers, including execution-changing edits"
    required: true
---

# verity_verify

Feature ID: `verification.execution`  
Domain: `verification`  
Status: `draft`

## Tujuan dan kebutuhan bisnis

Pengguna memerlukan bukti aktual bahwa command checks dan pengujian bisnis benar-benar dijalankan pada kondisi proyek terkini. Agent tidak boleh menyimpulkan pekerjaan selesai hanya dari membaca kode test, kemiripan nama test, atau laporan eksekusi lama yang hijau.

## Ruang lingkup dan batasan

- **Mencakup:** Validasi `.verity/config.json` (`runner` wajib dengan tepat satu token `{junit_report}`, batas report 5 MB, timeout 1 ms..1 jam, opsional hingga 16 `checks[]` sekuensial), eksekusi langsung argument-array tanpa shell parsing implisit, rekonsiliasi exact JUnit XML (`classname::name` atau `name`), redaksi diagnostik sensitif (`<= 16 KB` stdout/stderr, nilai env tidak pernah disimpan), publikasi atomik evidence ke `.verity/runs/`, dan sinkronisasi `.verity/verity.db` (indeks run, graf transitif, `md_snapshots`, dan `doc_baselines` `<= 256 KB`).
- **Non-Goals / Scope Exclusions:** Tidak memilih/menebak command runner proyek secara otomatis, tidak mem-approve kontrak (`draft` tetap `draft`), dan tidak mem-pass-kan test yang skipped, missing, atau ambigu.

## Mekanisme dan alur kerja

1. Validasi kontrak lengkap (`completeness === COMPLETE`) dan baca `.verity/config.json`; ekspansi direktori `inputs` checks (maksimal 2.000 entri / 500 file; mengecualikan `.git`, `node_modules`, `vendor`, `dist`, `build`, `coverage`, `.verity/runs`) serta resolve graf dependensi transitif TS/JS dari `key_files`.
2. Hitung hash SHA-256 **sebelum** eksekusi atas kontrak, `.verity/config.json`, `key_files`, dependensi transitif, `test_files`, domain terkait, input checks, dan manifest/lockfile (`<= 500` file, `5 MB`/file, `50 MB` total).
3. Jalankan `checks[]` sekuensial terlebih dahulu, kemudian jalankan `runner.command` dengan path `{junit_report}` unik di `.verity/runs/`.
4. Hitung ulang hash SHA-256 **sesudah** eksekusi (bila ada input berubah selama run → `INPUT_CHANGED_DURING_RUN` → status `UNKNOWN`).
5. Publikasikan evidence JSON secara atomik (`write` file `.pending` → `fsync` → exclusive `link` → hapus `.pending`), lalu perbarui `.verity/verity.db` (`features`, `feature_files`, `verification_runs`, dan `doc_baselines` bila `freshnessStatus === 'CURRENT'`).

## Kebutuhan dan perilaku yang diharapkan

| ID | Kebutuhan | Sumber |
| --- | --- | --- |
| VER-01 | Menjalankan `checks[]` (maksimal 16) dan runner bisnis terkonfigurasi sebagai argument array tanpa shell parsing implisit terhadap kontrak yang lengkap. | Verity Runner Specification |
| VER-02 | Mencocokkan required JUnit IDs secara eksak (`classname::name` atau `name`) dan menandai duplikasi ID di report sebagai `AMBIGUOUS`. | Verity Runner Specification |
| VER-03 | Memisahkan `business_status`, hasil per `checks[]`, dan `status` aggregate sehingga test bisnis lulus tidak menutupi kegagalan technical check wajib. | Verity Product Specification |
| VER-04 | Membedakan assertion gagal (`FAIL`) dari test skipped, hilang, ambigu, report rusak, timeout/cancellation (`SIGTERM` → `SIGKILL` 5 detik), atau kegagalan startup (`UNKNOWN`). | Verity Product Specification |
| VER-05 | Mempublikasikan evidence JSON secara atomik dengan redaksi nilai environment/secret dan menyimpan `md_snapshots` + `doc_baselines` saat input stabil (`CURRENT`). | Verity Security & Storage Spec |
| VER-06 | Mempertahankan hasil per testcase yang sudah lulus meski testcase lain gagal atau tidak diketahui, serta membuat artefak evidence terpisah per eksekusi. | Verity Product Specification |
| EXEC-INPUTS-REQ | Evidence mengikat dependency test dan input runner eksplisit; sinkronisasi indeks satu eksekusi bersifat atomik. | CONTEXT_PROJECT.md; accepted consolidation plan 2026-11-13 |

## Invariant yang diketahui

| ID | Kebutuhan Terkait | Invariant | Kondisi Berlaku |
| --- | --- | --- | --- |
| VER-INV-01 | VER-01, VER-05 | Laporan eksekusi lama tidak pernah dipakai ulang; file `.pending` yang belum selesai tidak pernah terbaca sebagai evidence sah. | Setiap eksekusi `verity verify` / `verity_verify`. |
| VER-INV-02 | VER-02, VER-04, VER-06 | Test skipped, missing, ambigu, atau report JUnit cacat tidak pernah menjadi `PASS`, tanpa menghapus hasil testcase lain yang lulus. | Saat merekonsiliasi XML JUnit dan status exit runner. |
| VER-INV-03 | VER-03, VER-06 | Kegagalan check teknis wajib tetap menghasilkan aggregate `FAIL` meskipun seluruh test bisnis berstatus `PASS`. | Saat `checks[]` terkonfigurasi dengan `required: true`. |
| VER-INV-04 | VER-05 | Input yang berubah selama eksekusi (`INPUT_CHANGED_DURING_RUN`), snapshot tidak lengkap, atau kegagalan tulis evidence tidak diklaim sebagai bukti `CURRENT`/`PASS`. | Perbandingan digest sebelum dan sesudah proses anak. |
| VER-INV-05 | VER-01 | Kontrak `INCOMPLETE` atau `open_questions` pemblokir menghentikan verifikasi sebelum menjalankan runner (`CONTRACT_INCOMPLETE`). | Pra-syarat sebelum spawn proses eksternal. |
| EXEC-INPUTS-INV | EXEC-INPUTS-REQ | Evidence mengikat dependency test dan input runner eksplisit; sinkronisasi indeks satu eksekusi bersifat atomik. | Dalam scope input dan evidence yang dideklarasikan. |

## Skenario penerimaan

| ID | Invariant | Tipe | Kondisi & Aksi | Hasil yang diharapkan |
| --- | --- | --- | --- | --- |
| SCN-01 | VER-INV-01 | happy | Semua required mapped tests dan required checks lulus tanpa perubahan input selama run | Status `PASS`, `business_status: PASS`, evidence JSON terpublikasi atomik, dan `doc_baselines`/`verity.db` tersinkron. |
| SCN-02 | VER-INV-03 | unhappy | Satu required assertion test gagal | Status `FAIL` dengan reason `REQUIRED_TEST_FAILED` sambil tetap menampilkan status testcase lain. |
| SCN-03 | VER-INV-02 | edge | Satu required test `SKIPPED` sedangkan proses runner keluar 0 | Status aggregate `UNKNOWN` (`REQUIRED_TEST_SKIPPED`) agar celah test tidak tersamar oleh exit code hijau. |
| SCN-04 | VER-INV-03 | unhappy | Semua business tests lulus tetapi required typecheck/syntax check gagal | `business_status` tetap `PASS`, check teknis `FAIL`, aggregate `FAIL`. |
| SCN-05 | VER-INV-01, VER-INV-04 | unhappy | Timeout runner, startup gagal, env override sensitif dipakai, atau file input berubah di tengah eksekusi | Aggregate `UNKNOWN` dengan reason operasional/input jelas dan nilai env rahasia tidak terekam di evidence. |
| SCN-06 | VER-INV-05 | unhappy | Kontrak belum lengkap atau masih memiliki `open_questions` pemblokir | Runner tidak dieksekusi dan mengembalikan `CONTRACT_INCOMPLETE`. |
| SCN-EXEC-INPUTS | EXEC-INPUTS-INV | edge | Helper test atau file data runner berubah sesudah verification. | Evidence lama tidak dapat digunakan untuk ALLOW; input baru selama run menghasilkan INPUT_CHANGED_DURING_RUN. |

## Pertanyaan terbuka dan catatan implementasi

- `open_questions: []`
- `runner.env` merekam fingerprint konfigurasi tanpa menyimpan nilai variabel rahasia; redaksi output mencakup kunci berpola `secret`, `token`, `password`, `credential`, `auth`, `key`, `DSN`, dan URL database (`<= 16 KB`).
- Titik penelusuran: [`src/core/verification/run.ts`](../../src/core/verification/run.ts), [`src/core/verification/checks.ts`](../../src/core/verification/checks.ts), [`src/core/verification/junit.ts`](../../src/core/verification/junit.ts), [`src/core/verification/evidence-store.ts`](../../src/core/verification/evidence-store.ts).

## Input dan diagnostik operasional

`runner.inputs` adalah array opsional path file/direktori relatif workspace, misalnya `"inputs": ["tests/setup.ts", "fixtures"]`. Ekspansi memakai aturan dan batas yang sama dengan `checks[].inputs`; file baru selama eksekusi terdeteksi pada snapshot sesudah run. Dependency transitif ditelusuri dari `key_files` dan `test_files`.

`dependency_diagnostics` melaporkan scope graph parsial; kegagalan required local resolution atau batas resource menghalangi reuse evidence. Batas tiga hop dan extractor import yang belum didukung dilaporkan sebagai keterbatasan scope. `diagnostics` dengan `INDEX_SYNC_FAILED` pada hasil verification berarti JSON sudah dipublikasikan tetapi indeks SQLite gagal diperbarui; hasil business test tidak diubah dan record JSON tidak ditulis ulang. Evaluator revision 3 memerlukan verification baru untuk evidence lama.
