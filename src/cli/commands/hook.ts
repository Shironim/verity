import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { evaluatePreEditHook, evaluateVerifyGateHook } from '../../core/hooks/verify-gate';
import { collectGitDiff } from '../../core/foundation/git-diff';
import { VerityTelemetry } from '../../core/telemetry/telemetry';

export type HookMode = 'claude' | 'codex' | 'opencode' | 'git' | 'generic';

export interface HookToolPayloadFields {
  file_path?: string;
  path?: string;
  filePath?: string;
  file?: string;
  target_file?: string;
  TargetFile?: string;
  Path?: string;
  AbsolutePath?: string;
  command?: string;
  cmd?: string;
  CommandLine?: string;
}

export interface HookPayload {
  hook_event_name?: string;
  stop_hook_active?: boolean;
  tool_name?: string;
  cwd?: string;
  file_path?: string;
  path?: string;
  filePath?: string;
  tool_input?: HookToolPayloadFields;
  toolCall?: {
    name?: string;
    args?: HookToolPayloadFields;
  };
}

const GIT_MUTATION_CMD_RE = /(?:^|[;&|]\s*|\s)git\s+(?:-[Cc]\s+\S+\s+)*(?:commit|merge|push)\b/;
const GIT_COMMIT_CMD_RE = /(?:^|[;&|]\s*|\s)git\s+(?:-[Cc]\s+\S+\s+)*commit\b/;
const GIT_MERGE_OR_PUSH_RE = /(?:^|[;&|]\s*|\s)git\s+(?:-[Cc]\s+\S+\s+)*(?:merge|push)\b/;

export function isGitGateCommand(commandText: string): boolean {
  return GIT_MUTATION_CMD_RE.test(commandText);
}

export function isGitStagedCommitCommand(commandText: string): boolean {
  const unquoted = commandText.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
  if (!GIT_COMMIT_CMD_RE.test(unquoted)) return false;
  if (GIT_MERGE_OR_PUSH_RE.test(unquoted)) return false;
  if (/(?:^|\s)--all(?:\s|$)/.test(unquoted)) return false;
  if (/(?:^|\s)-[a-zA-Z]*a[a-zA-Z]*(?:\s|$)/.test(unquoted)) return false;
  return true;
}

export function extractTargetPathFromPayload(payload: HookPayload): string | undefined {
  const candidates: Array<HookToolPayloadFields | undefined> = [
    payload.tool_input,
    payload.toolCall?.args,
    payload,
  ];
  for (const input of candidates) {
    if (!input) continue;
    const direct =
      input.file_path ??
      input.path ??
      input.filePath ??
      input.file ??
      input.target_file ??
      input.TargetFile ??
      input.Path ??
      input.AbsolutePath;
    if (typeof direct === 'string' && direct.trim()) return direct.trim();
    const cmd = input.command ?? input.cmd ?? input.CommandLine;
    if (typeof cmd === 'string') {
      const patchMatch = cmd.match(/^\*{3}\s+(?:Update|Add|Delete)\s+File:\s+([^\r\n]+)/m);
      if (patchMatch?.[1]?.trim()) return patchMatch[1].trim();
    }
  }
  return undefined;
}

export function extractCommandTextFromPayload(payload: HookPayload): string | undefined {
  const candidates: Array<HookToolPayloadFields | undefined> = [payload.tool_input, payload.toolCall?.args];
  for (const input of candidates) {
    const cmd = input?.command ?? input?.cmd ?? input?.CommandLine;
    if (typeof cmd === 'string' && cmd.trim()) return cmd;
  }
  return undefined;
}

export function resolveHookWorkspaceRoot(explicitRoot?: string, payloadCwd?: string): string {
  const start = resolve(explicitRoot || payloadCwd || process.cwd());
  let current = start;
  while (true) {
    if (existsSync(resolve(current, '.verity')) || existsSync(resolve(current, '.git'))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) return start;
    current = parent;
  }
}

