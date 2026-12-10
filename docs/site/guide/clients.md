---
title: Clients & Lifecycle Hooks
description: Scaffold MCP configs, agent skills, and pre-edit / verify-gate hooks across 4 AI coding harnesses and Git.
badge: Guide
---

`verity init` configures your repository with symlink-safe writes: it refreshes managed `SKILL.md` templates and `verity` MCP config entries by default, creates `.verity/invariants.yml` and a starter `.verity/config.json` if absent, appends `.verity/runs/`, `.verity/locks/`, and `.verity/verity.log*` to `.gitignore`, and runs `inspectEngineReadiness` to check all four sibling engines.

## Supported Agent Harnesses

Pass one or more comma-separated targets via `--agent` (defaults to `antigravity`):

```bash
verity init --agent claude-code,codex
```

| Harness (`--agent`) | Skill Path | MCP Config File |
| :--- | :--- | :--- |
| `antigravity` *(default)* | `.agents/skills/use-verity/SKILL.md` | Global IDE/CLI config *(see note below)* |
| `claude-code` | `.claude/skills/use-verity/SKILL.md` | `.mcp.json` |
| `codex` | `.codex/skills/use-verity/SKILL.md` | `.codex/config.toml` |
| `opencode` | `.opencode/skills/use-verity/SKILL.md` | `opencode.json` |

> **Antigravity MCP & Hook registration:** Because Antigravity loads MCP servers and hooks globally, `verity init --agent antigravity` creates `.agents/hooks/verity-pre-edit.sh`, `.agents/hooks/verity-gate.sh`, and `.agents/hooks.json` in the workspace and reminds you to register `"verity": { "command": "verity", "args": ["mcp"] }` in `~/.gemini/antigravity/mcp_config.json` (IDE) or `~/.gemini/antigravity-cli/mcp_config.json` (CLI).

### Generated MCP Config Formats

**JSON harnesses** (`.mcp.json`, Antigravity):

```json
{
  "mcpServers": {
    "verity": {
      "command": "verity",
      "args": ["mcp"]
    }
  }
}
```

**Codex** (`.codex/config.toml`):

```toml
[mcp_servers.verity]
command = "verity"
args = ["mcp"]
```

**OpenCode** (`opencode.json`):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "verity": {
      "type": "local",
      "command": ["verity", "mcp"],
      "enabled": true
    }
  }
}
```

## Lifecycle Hooks (`pre-edit` & `verify-gate`)

When initializing `antigravity`, `claude-code`, `codex`, `opencode`, or any Git repository, `scaffoldVerityHooks` installs $O(1)$ lifecycle guardrails backed by `verity hook`:

| Target | Scaffolded Files | `pre-edit` Trigger | `verify-gate` Trigger |
| :--- | :--- | :--- | :--- |
| **Antigravity** | `.agents/hooks.json`, `.agents/hooks/verity-pre-edit.sh`, `.agents/hooks/verity-gate.sh` | `PreToolUse` on write/edit | `PreToolUse` on `git commit\|merge\|push` |
| **Claude Code** (`--claude`) | `.claude/settings.json`, `.claude/hooks/verity-pre-edit.sh`, `.claude/hooks/verity-gate.sh` | `PreToolUse` on `Write\|Edit\|MultiEdit\|NotebookEdit` | `PreToolUse` on `Bash` (`git commit\|merge\|push`) + `Stop` hook |
| **Codex** (`--codex`) | `.codex/hooks.json`, `.codex/hooks/verity-pre-edit.sh`, `.codex/hooks/verity-gate.sh` | `PreToolUse` on `apply_patch` | `PreToolUse` on `Bash` (`git commit\|merge\|push`) |
| **OpenCode** (`--opencode`) | `.opencode/plugins/verity-guard.ts` | `execute.before` on `edit`, `write`, `multiedit` | `execute.before` on `bash`, `shell` (`git commit\|merge\|push`) |
| **Git** (`--git`) | `.git/hooks/pre-commit` *(preserves existing user hooks)* | — | Runs `verity hook verify-gate --git` on `git commit` |

### How `pre-edit` Works

`verity hook pre-edit` is strictly non-blocking (always exits `0`). It resolves the target file path from `--file` or the hook stdin JSON payload (`tool_input.file_path`, `path`, `target_file`, or `apply_patch` header), checks `.verity/invariants.yml` `exempt_paths`, and injects matched invariant reminders into Claude's `hookSpecificOutput.additionalContext` (or `stderr` on other harnesses).

### How `verify-gate` Works

`verity hook verify-gate` performs an $O(1)$ check without re-running engines:

1. If the diff is empty (`CLEAN_DIFF`) or every changed file matches `exempt_paths` (`EXEMPT_ONLY`), it allows immediately (`exit 0`).
2. Loads the latest run via `.verity/runs/latest.json`. If missing or invalid (`NO_VERIFICATION_RUN`), it blocks.
3. Checks `latest.diff_fingerprint === diff.diff_fingerprint` (`STALE_VERIFICATION_RUN` if drifted).
   - **Git `pre-commit` & `atomic-commit` staged batching (`--git` / `--staged`):** When invoked with `--git`, `--staged`, or when a harness hook intercepts a staged `git commit` command (excluding `-a`/`--all` and `merge`/`push`) while staged changes are non-empty, `verify-gate` inspects the staged tree (`content_fingerprint` check). Note that `verity verify --candidate staged` fails closed (`STAGED_WORKING_TREE_DRIFT`) on working-tree-backed layers (`strata`, `checks`, `junit`) if tracked files have unstaged edits—stage or stash unstaged edits before running staged verification.
4. Enforces `latest.gate.gate`:
   - `ALLOW` (`VERIFIED_ALLOW`) $\rightarrow$ `exit 0`.
   - `BLOCK` (`GATE_BLOCKED`) $\rightarrow$ `exit 1` (`--git`) or `exit 2` (agent hooks), or `{"decision": "block", "reason": "..."}` for Claude `Stop` hooks.
   - **Stop-loop escape (`UNVERIFIED_STOP_LOOP_ESCAPE`):** If a Claude `Stop` hook fires repeatedly (`stop_hook_active: true`) on a repo with zero installed engines (`verification === 'UNVERIFIED'`), `verify-gate` allows with a warning (`exit 0`) to prevent an infinite agent stop loop.
