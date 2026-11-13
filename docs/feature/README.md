# Katalog Fitur & Arsitektur SSOT Verity

Folder ini adalah **Single Source of Truth (SSOT)** kebutuhan bisnis dan perilaku yang diharapkan untuk seluruh fitur produk Verity. Setiap dokumen fitur (kecuali `README.md`) adalah kontrak `verity.feature.v2` hibrida yang dipantau langsung oleh engine Verity.

---

## 1. Peta Katalog Fitur (`Domain -> Fitur`)

| Domain | Fitur / Dokumen SSOT | Tool MCP | Perintah CLI | Status Implementasi | Ringkasan Tanggung Jawab |
| --- | --- | --- | --- | --- | --- |
| `workspace` | [`workspace-init.md`](workspace-init.md) | *(CLI-only)* | `verity init [--agent ...]` | Terimplementasi | Menyiapkan template, instruksi agent, skill `feature-contract` & `use-verity`, dan `.gitignore` state lokal secara non-destruktif. |
| `workspace` | [`lifecycle-hooks.md`](lifecycle-hooks.md) | *(planned)* | *(planned)* | **Draft Rancangan** | Dua hook ringan yang direncanakan: *Contract `.md` Post-Edit Guard* dan *Pre-Commit / Pre-Finish Advisory Gate*. |
| `discovery` | [`verity_discover.md`](verity_discover.md) | `verity_discover` | `verity discover [root]` | Terimplementasi | Memetakan konteks proyek, inventaris test lintas bahasa, sinyal kualitas AST, freshness evidence JSON, dan `document_diffs` secara read-only (mendukung filter `featureId`/`contractPath` di MCP). |
| `discovery` | [`source-inspect.md`](source-inspect.md) | *(CLI-only)* | `verity source inspect <file>` | Terimplementasi | Mem-parse satu file source dengan Tree-sitter (TS/TSX/JS/JSX, Python, Go, Rust, PHP, Java, C#) secara konservatif. |
| `contracts` | [`contract-scaffold.md`](contract-scaffold.md) | *(core API)* | *(core API)* | Terimplementasi | Menghasilkan kerangka awal kontrak v2 hibrida (`draft`) dengan tabel 3/4/5 kolom dan skenario default `happy`/`unhappy`. |
| `contracts` | [`contract-check.md`](contract-check.md) | `verity_check` *(gabungan MCP)* | `verity contract check <file> [--json]` | Terimplementasi | Memeriksa kelengkapan relasi kontrak, sinyal lemah statis (`WEAK_TEST_ORACLE_SUSPECTED`), catatan di luar tabel, dan diff `.md`. |
| `contracts` | [`domain-catalog-and-zone-governance.md`](domain-catalog-and-zone-governance.md) | *(core engine)* | *(shared across CLI/MCP)* | Terimplementasi | Mengatur katalog domain `.verity/domains/`, `domain-id#rule-id`, pemisahan zona normatif vs konteks `.md`, diff triage, dan indeks `.verity/verity.db`. |
| `verification` | [`verity_verify.md`](verity_verify.md) | `verity_verify` | `verity verify <file>` | Terimplementasi | Menjalankan `checks[]` dan runner test proyek, mencocokkan exact JUnit IDs, menyimpan evidence atomik `.verity/runs/`, serta menyinkronkan `verity.db`. |
| `verification` | [`verity_check.md`](verity_check.md) | `verity_check` | *(via `contract check` + `gate evaluate`)* | Terimplementasi | Pintu pemeriksaan read-only terpadu di MCP yang menggabungkan audit kontrak statis, evaluasi gate `ALLOW`/`BLOCK`, dan sinyal `action_required`. |
| `verification` | [`gate-evaluate.md`](gate-evaluate.md) | `verity_check` *(gabungan MCP)* | `verity gate evaluate <file>` | Terimplementasi | Menilai kecukupan evidence terhadap kewajiban kontrak secara fail-closed (3-pilar + transitif + `.md` zone-aware + `action_required`) menjadi keputusan advisory `ALLOW`/`BLOCK`. |

---

## 2. Prinsip Inti & Hierarki 3 Lapisan SSOT

1. **Pemisahan Pelaku dan Pemeriksa Independen:** Kode yang ditulis agent dan test yang ditulis dari asumsi yang sama tidak membuktikan kebenaran bisnis. Expected result harus berasal dari keputusan bisnis yang disetujui manusia; Verity menjadi wasit deterministik atas struktur, kualitas sinyal test, dan evidence eksekusi.
2. **`UNKNOWN` Tidak Pernah Menyamar sebagai `PASS`:** Missing, skipped, ambiguous, stale, atau unsupported tidak pernah dipromosikan menjadi `PASS`. Status kelengkapan (`COMPLETE`), status persetujuan (`draft` vs `approved`), dan hasil eksekusi (`PASS`/`FAIL`/`UNKNOWN`) selalu dipisahkan secara tegas.
3. **Hierarki Konteks 3 Lapisan (Anti-Split-Brain):**
   - **Lapisan 1 (Domain & Arsitektur Makro):** Aturan lintas fitur dan kosakata domain disimpan di `.verity/domains/<domain>.md` (dirujuk sebagai `domain-id#rule-id`), bukan diduplikasi di setiap kontrak fitur.
   - **Lapisan 2 (Feature Contract SSOT — Folder Ini):** Satu file `.md` per fitur bisnis dengan ID stabil (`feature_id`, requirement, invariant, scenario). Perubahan kebutuhan memperbarui pemilik yang sama, bukan membuat kontrak tandingan.
   - **Lapisan 3 (Post-Mortem & ADR Ledger):** Kronologi bug/insiden dicatat terpisah dan wajib melalui **Aturan Distilasi**: setiap bug yang bocor wajib melahirkan Invariant baru dan Skenario regresi di kontrak Lapisan 2 pemiliknya.

---

## 3. Arsitektur Lintas-Fitur (`.verity/verity.db`, Zone Separation & CLI/MCP Parity)

- **State Lokal Git-Ignored (`.verity/`):** `verity.db` (SQLite WAL untuk graf dependensi transitif TS/JS hingga 3 hop, baseline `.md` terverifikasi `doc_baselines`, dan indeks run) serta `.verity/runs/` (evidence JSON atomik) tetap bersifat lokal dan diabaikan Git.
- **Pemisahan Zona `.md` & Anti-Loop:**
  - *Zona Normatif* (YAML frontmatter kontrak + tabel `Requirements`/`Invariants`/`Scenarios`; YAML frontmatter domain) memicu `NORMATIVE_CHANGED` → `STALE` → `BLOCK` bila berubah.
  - *Zona Konteks/Narasi* (prosa `## Tujuan...`, catatan klarifikasi di luar tabel, komentar/narasi domain) tetap `CURRENT` & `ALLOW` sembari memancarkan sinyal advisory (`PROSE_CONTEXT_CHANGED`, `SECTION_NOTES_OUTSIDE_TABLE`) dan `document_diffs` terklasifikasi.
- **CLI & MCP Parity:** Kedua adapter memanggil operasi inti yang sama dan menghasilkan bentuk JSON serta laporan error terstruktur yang konsisten (`INVALID_ARGUMENT` / `OPERATION_FAILED`). Pada CLI, exit code `0` berarti sukses/`ALLOW`, `1` berarti input invalid atau proven required `FAIL`, dan `2` berarti hasil parsial atau `BLOCK`/`UNKNOWN`. Launcher `verity mcp` berkomunikasi via JSON-RPC stdio (diagnostik ke `stderr`, payload ke `stdout`).

---

## 4. Keamanan SAST & Hook Internal Repository

- **Prosedur SAST Repository:** Analisis statis kode sumber Verity menggunakan Semgrep pada sumber TypeScript/JavaScript dengan konfigurasi `p/security-audit`, `p/javascript`, dan `p/typescript` (mengecualikan `dist` dan `node_modules`). Temuan SAST bersifat kandidat yang harus ditinjau terhadap jalur eksekusi nyata.
- **Git Pre-Commit Hook Internal ([`.husky/pre-commit`](../../.husky/pre-commit)):** Repository pengembangan Verity menjalankan `bun run typecheck`, `bun run test`, `bun run build`, dan pemeriksaan batas modul opsional `septum check --staged` sebelum commit. Ini adalah mekanisme dev repository Verity, berbeda dari fitur *Verity Hooks* untuk proyek pengguna yang rancangannya dicatat di [`lifecycle-hooks.md`](lifecycle-hooks.md).

## Pemilik aturan setelah konsolidasi

Lihat [CONTEXT_PROJECT.md](../../CONTEXT_PROJECT.md) untuk pemilik state dan batas analisis. Discovery dan gate memakai `verification/freshness.ts` yang sama serta membaca tanpa mengubah database. SQLite menyimpan indeks dan teks baseline; evidence JSON beserta input hidup menentukan freshness. Teks baseline hilang tidak membatalkan pemeriksaan hash, tetapi detail diff dapat ditandai `baseline_text_unavailable`.

Resolver module dipakai bersama; dependency source dan test ditelusuri hingga tiga hop dengan `dependency_diagnostics`. File data/setup di luar import statis harus dinyatakan lewat `runner.inputs` atau `checks[].inputs`. Sinkronisasi indeks menggunakan satu transaksi per execution dan tidak menggantikan proyeksi terbaru dengan run lebih lama.
