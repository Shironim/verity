import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { GitDiffSnapshot } from '../foundation/git-diff';
import type { AssessmentReasonCode } from '../foundation/results';
import type { VerificationConfig } from '../foundation/types';

export type EngineId = 'septum' | 'strata' | 'openapi' | 'spector' | 'checks' | 'junit' | 'integrity';
export type LayerStatus = 'PASS' | 'FAIL' | 'WARN' | 'SKIPPED' | 'UNKNOWN';

export interface DriftFinding {
  id: string;
  engine: EngineId | 'correlator' | 'invariants';
  severity: 'blocking' | 'warning' | 'info';
  code: AssessmentReasonCode;
  title: string;
  file?: string;
  line?: number;
  related_files?: string[];
  detail: string;
  remediation?: string;
}

export const UNMAPPED_UI_ROUTE_PLACEHOLDER = '<dev-route-for-changed-ui>';

export interface UiVerificationTarget {
  route: string;
  source_files: string[];
  suggested_checks: Array<'spector_diagnose' | 'spector_capture_screenshot' | 'spector_picker_verify'>;
  reason: string;
}

export interface ConsumerImpactRef {
  source_file: string;
  consumer_file: string;
  kind: string;
  symbol?: string;
  omission?: string;
}

export interface ClonePairRef {
  kind: 'duplicate_candidate' | 'template_clone';
  file_a: string;
  file_b: string;
  symbol_a?: string;
  symbol_b?: string;
  similarity?: number;
}

export interface OutboundFlowRef {
  file: string;
  method?: string;
  url: string;
  raw_url?: string;
  resolution_status?: string;
  source_ref?: string;
  source_symbol?: string;
  backend_target_hint?: string;
}

export interface EndpointChangeRef {
  method: string;
  path: string;
  change_code: string;
  breaking: boolean;
  detail: string;
  spec_file?: string;
  server_urls?: string[];
}

export interface LayerResult {
  engine: EngineId;
  status: LayerStatus;
  duration_ms: number;
  findings: DriftFinding[];
  limitations: string[];
  metadata?: Record<string, unknown>;
}

export interface CommandInvocationResult {
  exit_code: number | null;
  stdout: string;
  stderr: string;
  timed_out?: boolean;
}

export interface McpToolCallResult {
  isError?: boolean;
  text: string;
}

export interface McpSession {
  callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult>;
}

export interface AdapterRuntime {
  readonly supportsInProcess?: boolean;
  runCommand(
    command: string,
    args: string[],
    options: { cwd: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<CommandInvocationResult>;
  withMcpSession<T>(
    command: string,
    args: string[],
    options: { cwd: string; timeoutMs?: number; signal?: AbortSignal },
    fn: (session: McpSession) => Promise<T>,
  ): Promise<T>;
  resolveBinary(candidates: string[], cwd: string): string | undefined;
}

export interface AdapterExecutionContext {
  diff: GitDiffSnapshot;
  config?: VerificationConfig;
  runtime: AdapterRuntime;
  mode?: 'verify' | 'plan';
  signal?: AbortSignal;
  traceId?: string;
}

export interface VerifierAdapter {
  readonly id: EngineId;
  shouldRun(diff: GitDiffSnapshot, config?: VerificationConfig): boolean;
  execute(ctx: AdapterExecutionContext): Promise<LayerResult>;
}

const HIGH_BLAST_RADIUS_RE = /(?:^|\/)(?:packages|libs|shared|common|core|domain|services|api|stores?|composables?|hooks?|sdk|contracts?|schemas?)\//i;
const MEDIUM_BLAST_RADIUS_RE = /(?:^|\/)(?:pages|routes|app|controllers?|handlers?|middleware|server|layouts?)\//i;

/**
 * Orders candidate files so high-blast-radius modules (shared packages, services, APIs,
 * stores, routes) are inspected before leaf UI/styling files if a diff exceeds `max_files`.
 */
export function prioritizeFilesByBlastRadius(files: string[]): string[] {
  const rank = (p: string): number => {
    if (HIGH_BLAST_RADIUS_RE.test(p)) return 0;
    if (MEDIUM_BLAST_RADIUS_RE.test(p)) return 1;
    return 2;
  };
  return [...files].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

export function resolveWorkspaceBinary(
  candidates: string[],
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const isWin = platform === 'win32';
  const home = homedir();
  const fallbackDirs = isWin
    ? [
        join(home, '.local', 'bin'),
        join(home, '.bun', 'bin'),
        ...(process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, 'bin')] : []),
      ]
    : [
        join(home, '.local', 'bin'),
        join(home, '.bun', 'bin'),
        '/usr/local/bin',
      ];

  for (const candidate of candidates) {
    const name = candidate.trim();
    if (!name) continue;

    // 1. Local workspace node_modules/.bin (including Windows .cmd/.exe wrappers)
    const localNames = isWin ? [`${name}.exe`, `${name}.cmd`, name] : [name];
    for (const localName of localNames) {
      const localBin = resolve(cwd, 'node_modules/.bin', localName);
      if (existsSync(localBin)) return localBin;
    }

    // 2. Active OS PATH via Bun.which (handles .exe/.cmd/.bat on Windows automatically)
    const found = Bun.which(name);
    if (found) return found;

    // 3. Standard standalone installer locations (e.g. install.sh / install.ps1 before shell PATH reload)
    const standaloneNames = isWin ? [`${name}.exe`, `${name}.cmd`, name] : [name];
    for (const dir of fallbackDirs) {
      for (const binName of standaloneNames) {
        const candidatePath = join(dir, binName);
        if (existsSync(candidatePath)) return candidatePath;
      }
    }
  }
  return undefined;
}

export function isSqliteBusyMessage(text: string): boolean {
  return /SQLITE_BUSY|database is locked/i.test(text);
}

export function extractJsonFromMcpText(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) throw new Error('Empty MCP response payload.');
  try {
    return JSON.parse(trimmed);
  } catch {
    // Some MCP tools wrap JSON in a single fenced block or prepend status text.
    const fenced = trimmed.match(/```json\s*([\s\S]*?)```/i)?.[1];
    if (fenced) return JSON.parse(fenced);
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    }
    throw new Error('MCP response did not contain valid JSON.');
  }
}

