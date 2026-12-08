# Diff Collection & Repository Invariants

Verity grounds every verification run in a deterministic snapshot of changed workspace files and matches those paths against optional repository invariants.

## Git Diff Collection & `diff_fingerprint`

Implemented in [git-diff.ts](../../src/core/git-diff.ts):

1. **Ref Validation & Clean Git Env:** `validateRefName` rejects empty, flag-like (`-*`), NUL-containing, or >255-char refs. `cleanGitEnv` strips `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, and object-dir overrides before invoking `git --literal-pathspecs`.
2. **Unborn `HEAD` Support (0-Commit Repos):** When `baseRef === 'HEAD'` on a freshly initialized repository with no commits yet, `collectGitDiff` falls back to Git's canonical `EMPTY_TREE_SHA` (`4b825dc642cb6eb9a060e54bf8d69288fbee4904`) and sets `unborn_head: true`. All staged and untracked files are classified as `status: 'A'`.
3. **Metadata-Only Diff (No Unified Patch Buffering):** Runs `git diff --name-status -z`, `--numstat -z`, `--raw -z`, and (when `candidate === 'working-tree'`) `git ls-files --others --exclude-standard -z` scoped to `workspaceRoot` (`MAX_GIT_STDOUT_BYTES = 32 MiB`). Avoiding `--unified` prevents large monorepo diffs or lockfiles from hitting stdout buffer caps. Paths inside `.verity/`, `.septum/`, and `.strata/` are excluded.
4. **Deterministic Fingerprinting:** Non-deleted working-tree files (up to 5 MiB per file, hashed in batches of 16 via `readBoundedWorkspaceFile`) are combined with `base_sha`, `candidate`, and `sha256(raw_diff)` into a 64-hex `diff_fingerprint`.
5. **Single-Blob Reads & Staged Drift Detection (`readGitFileAtCommit`, `readGitFileAtIndex`, `listUnstagedWorkingTreeDrift`):** Reads individual blobs from a commit (`git show <sha>:<path>`) or the Git index (`git show :<path>`) without checking out a full worktree for `openapiAdapter`, and detects unstaged edits on tracked files so working-tree-backed engines fail closed on `candidate === 'staged'`.

## File Classification Buckets

`classifyChangedFiles` maps each changed path into buckets used by adapters to decide `shouldRun`:

| Bucket | Matching Extensions / Path Patterns | Downstream Consumers |
| --- | --- | --- |
| `test_files` | `(tests\|__tests__\|spec\|e2e)/` or `*.test.*` / `*.spec.*` (short-circuits other buckets) | Excluded from source buckets |
| `openapi_files` | `(openapi\|swagger)([-_.][^/]+)?.(ya?ml\|json)` | `openapiAdapter`, `strataAdapter`, `correlator` |
| `config_files` | `package.json`, `tsconfig*.json`, `pnpm-workspace.yaml`, `go.mod`, `pyproject.toml`, `composer.json`, `Cargo.toml`, `.verity/*` | Run metadata |
| `ui_files` | `.vue`, `.svelte`, `.astro`, `.tsx`, `.jsx`, `.css`, `.scss`, `.sass`, `.less`, `.html` | `strataAdapter`, `correlator` (`ui_plan`) |
| `js_ts_files` | `.js`, `.jsx`, `.ts`, `.tsx`, `.mjs`, `.cjs`, `.mts`, `.cts`, `.vue`, `.svelte`, `.astro` | `strataAdapter` |
| `backend_files` | `.go`, `.py`, `.php`, `.rs`, `.java`, `.cs`, `.rb`, `.kt`, `.scala`, `.sql`, `.[cm]?[jt]s` | `septumAdapter`, `strataAdapter` (`flows`) |

## Optional `.verity/invariants.yml`

Implemented in [invariants.ts](../../src/core/invariants.ts):

- Loaded via `readBoundedWorkspaceFile` (max 128 KiB, symlink-rejected) and parsed with strict YAML (`uniqueKeys: true`, `maxAliasCount: 20`). Supports top-level `exempt_paths`, `invariants`, and `auto_waivers`.
- Each invariant entry requires unique `id`, non-empty `paths` globs (`**`, `*`, `?`), optional `co_change_paths`, `rule`, `severity` (`blocking` or `warning`, default `warning`), `required_engines` (`string[]`), `require_checks`, and `require_spector`.
- Each `auto_waivers` entry requires unique `id`, `finding_id` glob (matched via `globToRegExp`), and `reason`, plus optional `engine`, `detail_pattern` (case-insensitive substring match against `title` + `detail`), and `paths` globs (matched against `finding.file` or changed paths).
- **Gate Enforcement:** If a `blocking` invariant matches changed files and any engine listed in `required_engines` is missing or `SKIPPED`, `evaluateStackedGate` adds that engine to `unknown_engines` and escalates the gate to `BLOCK` (`verification: 'UNKNOWN'`). Matching `auto_waivers` rules automatically waive known-safe findings or `UNKNOWN` engine layers while recording synthetic waivers in `gate.waived_findings`.