export function readHookStdinPayload(): HookPayload {
  if (process.stdin.isTTY) return {};
  try {
    const raw = readFileSync(0, 'utf8').trim();
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as HookPayload)
      : {};
  } catch {
    return {};
  }
}

export async function runHookCommand(options: {
  subcommand: string;
  mode: HookMode;
  rootDir?: string;
  file?: string;
  staged?: boolean;
  payload?: HookPayload;
}): Promise<number> {
  const payload = options.payload ?? readHookStdinPayload();
  const workspaceRoot = resolveHookWorkspaceRoot(options.rootDir, payload.cwd);

  if (options.subcommand === 'pre-edit') {
    const startedMs = Date.now();
    const targetPath = options.file ?? extractTargetPathFromPayload(payload);
    let matchedCount = 0;
    let decision: 'allow' | 'warn' = 'allow';
    try {
      const res = await evaluatePreEditHook({ rootDir: workspaceRoot, targetPath });
      matchedCount = res.matched_invariants.length;
      if (res.context_message) {
        decision = 'warn';
        if (options.mode === 'claude') {
          console.log(JSON.stringify({
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              additionalContext: res.context_message,
            },
          }));
        } else {
          console.error(res.context_message);
        }
      }
    } catch {
      // Pre-edit hook is strictly non-blocking.
    }
    VerityTelemetry.recordHookEvaluation({
      subcommand: 'pre-edit',
      mode: options.mode,
      durationMs: Date.now() - startedMs,
      decision,
      workspaceRoot,
      matchedInvariants: matchedCount,
    });
    return 0;
  }

  if (options.subcommand === 'verify-gate') {
    const toolName = (payload.tool_name ?? payload.toolCall?.name ?? '').toLowerCase();
    const isBashTool = toolName === 'bash' || toolName === 'exec_command' || toolName === 'run_command';
    const commandText = extractCommandTextFromPayload(payload);
    if (options.mode !== 'git' && payload.hook_event_name !== 'Stop' && (isBashTool || typeof commandText === 'string')) {
      if (!commandText || !isGitGateCommand(commandText)) {
        return 0;
      }
    }

    if (!existsSync(resolve(workspaceRoot, '.git'))) {
      return 0;
    }

    const startedMs = Date.now();
    let stagedOnly = options.mode === 'git' || Boolean(options.staged);
    if (!stagedOnly && typeof commandText === 'string' && isGitStagedCommitCommand(commandText)) {
      try {
        const stagedDiff = await collectGitDiff(workspaceRoot, 'HEAD', 'staged');
        if (stagedDiff.changed_files.length > 0) {
          stagedOnly = true;
        }
      } catch {
        // Fall back to working-tree verification when staged diff inspection fails.
      }
    }
    const res = await evaluateVerifyGateHook({
      rootDir: workspaceRoot,
      stagedOnly,
      stopHookActive: Boolean(payload.stop_hook_active),
    });

    VerityTelemetry.recordHookEvaluation({
      subcommand: 'verify-gate',
      mode: options.mode,
      durationMs: Date.now() - startedMs,
      decision: res.decision === 'allow' ? 'allow' : res.decision === 'allow_with_warning' ? 'warn' : 'block',
      workspaceRoot,
      code: res.code,
      stagedOnly,
    });

    if (res.decision === 'allow') {
      return 0;
    }

    if (res.decision === 'allow_with_warning') {
      console.error(res.message);
      return 0;
    }

    if (options.mode === 'claude' && payload.hook_event_name === 'Stop') {
      console.log(JSON.stringify({
        decision: 'block',
        reason: res.message,
      }));
      return 0;
    }

    console.error(`[verity hook] ${res.message}`);
    return options.mode === 'git' ? 1 : 2;
  }

  console.error(`Unknown hook subcommand '${options.subcommand}'. Expected: pre-edit | verify-gate.`);
  return 1;
}
