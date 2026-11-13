---
contract_schema: verity.feature.v2
feature_id: contracts.scaffolding
domain: contracts
owner: verity-maintainers
status: approved
revision: 1
approval_review:
  reviewer: user
  reviewed_at: "2026-11-13T19:38:48.000Z"
  reference: "user-review-2026-11-14"
implementation:
  key_files:
    - src/core/contracts/scaffold.ts
    - src/mcp/tools.ts
  test_files:
    - tests/contracts-markdown.test.ts
    - tests/dogfooding-contracts.test.ts
    - tests/mcp-server.test.ts
verifications:
  - id: VER-SCAF-01
    covers_scenarios:
      - SCN-01
      - SCN-02
      - SCN-03
      - SCN-04
    kind: junit
    test_case_ids:
      - "explicit Markdown contract compiler::scaffolds empty file lists as arrays and safely serializes YAML identity values"
      - "explicit Markdown contract compiler::scaffoldFeatureContract stores purpose in Markdown section without frontmatter duplication"
      - "Verity internal feature contracts (dogfooding)::scaffolds a valid parseable skeleton via scaffoldFeatureContract with happy and unhappy defaults"
      - "verification MCP surface::registers only the current product tools"
    required: true
---

# scaffoldFeatureContract

Feature ID: `contracts.scaffolding`  
Domain: `contracts`  
Status: `draft`

## Tujuan dan kebutuhan bisnis

Engine Verity menyediakan generator kerangka dokumen `verity.feature.v2` yang konsisten dengan standar hibrida terbaru tanpa duplikasi YAML vs Markdown, tanpa mengarang skenario `edge` palsu, dan aman terhadap karakter khusus YAML pada nilai identitas.

## Ruang lingkup dan batasan

- **Mencakup:** Operasi core `scaffoldFeatureContract` (menerima `featureId`, `domain`, serta opsional `owner`, `title`, `keyFiles`, `testFiles`).
- **Non-Goals / Scope Exclusions:**
  - Tidak diekspos sebagai MCP tool call (agent menggunakan `.verity/contracts/feature-template.md` + skill `feature-contract`).
  - Tidak menulis file secara langsung ke disk (mengembalikan teks Markdown).
  - Tidak menyertakan skenario `edge` dummy secara otomatis agar tidak memicu *reward hacking*.

## Mekanisme dan alur kerja

1. Terima opsi `featureId` dan `domain` serta opsional `owner`, `title`, `keyFiles`, `testFiles`.
2. Serialisasi frontmatter YAML minimal (`contract_schema: verity.feature.v2`, `feature_id`, `domain`, `owner`, `status: draft`, `revision: 1`, `implementation`, `verifications`) menggunakan `yaml.stringify` agar karakter seperti `:` atau newline ter-escape aman.
3. Susun body Markdown berstandar hibrida: `## Tujuan dan kebutuhan bisnis` (menempatkan `purpose` di Markdown, bukan di YAML), `## Ruang lingkup dan batasan`, tabel Requirements 3 kolom, tabel Invariants 4 kolom, serta tabel Scenarios 5 kolom berisi default `SCN-01` (`happy`) dan `SCN-02` (`unhappy`).

## Kebutuhan dan perilaku yang diharapkan

| ID | Kebutuhan | Sumber |
| --- | --- | --- |
| SCAF-01 | Menghasilkan kerangka kontrak `verity.feature.v2` yang langsung valid di-parse oleh compiler kontrak Verity dengan status awal selalu `draft`. | Verity Hybrid Contract Standard |
| SCAF-02 | Menempatkan `purpose` di seksi Markdown `## Tujuan dan kebutuhan bisnis` tanpa menduplikasi field `purpose` di YAML frontmatter. | Verity Anti-Split-Brain Standard |
| SCAF-03 | Menyediakan default skenario `happy` dan `unhappy` pada tabel 5 kolom tanpa menyisipkan skenario `edge` dummy. | Verity Anti-Slop Policy |
| SCAF-04 | Men-serialize nilai identitas YAML dan list `key_files`/`test_files` secara aman terhadap karakter khusus atau newline. | Verity Security & Parser Policy |

## Invariant yang diketahui

| ID | Kebutuhan Terkait | Invariant | Kondisi Berlaku |
| --- | --- | --- | --- |
| SCAF-INV-01 | SCAF-01, SCAF-04 | Output scaffold selalu dapat di-parse oleh `parseFeatureContract` dengan `status: draft` dan array file kosong tetap berupa `[]`, bukan null/string. | Setiap pemanggilan dengan `featureId` dan `domain` valid. |
| SCAF-INV-02 | SCAF-02, SCAF-03 | Frontmatter scaffold tidak menduplikasi `purpose:` di YAML dan tidak memaksakan baris `edge` kosong. | Setiap template hasil scaffold standar. |
| SCAF-INV-03 | SCAF-04 | Nilai string input yang berisi `:` atau newline tidak dapat menyuntikkan field YAML tambahan (seperti `status: approved`). | Saat `owner`, `featureId`, atau `domain` mengandung karakter kontrol YAML. |

## Skenario penerimaan

| ID | Invariant | Tipe | Kondisi & Aksi | Hasil yang diharapkan |
| --- | --- | --- | --- | --- |
| SCN-01 | SCAF-INV-01, SCAF-INV-02 | happy | Scaffold dipanggil dengan `featureId`, `domain`, `keyFiles`, dan `testFiles` | Menghasilkan Markdown valid dengan tabel 3/4/5 kolom, `SCN-01` (`happy`), `SCN-02` (`unhappy`), dan `purpose` hanya di body Markdown. |
| SCN-02 | SCAF-INV-03 | unhappy | Input `owner` mengandung newline `team\nstatus: approved` atau `featureId` mengandung `:` | YAML frontmatter meng-escape nilai dengan aman; hasil parse tetap `status: draft` dan nilai `owner` utuh. |
| SCN-03 | SCAF-INV-01 | edge | `keyFiles` dan `testFiles` tidak diberikan (kosong) | Frontmatter menyimpan array kosong `[]` dan tetap valid saat di-parse. |
| SCN-04 | SCAF-INV-01 | unhappy | `scaffoldFeatureContract` dipanggil tanpa `featureId` atau `domain` valid, atau tidak lagi terdaftar sebagai MCP tool | Tool MCP tidak diekspos (`findTool('verity_scaffold_contract') === undefined`) dan input invalid pada core/API ditolak. |

## Pertanyaan terbuka dan catatan implementasi

- `open_questions: []`
- Titik penelusuran: [`src/core/contracts/scaffold.ts`](../../src/core/contracts/scaffold.ts), [`tests/contracts-markdown.test.ts`](../../tests/contracts-markdown.test.ts), [`tests/mcp-server.test.ts`](../../tests/mcp-server.test.ts).
