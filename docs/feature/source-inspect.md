---
contract_schema: verity.feature.v2
feature_id: discovery.source-inspection
domain: discovery
owner: verity-maintainers
status: approved
revision: 2
approval_review:
  reviewer: user
  reviewed_at: "2026-11-13T19:38:48.000Z"
  reference: "user-review-2026-11-14"
implementation:
  key_files:
    - src/core/parser/tree-sitter/engine.ts
    - src/core/parser/tree-sitter/python.ts
    - src/core/parser/tree-sitter/polyglot.ts
    - src/core/parser/tree-sitter/capabilities.ts
    - src/core/parser/tree-sitter/types.ts
  test_files:
    - tests/source-analysis.test.ts
    - tests/python-source-analysis.test.ts
verifications:
  - id: VER-SRC-01
    covers_scenarios:
      - SCN-01
      - SCN-02
      - SCN-03
      - SCN-04
      - SCN-05
    kind: junit
    test_case_ids:
      - "Tree-sitter source analysis::keeps same-line arrow declarations and their call ownership distinct"
      - "Tree-sitter source analysis::leaves same-named call targets ambiguous instead of choosing by name alone"
      - "Tree-sitter source analysis::reports syntax recovery and unsupported extractor coverage explicitly"
      - "Tree-sitter source analysis::extracts production symbols and same-file call relations across Go, Rust, PHP, Java, and C#"
      - "Python Tree-sitter source analysis::extracts selected declarations and only resolves unique, unshadowed same-file calls"
    required: true
---

# verity source inspect

Feature ID: `discovery.source-inspection`  
Domain: `discovery`  
Status: `draft`

## Tujuan dan kebutuhan bisnis

Developer atau workflow CLI membutuhkan fakta struktur source code yang akurat (simbol, lokasi, dan relasi panggilan) langsung dari AST tanpa bergantung pada service eksternal, dan tanpa menerima klaim palsu ketika sebuah bahasa belum didukung penuh atau resolusi panggilan bersifat ambigu. *(Disediakan sebagai CLI `verity source inspect` dan core helper; tidak diekspos sebagai MCP tool.)*

## Ruang lingkup dan batasan

- **Dukungan Bahasa (via `web-tree-sitter` + `tree-sitter-wasms` di dalam Bun):**
  - **TypeScript / TSX / JavaScript / JSX (`.ts`, `.mts`, `.cts`, `.tsx`, `.js`, `.mjs`, `.cjs`, `.jsx`):** Deklarasi parsial, panggilan langsung same-file, `this.method()` tak ambigu, serta import relatif named/default unik.
  - **Python (`.py`):** Deklarasi `def`, `async def`, `class`, dan method; panggilan same-file unik tanpa shadowing lokal/import dan `self.method()` dalam satu kelas (tidak mencakup `staticmethod`/`classmethod` atau resolusi wildcard import).
  - **Go (`.go`):** Struct/interface/type, fungsi, method receiver (`Type.Method`), dan panggilan direct/receiver same-file.
  - **Rust (`.rs`):** Struct/enum/trait/type, fungsi, method `impl` (`Type.method`), dan panggilan direct/`self`/`Self` same-file.
  - **PHP (`.php`):** Class/interface/trait/enum, fungsi, method (`Class.method`), dan panggilan direct/`$this`/`self` same-file.
  - **Java (`.java`):** Class/interface/enum/record, method (`Class.method`), dan panggilan direct/`this` same-file.
  - **C# (`.cs`):** Class/struct/interface/enum/record, method (`Class.Method`), dan panggilan direct/`this` same-file.
  - **Ruby (`.rb`):** Dikenali oleh tabel kapabilitas, namun extractor belum diimplementasikan (`extractor_unavailable`).
- **Non-Goals / Scope Exclusions:** Tidak menjalankan kode, tidak terhubung ke runtime Septum, tidak menyelesaikan dynamic dispatch atau package import eksternal secara penuh, dan tidak mengklaim kelengkapan semantik framework (Django/FastAPI/Vue/Svelte).

## Mekanisme dan alur kerja

1. Validasi bahwa `filePath` berada di dalam root workspace (bukan symlink atau path di luar root).
2. Muat WASM grammar yang sesuai lewat `capabilities.ts`, parse AST dengan Tree-sitter, dan deteksi error sintaks (`syntax_recovery` → status `degraded`).
3. Ekstrak deklarasi simbol (lengkap dengan `source_slice` dan koordinat baris/kolom) serta relasi panggilan same-file secara **konservatif**: target yang bentrok atau tertutup parameter/binding lokal tetap dibiarkan `ambiguous` atau `unresolved`.

