---
contract_schema: verity.feature.v2
feature_id: workspace.initialization
domain: workspace
owner: verity-maintainers
status: approved
revision: 2
approval_review:
  reviewer: user
  reviewed_at: "2026-11-13T19:38:48.000Z"
  reference: "user-review-2026-11-14"
implementation:
  key_files:
    - src/core/init.ts
    - templates/instructions.md
    - templates/contracts/feature-template.md
    - templates/skills/feature-contract/SKILL.md
    - templates/skills/feature-contract/assets/domain-template.md
    - templates/skills/use-verity/SKILL.md
  test_files:
    - tests/init-command.test.ts
    - tests/cli-surface.test.ts
    - tests/mcp-server.test.ts
verifications:
  - id: VER-INIT-01
    covers_scenarios:
      - SCN-01
      - SCN-02
      - SCN-03
      - SCN-04
      - SCN-05
      - SCN-06
    kind: junit
    test_case_ids:
      - "contract initialization::initializes outside Git with usable feature/domain templates and skill assets"
      - "contract initialization::preserves contracts, instructions, skills, and ignore rules across repeated init"
      - "contract initialization::installs instructions despite an incidental Verity mention and does not duplicate them on retry"
      - "contract initialization::installs only the selected target using shared skill content and preserves reruns"
      - "contract initialization::rejects unsupported targets and removed options before any initialization writes"
      - "contract initialization::rejects symlinked initialization directories before writing through them"
      - "verification CLI surface::rejects removed commands and hook options before initialization"
    required: true
---

# verity init

Feature ID: `workspace.initialization`  
Domain: `workspace`  
Status: `draft`

## Tujuan dan kebutuhan bisnis

Pengguna perlu menyiapkan ruang kerja Verity pada proyek baru maupun existing lewat CLI (`verity init`) tanpa menimpa file pekerjaan yang sudah ada dan tanpa harus merakit sendiri template kontrak, template domain, instruksi workflow, skill, maupun aturan `.gitignore`.

## Ruang lingkup dan batasan

- **Mencakup:** Pembuatan `.verity/contracts/feature-template.md`, `.verity/domains/domain-template.md`, instalasi/penyematan instruksi (`AGENTS.md` atau `CLAUDE.md`), instalasi skill `feature-contract` (beserta `assets/domain-template.md`) dan `use-verity` untuk target resmi (`agents`, `claude-code`, `codex`, `opencode`, `antigravity`), serta penambahan entri `.gitignore` untuk state lokal `.verity/` (`.verity/runs/`, `.verity/verity.db`, `.verity/verity.db-wal`, `.verity/verity.db-shm`).
- **Non-Goals / Scope Exclusions:**
  - Tidak diekspos sebagai MCP tool call (cukup tersedia via CLI `verity init` dan core API `initializeWorkspace`).
  - Tidak membuat `.verity/config.json`, mengonfigurasi MCP client, atau menjalankan test runner.
  - Tidak memetakan fitur bisnis aktual proyek secara otomatis (tugas [`verity_discover`](verity_discover.md)).
  - **Tidak memasang agent hooks (`.agents/hooks.json`, `.agents/hooks/`)**; opsi usang seperti `--hook`, `--agent-hooks`, `--yes`, `-y`, dan `--skills` ditolak secara eksplisit sebelum penulisan file apa pun.
  - Tidak menimpa atau meng-upgrade otomatis skill yang sudah dikustomisasi pengguna.

## Mekanisme dan alur kerja

1. Validasi target `agent` (default `agents`) dan pastikan root workspace serta seluruh path target bukan symlink.
2. Buat `.verity/contracts/feature-template.md` dan `.verity/domains/domain-template.md` hanya bila belum ada (`wx` / create-if-absent).
3. Pasang skill `feature-contract` (`SKILL.md` + `assets/domain-template.md`) dan `use-verity` (`SKILL.md`) ke `.claude/skills/` (untuk `claude-code`) atau `.agents/skills/` (untuk target lain) hanya bila belum ada.
4. Untuk `CLAUDE.md` / `AGENTS.md`: buat baru jika belum ada, atau tambahkan blok `# Verity Verification Workflow` di akhir file jika header tersebut belum hadir (mencegah duplikasi pada pemanggilan berulang meski kata "Verity" sempat disebut secara kebetulan).
5. Tambahkan rule `.verity/runs/` dan `.verity/verity.db*` ke `.gitignore` hanya untuk entri yang belum ada sambil mempertahankan seluruh isi existing.

## Kebutuhan dan perilaku yang diharapkan

