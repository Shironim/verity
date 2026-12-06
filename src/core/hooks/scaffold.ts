import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AgentTarget } from '../init';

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
  if (existsSync(legacySingularPath)) {
    try {
      const legacyText = readFileSync(legacySingularPath, 'utf8');
      if (legacyText.includes(VERITY_OPENCODE_MARKER) || legacyText.includes('verity-guard')) {
        rmSync(legacySingularPath, { force: true });
      }
    } catch {
      // Best-effort cleanup
    }
  }

  const pluginPath = join(rootDir, '.opencode/plugins/verity-guard.ts');
  assertSafeTarget(pluginPath);
  if (existsSync(pluginPath)) {
    const existing = readFileSync(pluginPath, 'utf8');
    if (existing.includes(VERITY_OPENCODE_MARKER)) return;
  }

  const content = `${VERITY_OPENCODE_MARKER}
import { spawnSync } from 'node:child_process';

export default function verityGuardPlugin() {
  return {
    id: 'verity-guard',
    setup(ctx: any) {
      ctx?.tool?.hook?.('execute.before', async (s: any) => {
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

function installGitPreCommitHook(rootDir: string): GitHookStatus {
  const gitDir = join(rootDir, '.git');
  if (!existsSync(gitDir)) return 'skipped_no_git';
  try {
    if (!lstatSync(gitDir).isDirectory()) return 'skipped_no_git';
  } catch {
    return 'skipped_no_git';
  }

  const hookPath = join(gitDir, 'hooks', 'pre-commit');
  assertSafeTarget(hookPath);

  const script = `#!/usr/bin/env sh
${VERITY_PRE_COMMIT_MARKER}
set -eu
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd -P)"
if command -v verity >/dev/null 2>&1; then
  exec verity hook verify-gate --git --root "$ROOT"
fi
if [ -x "$HOME/.local/bin/verity" ]; then
  exec "$HOME/.local/bin/verity" hook verify-gate --git --root "$ROOT"
fi
exit 0
`;

  if (existsSync(hookPath)) {
    const existing = readFileSync(hookPath, 'utf8');
    if (existing.includes(VERITY_PRE_COMMIT_MARKER) || existing.includes('verity hook verify-gate')) {
      return 'already_installed';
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
