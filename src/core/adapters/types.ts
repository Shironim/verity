import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { GitDiffSnapshot } from '../git-diff';
import type { VerificationConfig } from '../verification/types';

export type EngineId = 'septum' | 'strata' | 'openapi' | 'spector' | 'checks' | 'junit';
export type LayerStatus = 'PASS' | 'FAIL' | 'WARN' | 'SKIPPED' | 'UNKNOWN';

export interface DriftFinding {
  id: string;
  engine: EngineId | 'correlator' | 'invariants';
  severity: 'blocking' | 'warning' | 'info';
  code: string;
  title: string;
  file?: string;
  line?: number;
  related_files?: string[];
  detail: string;
  remediation?: string;
}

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
  source_symbol?: string;
  backend_target_hint?: string;
}

export interface EndpointChangeRef {
  method: string;
  path: string;
  change_code: string;
  breaking: boolean;
  detail: string;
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
  signal?: AbortSignal;
}

export interface VerifierAdapter {
  readonly id: EngineId;
  shouldRun(diff: GitDiffSnapshot, config?: VerificationConfig): boolean;
  execute(ctx: AdapterExecutionContext): Promise<LayerResult>;
}

export function resolveWorkspaceBinary(candidates: string[], cwd: string): string | undefined {
  for (const candidate of candidates) {
    if (!candidate.trim()) continue;
    const localBin = resolve(cwd, 'node_modules/.bin', candidate);
    if (existsSync(localBin)) return localBin;
    const found = Bun.which(candidate);
    if (found) return found;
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

export function hasFileUnder(rootDir: string, relPath: string): boolean {
  return existsSync(join(rootDir, relPath));
}