## Kebutuhan dan perilaku yang diharapkan

| ID | Kebutuhan | Sumber |
| --- | --- | --- |
| SRC-01 | Membaca satu file dalam batas workspace dan menyajikan deklarasi simbol yang didukung, lokasi source, `source_slice`, serta relasi yang dapat ditelusuri. | Verity Product Specification |
| SRC-02 | Mendukung ekstraksi simbol dan relasi same-file lintas bahasa (TS/JS, Python, Go, Rust, PHP, Java, C#), sambil melaporkan bahasa yang belum punya extractor (`Ruby`, dll.) secara eksplisit. | Verity Polyglot Parser Spec |
| SRC-03 | Membedakan relasi panggilan yang resolved, `ambiguous` (target bernama ganda / shadowed), dan `unresolved` agar agent tidak mengambil kesimpulan dampak yang keliru. | Verity Conservative AST Policy |
| SRC-04 | Menandai file dengan error sintaks sebagai `degraded` (`syntax_recovery`) disertai diagnostik jelas, alih-alih meloloskannya sebagai hasil lengkap. | Verity Conservative AST Policy |
| SRC-05 | Menjaga inspeksi tetap read-only terhadap fakta implementasi saat ini dan menolak file di luar workspace atau symlink. | Verity Security & Workspace Policy |

## Invariant yang diketahui

| ID | Kebutuhan Terkait | Invariant | Kondisi Berlaku |
| --- | --- | --- | --- |
| SRC-INV-01 | SRC-01, SRC-05 | Inspeksi source tidak pernah mengeksekusi atau memodifikasi kode target. | Setiap pemanggilan `verity source inspect` / `inspectWorkspaceSource`. |
| SRC-INV-02 | SRC-05 | File di luar batas workspace atau melintasi symlink ditolak sebelum parsing. | Validasi path sebelum baca file. |
| SRC-INV-03 | SRC-02, SRC-04 | Bahasa tanpa extractor atau file dengan error sintaks tidak pernah melaporkan status `parsed` utuh tanpa catatan keterbatasan. | Saat grammar belum punya extractor atau AST mengandung `ERROR`. |
| SRC-INV-04 | SRC-03 | Target panggilan dengan nama ganda atau tertutup variabel lokal/wildcard import tidak pernah dipromosikan menjadi target pasti. | Saat membangun edge relasi panggilan same-file. |

## Skenario penerimaan

| ID | Invariant | Tipe | Kondisi & Aksi | Hasil yang diharapkan |
| --- | --- | --- | --- | --- |
| SCN-01 | SRC-INV-01 | happy | File valid pada bahasa didukung (TS/JS, Python, Go, Rust, PHP, Java, C#) | Deklarasi, lokasi, kepemilikan panggilan arrow/method, dan relasi same-file terekstrak dengan status `parsed`. |
| SCN-02 | SRC-INV-03 | unhappy | Bahasa dikenali tanpa extractor (mis. `.rb`) atau file tidak didukung | Status melaporkan keterbatasan (`unsupported` / `extractor_unavailable`), tidak mengklaim simbol kosong lengkap. |
| SCN-03 | SRC-INV-04 | edge | File memiliki dua target bernama sama atau variabel/parameter yang men-shadow fungsi modul | Relasi dicatat `ambiguous` atau `unresolved`, mencegah tebakan nama semata. |
| SCN-04 | SRC-INV-03 | edge | File mengandung error sintaks | Status menjadi `degraded` dengan diagnostik `syntax_recovery`. |
| SCN-05 | SRC-INV-01, SRC-INV-02 | unhappy | File tidak ditemukan atau path keluar dari workspace | Mengembalikan error input/akses terstruktur tanpa eksekusi kode. |

## Pertanyaan terbuka dan catatan implementasi

- `open_questions: []`
- `SourceSymbol.source_slice` mengembalikan teks deklarasi penuh node AST terkait sehingga caller perlu memilih slice secara sengaja.
- Titik penelusuran: [`src/core/parser/tree-sitter/engine.ts`](../../src/core/parser/tree-sitter/engine.ts), [`src/core/parser/tree-sitter/capabilities.ts`](../../src/core/parser/tree-sitter/capabilities.ts), [`src/core/parser/tree-sitter/polyglot.ts`](../../src/core/parser/tree-sitter/polyglot.ts).