export function parseCustomCommand(configured: string[] | undefined, defaultCmd: string): { command: string; prefixArgs: string[] } {
  if (configured && configured.length > 0) {
    return { command: configured[0]!, prefixArgs: configured.slice(1) };
  }
  return { command: defaultCmd, prefixArgs: [] };
}

export function resolveAdapterCommand(
  configured: string[] | undefined,
  candidates: string[],
  cwd: string,
  runtime: AdapterRuntime,
): { bin: string; prefixArgs: string[] } | undefined {
  if (configured && configured.length > 0) {
    const parsed = parseCustomCommand(configured, configured[0]!);
    return { bin: parsed.command, prefixArgs: parsed.prefixArgs };
  }
  const bin = runtime.resolveBinary(candidates, cwd);
  return bin ? { bin, prefixArgs: [] } : undefined;
}

export function hasFileUnder(rootDir: string, relPath: string): boolean {
  return existsSync(join(rootDir, relPath));
}

export function mapMcpErrorToLayer(
  engine: EngineId,
  errorText: string,
  startedMs: number,
  limitations: string[],
): LayerResult {
  const busy = isSqliteBusyMessage(errorText);
  return {
    engine,
    status: 'UNKNOWN',
    duration_ms: Date.now() - startedMs,
    findings: [
      {
        id: `${engine}:error`,
        engine,
        severity: 'warning',
        code: busy ? 'ENGINE_INDEX_BUSY' : 'ENGINE_EXECUTION_FAILED',
        title: busy
          ? `${engine} SQLite index is currently locked by another process`
          : `${engine} execution returned an error`,
        detail: errorText.slice(0, 600),
      },
    ],
    limitations,
  };
}

export function mapAdapterFailureToLayer(engine: EngineId, error: unknown, startedMs: number): LayerResult {
  const msg = error instanceof Error ? error.message : String(error);
  const isLockTimeout = error instanceof Error && error.name === 'EngineLockTimeoutError';
  const isTimeout = isLockTimeout || /timed out/i.test(msg);
  const isBusy = isSqliteBusyMessage(msg);
  return {
    engine,
    status: 'UNKNOWN',
    duration_ms: Date.now() - startedMs,
    findings: [
      {
        id: `${engine}:runtime-failure`,
        engine,
        severity: 'warning',
        code: isLockTimeout
          ? 'ENGINE_LOCK_TIMEOUT'
          : isBusy
            ? 'ENGINE_INDEX_BUSY'
            : isTimeout
              ? 'ENGINE_TIMED_OUT'
              : 'ENGINE_EXECUTION_FAILED',
        title: `${engine} adapter failed to complete cleanly`,
        detail: msg.slice(0, 600),
      },
    ],
    limitations: [`${engine}_adapter_incomplete`],
  };
}
