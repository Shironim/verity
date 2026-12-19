import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { AgentTarget } from './types';

export type GitHookStatus = 'installed' | 'already_installed' | 'preserved_user_hook' | 'skipped_no_git';

export interface HooksScaffoldResult {
  configuredPaths: string[];
  skippedMalformed: string[];
  gitHookStatus: GitHookStatus;
}

const VERITY_PRE_COMMIT_MARKER = '# verity-managed: verify-gate pre-commit';
const VERITY_OPENCODE_MARKER = '// managed-marker: opencode-v2 verity-guard';

function assertSafeTarget(targetPath: string): void {
  try {
    if (lstatSync(targetPath).isSymbolicLink()) {
      throw new Error(`Hook target must not be a symlink: ${targetPath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

function ensureDir(dirPath: string): void {
  assertSafeTarget(dirPath);
  if (!existsSync(dirPath)) {
    mkdirSync(dirPath, { recursive: true });
  }
}

function readJsonObject(filePath: string): { status: 'missing' } | { status: 'valid'; data: Record<string, unknown> } | { status: 'malformed' } {
  if (!existsSync(filePath)) return { status: 'missing' };
  assertSafeTarget(filePath);
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { status: 'malformed' };
    return { status: 'valid', data: parsed as Record<string, unknown> };
  } catch {
    return { status: 'malformed' };
  }
}

function writeHookScript(scriptPath: string, content: string): void {
  assertSafeTarget(scriptPath);
  ensureDir(dirname(scriptPath));
  writeFileSync(scriptPath, content, 'utf8');
  if (process.platform !== 'win32') {
    chmodSync(scriptPath, 0o755);
  }
}

function buildHookRunnerScript(subcommand: 'pre-edit' | 'verify-gate', modeFlag?: '--claude' | '--codex'): string {
  const flagPart = modeFlag ? ` ${modeFlag}` : '';
  return `#!/usr/bin/env sh
set -eu
ROOT="\${CLAUDE_PROJECT_DIR:-\$(git rev-parse --show-toplevel 2>/dev/null || pwd -P)}"
case "$ROOT" in
  */.claude|*/.codex|*/.agents|*/.opencode) ROOT="$(dirname "$ROOT")" ;;
esac
if command -v verity >/dev/null 2>&1; then
  exec verity hook ${subcommand}${flagPart} --root "$ROOT"
fi
if [ -x "$HOME/.local/bin/verity" ]; then
  exec "$HOME/.local/bin/verity" hook ${subcommand}${flagPart} --root "$ROOT"
fi
exit 0
`;
}

function scaffoldAntigravityHooks(rootDir: string, result: HooksScaffoldResult): void {
  const preEditScriptRel = '.agents/hooks/verity-pre-edit.sh';
  const gateScriptRel = '.agents/hooks/verity-gate.sh';
  writeHookScript(join(rootDir, preEditScriptRel), buildHookRunnerScript('pre-edit'));
  writeHookScript(join(rootDir, gateScriptRel), buildHookRunnerScript('verify-gate'));

  const hooksPath = join(rootDir, '.agents/hooks.json');
  const parsed = readJsonObject(hooksPath);
  if (parsed.status === 'malformed') {
    result.skippedMalformed.push('.agents/hooks.json');
    return;
  }

  const rootObj = parsed.status === 'valid' ? parsed.data : {};
  const existingNs =
    rootObj['verity-guard'] && typeof rootObj['verity-guard'] === 'object' && !Array.isArray(rootObj['verity-guard'])
      ? (rootObj['verity-guard'] as Record<string, unknown>)
      : null;

  const preToolUse = Array.isArray(existingNs?.PreToolUse) ? [...(existingNs!.PreToolUse as unknown[])] : [];
  let modified = false;
  if (!hasCommandHook(preToolUse, 'verity-pre-edit.sh')) {
    preToolUse.push({
      matcher: 'write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content',
      hooks: [{ type: 'command', command: './hooks/verity-pre-edit.sh', timeout: 10 }],
    });
    modified = true;
  }
  if (!hasCommandHook(preToolUse, 'verity-gate.sh')) {
    preToolUse.push({
      matcher: 'run_command',
      hooks: [{ type: 'command', command: './hooks/verity-gate.sh', timeout: 10 }],
    });
    modified = true;
  }

  if (modified || parsed.status === 'missing' || !existingNs) {
    rootObj['verity-guard'] = { enabled: true, PreToolUse: preToolUse };
    ensureDir(dirname(hooksPath));
    writeFileSync(hooksPath, `${JSON.stringify(rootObj, null, 2)}\n`, 'utf8');
    result.configuredPaths.push('.agents/hooks.json');
  }
}

function hasCommandHook(entries: unknown[], substring: string): boolean {
  return entries.some((entry) => JSON.stringify(entry).includes(substring));
}

function scaffoldClaudeHooks(rootDir: string, result: HooksScaffoldResult): void {
  const preEditScriptRel = '.claude/hooks/verity-pre-edit.sh';
  const gateScriptRel = '.claude/hooks/verity-gate.sh';
  writeHookScript(join(rootDir, preEditScriptRel), buildHookRunnerScript('pre-edit', '--claude'));
  writeHookScript(join(rootDir, gateScriptRel), buildHookRunnerScript('verify-gate', '--claude'));

  const settingsPath = join(rootDir, '.claude/settings.json');
  const parsed = readJsonObject(settingsPath);
  if (parsed.status === 'malformed') {
    result.skippedMalformed.push('.claude/settings.json');
    return;
  }

  const settings = parsed.status === 'valid' ? parsed.data : {};
  const hooks = (settings.hooks && typeof settings.hooks === 'object' && !Array.isArray(settings.hooks))
    ? (settings.hooks as Record<string, unknown>)
    : {};
  const preToolUse = Array.isArray(hooks.PreToolUse) ? [...(hooks.PreToolUse as unknown[])] : [];
  const stopHooks = Array.isArray(hooks.Stop) ? [...(hooks.Stop as unknown[])] : [];

  let modified = false;
  if (!hasCommandHook(preToolUse, 'verity-pre-edit.sh')) {
    preToolUse.push({
      matcher: 'Write|Edit|MultiEdit|NotebookEdit',
      hooks: [{ type: 'command', command: './.claude/hooks/verity-pre-edit.sh' }],
    });
    modified = true;
  }
  if (!hasCommandHook(preToolUse, 'verity-gate.sh')) {
    preToolUse.push({
      matcher: 'Bash',
      hooks: [{ type: 'command', command: './.claude/hooks/verity-gate.sh' }],
    });
    modified = true;
  }
  if (!hasCommandHook(stopHooks, 'verity-gate.sh')) {
    stopHooks.push({
      hooks: [{ type: 'command', command: './.claude/hooks/verity-gate.sh' }],
    });
    modified = true;
  }

  if (modified || parsed.status === 'missing') {
    hooks.PreToolUse = preToolUse;
    hooks.Stop = stopHooks;
    settings.hooks = hooks;
    ensureDir(dirname(settingsPath));
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
    result.configuredPaths.push('.claude/settings.json');
  }
}

function scaffoldCodexHooks(rootDir: string, result: HooksScaffoldResult): void {
  const preEditScriptRel = '.codex/hooks/verity-pre-edit.sh';
  const gateScriptRel = '.codex/hooks/verity-gate.sh';
  writeHookScript(join(rootDir, preEditScriptRel), buildHookRunnerScript('pre-edit', '--codex'));
  writeHookScript(join(rootDir, gateScriptRel), buildHookRunnerScript('verify-gate', '--codex'));

  const hooksPath = join(rootDir, '.codex/hooks.json');
  const parsed = readJsonObject(hooksPath);
  if (parsed.status === 'malformed') {
    result.skippedMalformed.push('.codex/hooks.json');
    return;
  }

  const rootObj = parsed.status === 'valid' ? parsed.data : {};
  const hooks = (rootObj.hooks && typeof rootObj.hooks === 'object' && !Array.isArray(rootObj.hooks))
    ? (rootObj.hooks as Record<string, unknown>)
    : {};
  const preToolUse = Array.isArray(hooks.PreToolUse) ? [...(hooks.PreToolUse as unknown[])] : [];

  let modified = false;
  if (!hasCommandHook(preToolUse, 'verity-pre-edit.sh')) {
    preToolUse.push({
      matcher: 'apply_patch',
      hooks: [{ type: 'command', command: './.codex/hooks/verity-pre-edit.sh' }],
    });
    modified = true;
  }
  if (!hasCommandHook(preToolUse, 'verity-gate.sh')) {
    preToolUse.push({
      matcher: 'Bash',
      hooks: [{ type: 'command', command: './.codex/hooks/verity-gate.sh' }],
    });
    modified = true;
  }

  if (modified || parsed.status === 'missing') {
    hooks.PreToolUse = preToolUse;
    rootObj.hooks = hooks;
    ensureDir(dirname(hooksPath));
    writeFileSync(hooksPath, `${JSON.stringify(rootObj, null, 2)}\n`, 'utf8');
    result.configuredPaths.push('.codex/hooks.json');
  }
}

function scaffoldOpenCodePlugin(rootDir: string, result: HooksScaffoldResult): void {
  const legacySingularPath = join(rootDir, '.opencode/plugin/verity-guard.ts');
  try {
    const legacyText = readFileSync(legacySingularPath, 'utf8');
    if (legacyText.includes(VERITY_OPENCODE_MARKER) || legacyText.includes('verity-guard')) {
      rmSync(legacySingularPath, { force: true });
    }
  } catch {
    // Best-effort cleanup (ENOENT or unreadable)
  }

  const pluginPath = join(rootDir, '.opencode/plugins/verity-guard.ts');
  assertSafeTarget(pluginPath);
  try {
    const existing = readFileSync(pluginPath, 'utf8');
    if (existing.includes(VERITY_OPENCODE_MARKER)) return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  const content = `${VERITY_OPENCODE_MARKER}
import { spawnSync } from 'node:child_process';

interface OpenCodeHookEvent {
  tool?: unknown;
  input?: unknown;
  args?: unknown;
}

interface OpenCodeHookContext {
  tool?: {
    hook?: (event: string, handler: (s: OpenCodeHookEvent) => Promise<void>) => void;
  };
}

export default function verityGuardPlugin() {
  return {
    id: 'verity-guard',
    setup(ctx: OpenCodeHookContext) {
      ctx?.tool?.hook?.('execute.before', async (s: OpenCodeHookEvent) => {
        const toolName = String(s?.tool ?? '').toLowerCase();
        const input = s?.input ?? s?.args ?? {};
        const payload = JSON.stringify({ tool_name: toolName, tool_input: input, cwd: process.cwd() });
        if (toolName === 'edit' || toolName === 'write' || toolName === 'multiedit') {
          const res = spawnSync('verity', ['hook', 'pre-edit', '--opencode'], { input: payload, encoding: 'utf8' });
          if (res.stderr) console.error(res.stderr.trim());
          return;
        }
        if (toolName === 'bash' || toolName === 'shell') {
          const res = spawnSync('verity', ['hook', 'verify-gate', '--opencode'], { input: payload, encoding: 'utf8' });
          if (res.status && res.status !== 0) {
            throw new Error((res.stderr || 'Verity verify-gate blocked commit until verity_verify passes.').trim());
          }
        }
      });
    },
  };
}
`;
  ensureDir(dirname(pluginPath));
  writeFileSync(pluginPath, content, 'utf8');
  result.configuredPaths.push('.opencode/plugins/verity-guard.ts');
}

/**
 * Resolves the effective Git hooks directory for regular repos, custom core.hooksPath
 * (e.g. Husky), linked worktrees, and submodules (where `.git` is a file containing `gitdir: <path>`).
 */
export function resolveGitHooksDir(rootDir: string): string | null {
  const dotGit = join(rootDir, '.git');
  if (!existsSync(dotGit)) return null;
  try {
    const rawHooksPath = execFileSync('git', ['rev-parse', '--git-path', 'hooks'], {
      cwd: rootDir,
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (rawHooksPath) {
      return resolve(rootDir, rawHooksPath);
    }
  } catch {
    // Git CLI unavailable or not a valid git worktree; fall back to filesystem inspection.
  }
  try {
    const stat = lstatSync(dotGit);
    if (stat.isDirectory()) {
      return join(dotGit, 'hooks');
    }
    if (stat.isFile()) {
      const content = readFileSync(dotGit, 'utf8');
      const match = /^gitdir:\s*(.+)$/m.exec(content);
      if (!match) return null;
      const gitDir = resolve(rootDir, match[1]!.trim());
      const commonDirFile = join(gitDir, 'commondir');
      if (existsSync(commonDirFile)) {
        const commonRel = readFileSync(commonDirFile, 'utf8').trim();
        if (commonRel) {
          return join(resolve(gitDir, commonRel), 'hooks');
        }
      }
      return join(gitDir, 'hooks');
    }
  } catch {
    return null;
  }
  return null;
}

function buildVerityPreCommitBlock(): string {
  return `${VERITY_PRE_COMMIT_MARKER}
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd -P)"
if command -v verity >/dev/null 2>&1; then
  verity hook verify-gate --git --root "$ROOT" || exit $?
elif [ -x "$HOME/.local/bin/verity" ]; then
  "$HOME/.local/bin/verity" hook verify-gate --git --root "$ROOT" || exit $?
fi`;
}

function isSeptumManagedHook(content: string): boolean {
  return (
    content.includes('Septum deterministic boundary pre-commit hook') ||
    content.includes('septum check --staged') ||
    content.includes('bun run ./bin/septum.ts check --staged')
  );
}

function isHuskyHooksDir(rootDir: string, hooksDir: string): boolean {
  const huskyDir = resolve(rootDir, '.husky');
  const resolvedHooksDir = resolve(hooksDir);
  return (
    existsSync(huskyDir) &&
    (resolvedHooksDir === huskyDir || resolvedHooksDir.startsWith(`${huskyDir}/`) || resolvedHooksDir.startsWith(`${huskyDir}\\`))
  );
}

function installGitPreCommitHook(rootDir: string): GitHookStatus {
  const hooksDir = resolveGitHooksDir(rootDir);
  if (!hooksDir) return 'skipped_no_git';

  ensureDir(hooksDir);
  const hookPath = join(hooksDir, 'pre-commit');
  assertSafeTarget(hookPath);

  const block = buildVerityPreCommitBlock();
  const script = `#!/usr/bin/env sh
set -eu
${block}
`;

  if (existsSync(hookPath)) {
    const existing = readFileSync(hookPath, 'utf8');
    if (existing.includes(VERITY_PRE_COMMIT_MARKER) || existing.includes('verity hook verify-gate')) {
      return 'already_installed';
    }
    if (isSeptumManagedHook(existing) || isHuskyHooksDir(rootDir, hooksDir)) {
      const lines = existing.split('\n');
      let lastNonEmptyIdx = -1;
      for (let i = lines.length - 1; i >= 0; i--) {
        const trimmed = lines[i]!.trim();
        if (trimmed && !trimmed.startsWith('#')) {
          lastNonEmptyIdx = i;
          break;
        }
      }
      const terminalLine = lastNonEmptyIdx >= 0 ? lines[lastNonEmptyIdx]!.trim() : '';
      if (/^(?:exec|exit)(?:\s|$)/.test(terminalLine)) {
        const before = lines.slice(0, lastNonEmptyIdx).join('\n');
        const after = lines.slice(lastNonEmptyIdx).join('\n');
        const prefix = before ? `${before}\n\n` : '';
        writeHookScript(hookPath, `${prefix}${block}\n\n${after}${after.endsWith('\n') ? '' : '\n'}`);
      } else {
        const separator = existing.endsWith('\n') ? '\n' : '\n\n';
        writeHookScript(hookPath, `${existing}${separator}${block}\n`);
      }
      return 'installed';
    }
    return 'preserved_user_hook';
  }

  writeHookScript(hookPath, script);
  return 'installed';
}

export function scaffoldVerityHooks(rootDir: string, agents: AgentTarget[]): HooksScaffoldResult {
  const result: HooksScaffoldResult = {
    configuredPaths: [],
    skippedMalformed: [],
    gitHookStatus: installGitPreCommitHook(rootDir),
  };

  if (agents.includes('antigravity')) {
    scaffoldAntigravityHooks(rootDir, result);
  }
  if (agents.includes('claude-code')) {
    scaffoldClaudeHooks(rootDir, result);
  }
  if (agents.includes('codex')) {
    scaffoldCodexHooks(rootDir, result);
  }
  if (agents.includes('opencode')) {
    scaffoldOpenCodePlugin(rootDir, result);
  }

  return result;
}
