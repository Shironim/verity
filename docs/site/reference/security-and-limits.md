---
title: Security, Locks & Limits
description: Cryptographic diff fingerprinting, symlink/TOCTOU containment, Git hardening, engine locks, secret redaction, and telemetry budgets.
badge: Security
---

Verity operates over untrusted repository trees, Git refs, external MCP engines, and arbitrary test/build commands. Its core runtime enforces strict bounds across filesystem reads, Git invocation, subprocess execution, locking, and telemetry.

## Cryptographic `diff_fingerprint` & `content_fingerprint`

Implemented in `src/core/git-diff.ts`:

- Every run hashes non-deleted working-tree files (up to **5 MiB** per file via `readBoundedWorkspaceFile`, hashed in batches of **16**) combined with `base_sha`, `candidate`, and `sha256(raw_diff)` into a 64-hex SHA-256 **`diff_fingerprint`**.
- `content_fingerprint` hashes the sorted changed-file paths and their content digests independently of staged vs. unstaged Git index state, enabling `verity hook verify-gate --git` to recognize clean staged commits when `verity verify` ran on the working tree.
- `verity_record_evidence` re-computes `collectGitDiff` before attaching Spector payloads or waivers and rejects any mismatch with `DIFF_FINGERPRINT_MISMATCH`.

## Symlink & TOCTOU Containment

Implemented in `src/core/workspace-files.ts`:

- **`hasSymlinkSegment`**: Walks every existing path segment from `rootDir` to the target path via `lstat` and rejects any symbolic link or path escaping `rootDir`.
- **`readBoundedWorkspaceFile`**: Rejects symlinks, verifies `realpath(path)` stays inside `root` (`isWithin`), opens the file descriptor, checks `info.isFile()` and `info.size <= maxBytes`, reads bounded bytes, and **re-checks `file.stat()` and `realpath(path)` after reading** to detect concurrent modification or TOCTOU swap races (`"Input file changed while it was being fingerprinted."`).
- **OpenAPI `$ref` sandbox**: `openapiAdapter` extracts only local transitive `$ref` files (max **128 files** / **8 MiB** total) into a temporary directory, rejecting remote URLs and any path traversing outside the workspace.

## Git Environment & Ref Hardening

- **`validateRefName`**: Rejects empty refs, refs longer than **255** characters, flag-like refs starting with `-`, NUL bytes, and CR/LF characters. Commit resolution passes `--end-of-options` (`git rev-parse --verify --end-of-options <ref>^{commit}`).
- **`cleanGitEnv`**: Strips `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, and `GIT_COMMON_DIR` before executing `git --literal-pathspecs`.
- **Metadata-only diffing**: Collects `--name-status -z`, `--numstat -z`, `--raw -z`, and `git ls-files --others --exclude-standard -z` (excluding `.verity/`, `.septum/`, `.strata/`), avoiding `--unified` patch buffering.
- **Bounds**: `MAX_GIT_STDOUT_BYTES = 32 MiB`, `MAX_HASHED_FILE_BYTES = 5 MiB`, `GIT_TIMEOUT_MS = 15,000 ms` (15 seconds).

## Exclusive Workspace Engine Locks

Implemented in `src/core/lock.ts`:

- Shared SQLite index access (`septum`, `strata`) and ledger updates (`ledger`) serialize via `.verity/locks/<engine>.lock`.
- Locks are created atomically with `open(..., 'wx', 0o600)` containing `{ pid, engine, acquired_at }`.
- **Stale lock recovery**: A lock is broken automatically if its owning PID is dead (`process.kill(pid, 0)` returns non-existent) or its mtime age exceeds `DEFAULT_STALE_MS = 180,000 ms` (3 minutes); empty/corrupt locks have a `CORRUPT_LOCK_GRACE_MS = 2,000 ms` grace period.
- **Fail-closed timeout**: Waiting longer than `DEFAULT_LOCK_TIMEOUT_MS = 65,000 ms` throws `EngineLockTimeoutError`, which maps the adapter layer to `UNKNOWN` (`ENGINE_LOCK_TIMEOUT`) and escalates the gate to `BLOCK`.

## Bounded Subprocesses & Secret Redaction

Implemented in `src/core/verification/process.ts`:

- `spawnBoundedProcess` runs commands with `stdin: 'ignore'`, bounded `stdout`/`stderr` capture (default `16,384` bytes per stream), a `250 ms` stream-drain timeout, and `SIGTERM` followed by a `5,000 ms` grace period before `SIGKILL`.
- **`redactKnownSecrets` & `safeCommand`**: Automatically masks values of environment variables matching sensitive patterns (`secret`, `token`, `password`, `passwd`, `credential`, `private_key`, `authorization`, `auth`, `dsn`, `database_url`) of length $\ge 4$, as well as sensitive CLI flags (`--token`, `--api-key`, `--password`, etc.) with `[REDACTED]`.
- **JUnit XML bounds**: `MAX_JUNIT_BYTES = 5,000,000` (5 MiB), rejects `<!DOCTYPE` and `<!ENTITY` declarations (XXE prevention), and caps reported failed test cases at `25` (`junit_failed_cases_truncated`).

## Telemetry Log Budgets & Observability

Implemented in `src/core/telemetry/telemetry.ts`:

- Events are written as JSONL to `.verity/verity.log` (when `.verity/` exists, otherwise `~/.verity/verity.log`, overridable via `VERITY_LOG_PATH`).
- **Log size & rotation**: `MAX_LOG_SIZE_BYTES = 2 MiB` (rotates to `verity.log.1` with `0o600` file mode and `0o700` directory mode); individual events are capped at `MAX_EVENT_BYTES = 4,096` bytes.
- **Alerts on `stderr`**:
  - `BLOAT_WARN` when `response_bytes >= 16 KiB` (`BLOAT_BYTE_THRESHOLD = 16,384`).
  - `SLOW_WARN` on tool calls when `duration_ms >= 1,500 ms` (`SLOW_EXECUTION_THRESHOLD_MS = 1500`).
  - `ERROR` when `status === 'error'`.
- **`verity stats`**: Aggregates Verity tool/hook metrics, `.verity/runs/` verdicts, and sibling MCP telemetry (`strata`, `septum`, `spector`, `openapi-mcp`).
