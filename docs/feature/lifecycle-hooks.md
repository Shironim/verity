---
contract_schema: verity.feature.v2
feature_id: workspace.lifecycle-hooks
domain: workspace
owner: verity-maintainers
status: approved
revision: 1
approval_review:
  reviewer: user
  reviewed_at: "2026-11-13T19:38:48.000Z"
  reference: "user-review-2026-11-14"
implementation:
  key_files:
    - src/core/init.ts
    - src/core/contracts/index.ts
    - src/core/verification/evaluate.ts
  test_files: []
verifications:
  - id: VER-HOOKS-01
    covers_scenarios:
      - SCN-01
      - SCN-02
      - SCN-03
    kind: manual
    test_case_ids: []
    required: false
open_questions:
  - id: Q-HOOKS-01
    question: Exact opt-in flag/command surface (e.g., separate `verity hooks install` vs opt-in flag on `init`) and target harness manifests (.agents/hooks.json, .claude/, .gemini/, .husky/pre-commit) remain to be designed before implementation.
    blocks_verification: false
---

# verity_hooks (Draft Rancangan Fitur)

Feature ID: `workspace.lifecycle-hooks`  
Domain: `workspace`  
Status: `draft` *(Rancangan Fitur Baru — Belum Diimplementasikan)*

## Tujuan dan kebutuhan bisnis

AI agent sering lupa memeriksa struktur kontrak `.md` tepat setelah mengeditnya, atau menyelesaikan pekerjaan/melakukan `git commit` dalam keadaan fitur sudah menjadi `STALE` tanpa disadari. Di sisi lain, menjalankan `verity verify` (seluruh test suite) pada setiap edit file terlalu lambat dan berisik. Fitur ini merancang **2 hook ringan bernilai tinggi dan minim noise** untuk mengawal siklus kerja tanpa memblokir refactoring multi-file.

## Ruang lingkup dan batasan

- **Mencakup (Rancangan yang Disetujui Secara Konsep):**
  1. **Contract & Domain `.md` Post-Edit Guard (`PostToolUse`):** Hook ringan yang **hanya** aktif ketika agent memodifikasi file kontrak fitur atau domain `.md`. Hook memanggil `verity contract check` cepat (`<100ms`, tanpa menjalankan test) sehingga tabel GFM rusak, bullet-only list tanpa tabel, atau `SECTION_NOTES_OUTSIDE_TABLE` langsung terdeteksi di turn yang sama.
  2. **Pre-Commit / Pre-Finish Advisory Gate (`pre-commit` / `Stop`):** Hook pada titik akhir pekerjaan atau sebelum `git commit` untuk menjalankan `verity gate evaluate` / `verity discover` (read-only/hash check cepat, tanpa spawn test runner) guna melaporkan fitur yang `STALE` atau `document_diffs` yang belum ditinjau.
- **Non-Goals / Scope Exclusions:**
  - Tidak menjalankan `verity verify` (full test suite) pada setiap event edit file (`PostToolUse`).
  - Tidak memasang `PreToolUse` code-blocking pada file kode biasa (`src/*`) selama agent masih melakukan refactoring multi-file.
  - **Catatan Status Implementasi:** Fitur runtime hook pemasangan ke proyek pengguna **belum diimplementasikan** (`verity init` saat ini menolak `--hook`/`--agent-hooks` dan `.husky/pre-commit` yang ada di repository ini hanyalah hook dev internal repo Verity).

## Mekanisme dan alur kerja (Rancangan)

```
[Edit File .md Kontrak/Domain] ──▶ PostToolUse Guard ──▶ verity contract check (<100ms, no tests)
                                                            └─ deteksi tabel rusak / bullet-only / diff

[Commit / Akhir Tugas Agent]   ──▶ Pre-Commit / Gate ──▶ verity gate evaluate / discover
                                                            └─ deteksi STALE / TRANSITIVE_DEPENDENCY / document_diffs
```

## Kebutuhan dan perilaku yang diharapkan

| ID | Kebutuhan | Sumber |
| --- | --- | --- |
| HOOK-01 | Menyediakan *Contract `.md` Post-Edit Guard* (`PostToolUse`) yang hanya terpicu untuk file kontrak/domain `.md` dan menjalankan pemeriksaan statis cepat (`verity contract check`) tanpa mengeksekusi test runner. | Approved User Design (2026-11-13) |
| HOOK-02 | Menyediakan *Pre-Commit / Pre-Finish Advisory Gate* yang memeriksa kesegaran fitur (`verity gate evaluate` / `verity discover`) untuk mengungkap fitur `STALE` dan `document_diffs` sebelum commit atau serah terima. | Approved User Design (2026-11-13) |
| HOOK-03 | Mengabaikan file kode sumber non-`.md` pada hook `PostToolUse` agar editing kode multi-file tidak terkena jeda atau false block saat di tengah refactoring. | Approved User Design (2026-11-13) |

## Invariant yang diketahui

| ID | Kebutuhan Terkait | Invariant | Kondisi Berlaku |
| --- | --- | --- | --- |
| HOOK-INV-01 | HOOK-01, HOOK-03 | Hook `PostToolUse` tidak pernah memicu eksekusi full test runner (`verity verify`) maupun memblokir penulisan file kode sumber di tengah edit multi-file. | Saat event file mutation pada harness agent. |
| HOOK-INV-02 | HOOK-01, HOOK-02 | Hook hanya melaporkan temuan faktual (`completeness`, `SECTION_NOTES_OUTSIDE_TABLE`, `STALE`, `document_diffs`) dan tidak pernah memodifikasi file kontrak/kode atau melakukan auto-approval secara diam-diam. | Saat guard atau pre-commit gate berjalan. |

## Skenario penerimaan

| ID | Invariant | Tipe | Kondisi & Aksi | Hasil yang diharapkan |
| --- | --- | --- | --- | --- |
| SCN-01 | HOOK-INV-01, HOOK-INV-02 | happy | Agent mengedit file kontrak `.md` dan menyisipkan tabel rusak atau bullet-only | Post-Edit Guard langsung memunculkan error/warning `verity contract check` di turn tersebut tanpa menjalankan test suite. |
| SCN-02 | HOOK-INV-01 | edge | Agent mengedit file source `.ts`/`.py` di tengah refactoring | Post-Edit Guard `.md` tidak terpicu dan tidak memperlambat edit kode multi-file. |
| SCN-03 | HOOK-INV-02 | unhappy | Developer/agent mencoba commit atau mengakhiri sesi saat fitur berstatus `STALE` atau memiliki `NORMATIVE_CHANGED` diff | Pre-Commit / Pre-Finish Advisory Gate melaporkan fitur `STALE` dan `document_diffs` secara eksplisit sebelum commit. |

## Pertanyaan terbuka dan catatan implementasi

- `Q-HOOKS-01` telah disetujui secara konsep oleh user (`blocks_verification: false`); detail opt-in CLI/MCP dan target harness manifest akan ditentukan saat implementasi.
- Saat ini belum terhubung ke runner test karena fitur masih berstatus rancangan bisnis yang belum diimplementasikan.