| ID | Kebutuhan | Sumber |
| --- | --- | --- |
| INIT-01 | Menyiapkan template fitur/domain, instruksi agent, skill `feature-contract` (beserta asetnya) dan `use-verity` untuk target yang didukung, serta aturan `.gitignore` untuk state SQLite dan evidence lokal. | Verity Product Specification |
| INIT-02 | Mempertahankan kontrak, domain, instruksi, skill, dan `.gitignore` existing; pemanggilan berulang tidak menggandakan blok instruksi atau menimpa keputusan bisnis. | Verity Product Specification |
| INIT-03 | Membedakan template awal dari kontrak fitur aktif; hasil init tidak berarti fitur telah dipetakan, disetujui, atau terverifikasi. | Verity Product Specification |
| INIT-04 | Melaporkan secara eksplisit resource mana yang baru dibuat dan mana yang dipertahankan. | Verity Product Specification |
| INIT-05 | Bekerja di luar repositori Git serta menolak target agent invalid, opsi hook/flag yang sudah dihapus, dan symlink sebelum melakukan penulisan ke disk. | Verity Security & Workspace Policy |

## Invariant yang diketahui

| ID | Kebutuhan Terkait | Invariant | Kondisi Berlaku |
| --- | --- | --- | --- |
| INIT-INV-01 | INIT-01, INIT-02, INIT-04 | Inisialisasi bersifat non-destruktif; file atau kustomisasi pengguna tidak pernah tertimpa dan status pembuatan dilaporkan akurat. | Saat `verity init` / `initializeWorkspace` dijalankan pada workspace valid. |
| INIT-INV-02 | INIT-02, INIT-03 | Pengulangan init tidak menggandakan blok `# Verity Verification Workflow` maupun mengubah status `draft` menjadi `approved`. | Ketika `AGENTS.md`/`CLAUDE.md` atau template sudah tersedia. |
| INIT-INV-03 | INIT-05 | Target agent tidak didukung, opsi usang (`--hook`, `--agent-hooks`, `--yes`, `--skills`), atau direktori tidak valid ditolak sebelum mutasi file. | Sebelum operasi tulis dijalankan. |
| INIT-INV-04 | INIT-05 | Path target yang merupakan symlink ditolak sebelum menulis melalui symlink tersebut. | Setiap direktori/file target di bawah workspace. |

## Skenario penerimaan

| ID | Invariant | Tipe | Kondisi & Aksi | Hasil yang diharapkan |
| --- | --- | --- | --- | --- |
| SCN-01 | INIT-INV-01 | happy | Workspace baru tanpa `.git` menjalankan init default | Template fitur/domain, `AGENTS.md`, skill `feature-contract` + `use-verity`, dan `.gitignore` `.verity/runs/`/`.verity/verity.db*` terbuat bersih tanpa membuat `.agents/hooks*`. |
| SCN-02 | INIT-INV-01, INIT-INV-02 | happy | Workspace sudah memiliki kontrak kustom, skill, dan `AGENTS.md` yang menyebut kata Verity tanpa workflow header | Isi kontrak/skill/domain dipertahankan; blok `# Verity Verification Workflow` disisipkan sekali tanpa menghapus teks existing. |
| SCN-03 | INIT-INV-02 | edge | Init dijalankan dua kali berturut-turut untuk target yang sama | Pemanggilan kedua melaporkan tidak ada penimpaan atau duplikasi blok instruksi maupun entri `.gitignore`. |
| SCN-04 | INIT-INV-03 | unhappy | Target `--agent cursor` atau opsi terhapus (`--hook`, `--agent-hooks`, `--yes`, `--skills`) diberikan | Operasi ditolak sebelum membuat direktori `.verity` atau menulis file apa pun. |
| SCN-05 | INIT-INV-04 | edge | Direktori target `.verity` adalah symlink ke luar workspace | Operasi ditolak dengan pesan error symlink dan tidak menulis ke lokasi luar. |
| SCN-06 | INIT-INV-01 | happy | Init dijalankan dengan target `claude-code` | Skill `feature-contract` & `use-verity` dipasang ke `.claude/skills/` dan instruksi ke `CLAUDE.md` tanpa membuat `.agents/`. |

## Pertanyaan terbuka dan catatan implementasi

- `open_questions: []` — Perilaku inisialisasi sudah stabil dan sesuai kontrak.
- Mekanisme upgrade otomatis skill existing tanpa menghilangkan kustomisasi pengguna tetap berada di luar cakupan `init` saat ini.
- Titik penelusuran: [`src/core/init.ts`](../../src/core/init.ts), [`templates/instructions.md`](../../templates/instructions.md), [`tests/init-command.test.ts`](../../tests/init-command.test.ts).
