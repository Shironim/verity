import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';

export type VerityDomainValue = string | number | boolean;

export interface VerityLogEvent {
  timestamp: string;
  server: 'verity';
  event: 'tool_call_completed' | 'tool_call_failed' | 'hook_evaluated';
  tool: string;
  action?: string;
  trace_id?: string;
  duration_ms: number;
  status: 'success' | 'error' | 'allow' | 'block' | 'warn';
  workspace_name: string;
  workspace_id: string;
  metrics?: {
    bytes_out?: number;
    lines_out?: number;
    estimated_tokens?: number;
    response_bytes?: number;
  };
  bloat_alert?: boolean;
  empty_result?: boolean;
  domain?: Record<string, VerityDomainValue>;
  error?: {
    code?: string;
    message: string;
  };
}

export interface SiblingServerSummary {
  server: 'strata' | 'septum' | 'spector' | 'openapi-mcp';
  available: boolean;
  logPath: string;
  calls: number;
  errors: number;
  errorRatePercent: number;
  p50DurationMs: number;
  p95DurationMs: number;
  bloatAlerts: number;
  emptyResults: number;
  totalBytesOut: number;
  contextSavingsPercent: number | null;
  domainSignals?: {
    verifiedTierCalls?: number;
    verifiedContextSavingsPercent?: number | null;
    latestUnresolvedCount?: number;
    latestUnclassifiedCount?: number;
    breakingChangesCaught?: number;
    truncatedByBudgetCount?: number;
    defectsFoundTotal?: number;
  };
}

export interface NorthStarMetricEntry {
  server: 'strata' | 'septum' | 'openapi-mcp' | 'spector' | 'verity';
  metric: string;
  value: number | null;
  unit: '%' | 'ms';
  guardrail: string;
}

export interface VerityEcosystemSummary {
  workspaceRoot: string;
  logPath: string;
  verityTools: {
    totalCalls: number;
    errorCount: number;
    errorRatePercent: number;
    p50DurationMs: number;
    p95DurationMs: number;
    totalBytesOut: number;
    bloatAlertsCount: number;
    toolBreakdown: Record<string, { calls: number; errors: number; p50DurationMs: number; p95DurationMs: number }>;
  };
  verityHooks: {
    totalEvaluations: number;
    preEditCount: number;
    preEditMatchedCount: number;
    verifyGateCount: number;
    verifyGateAllowCount: number;
    verifyGateBlockCount: number;
    verifyGateWarnCount: number;
    codeBreakdown: Record<string, number>;
  };
  verificationLedger: {
    totalRuns: number;
    allowRuns: number;
    blockRuns: number;
    spectorRecordedRuns: number;
    waivedRuns: number;
    blockedThenFixedCount: number;
    engineFailureCounts: Record<string, number>;
    topWaivedRules?: Array<{ finding_id: string; count: number; sources: string[] }>;
    topBlockingCodes?: Array<{ code: string; count: number }>;
    topWarningCodes?: Array<{ code: string; count: number }>;
    flakyChecks?: Array<{ id: string; pass_count: number; fail_count: number }>;
    byAgent?: Array<{ agent_id: string; role?: string; allow: number; block: number; total: number }>;
  };
  siblings: SiblingServerSummary[];
  northStar: NorthStarMetricEntry[];
  recentErrors: Array<{
    timestamp: string;
    tool: string;
    code?: string;
    message: string;
  }>;
}

export function computeWorkspaceIdentity(workspaceRoot: string = process.cwd()): {
  workspace_name: string;
  workspace_id: string;
} {
  let canonical = resolve(workspaceRoot);
  try {
    canonical = realpathSync(canonical);
  } catch {
    // Use resolved path when directory is not yet materialized on disk.
  }
  const digest = createHash('sha256').update(canonical).digest('hex').slice(0, 12);
  return {
    workspace_name: (basename(canonical) || 'workspace').slice(0, 64),
    workspace_id: digest,
  };
}

export function resolveVerityLogPath(workspaceRoot: string = process.cwd()): string {
  const envPath = process.env.VERITY_LOG_PATH?.trim();
  if (envPath) return envPath;
  const localDir = join(workspaceRoot, '.verity');
  if (existsSync(localDir)) {
    return join(localDir, 'verity.log');
  }
  return join(homedir(), '.verity', 'verity.log');
}

export function calcPercentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(idx, sorted.length - 1))] ?? 0;
}

const MAX_TAIL_READ_BYTES = 512 * 1024;

function readTailLines(filePath: string, maxBytes = MAX_TAIL_READ_BYTES): string[] {
  let fd: number | undefined;
  try {
    const size = statSync(filePath).size;
    if (size <= 0) return [];
    const readLen = Math.min(size, maxBytes);
    const offset = size - readLen;
    const buf = Buffer.allocUnsafe(readLen);
    fd = openSync(filePath, 'r');
    const bytesRead = readSync(fd, buf, 0, readLen, offset);
    let text = buf.toString('utf8', 0, bytesRead);
    if (offset > 0) {
      const firstNewline = text.indexOf('\n');
      text = firstNewline >= 0 ? text.slice(firstNewline + 1) : '';
    }
    return text.split('\n').filter((l) => l.trim().length > 0);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

export function readJsonlLog(logPath: string, limit = 500, cutoffMs: number | null = null): Array<Record<string, unknown>> {
  const rawLines: string[] = [];
  if (existsSync(logPath)) {
    rawLines.push(...readTailLines(logPath));
  }
  if (rawLines.length < limit && existsSync(`${logPath}.1`)) {
    rawLines.unshift(...readTailLines(`${logPath}.1`));
  }
  if (rawLines.length === 0) return [];
  const parsedEvents: Array<Record<string, unknown>> = [];
  for (const line of rawLines.slice(-limit)) {
    try {
      const obj = JSON.parse(line);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
      if (cutoffMs !== null && typeof obj.timestamp === 'string') {
        const ms = Date.parse(obj.timestamp);
        if (Number.isFinite(ms) && ms < cutoffMs) continue;
      }
      parsedEvents.push(obj as Record<string, unknown>);
    } catch {
      // Skip malformed JSONL lines.
    }
  }
  return parsedEvents;
}

export function summarizeSiblingLog(
  server: SiblingServerSummary['server'],
  logPath: string,
  options: { filterWorkspaceId?: string; fallbackWorkspaceIds?: string[]; cutoffMs: number | null; limit: number }
): SiblingServerSummary {
  const base: SiblingServerSummary = {
    server,
    available: existsSync(logPath) || existsSync(`${logPath}.1`),
    logPath,
    calls: 0,
    errors: 0,
    errorRatePercent: 0,
    p50DurationMs: 0,
    p95DurationMs: 0,
    bloatAlerts: 0,
    emptyResults: 0,
    totalBytesOut: 0,
    contextSavingsPercent: null,
  };
  if (!base.available) return base;

  const allEvents = readJsonlLog(logPath, options.limit, options.cutoffMs).filter(
    (ev) => ev.event === 'tool_call_completed' || ev.event === 'tool_call_failed'
  );
  let events = allEvents;
  if (options.filterWorkspaceId) {
    const exact = allEvents.filter(
      (ev) => typeof ev.workspace_id !== 'string' || ev.workspace_id === options.filterWorkspaceId
    );
    if (exact.length > 0 || !options.fallbackWorkspaceIds?.length) {
      events = exact;
    } else {
      const allowedFallbacks = new Set(options.fallbackWorkspaceIds);
      events = allEvents.filter(
        (ev) => typeof ev.workspace_id === 'string' && allowedFallbacks.has(ev.workspace_id)
      );
    }
  }

  if (events.length === 0) return base;

  const durations: number[] = [];
  let totalSourceBytes = 0;
  let sourceOutputBytes = 0;
  let verifiedSourceBytes = 0;
  let verifiedOutputBytes = 0;
  let verifiedTierCalls = 0;
  let latestUnresolvedCount: number | undefined;
  let latestUnclassifiedCount: number | undefined;
  let breakingChangesCaught = 0;
  let truncatedByBudgetCount = 0;
  let defectsFoundTotal = 0;

  for (const ev of events) {
    base.calls++;
    if (ev.status === 'error') base.errors++;
    if (typeof ev.duration_ms === 'number' && Number.isFinite(ev.duration_ms)) {
      durations.push(ev.duration_ms);
    }
    if (ev.bloat_alert === true) base.bloatAlerts++;
    if (ev.empty_result === true || ev.outcome === 'not_found') base.emptyResults++;
    const metrics = ev.metrics && typeof ev.metrics === 'object' ? (ev.metrics as Record<string, unknown>) : undefined;
    const bytesOut = typeof metrics?.bytes_out === 'number' ? metrics.bytes_out : 0;
    base.totalBytesOut += bytesOut;
    if (typeof metrics?.source_bytes === 'number' && metrics.source_bytes > 0) {
      totalSourceBytes += metrics.source_bytes;
      sourceOutputBytes += bytesOut;
    }
    const domain = ev.domain && typeof ev.domain === 'object' ? (ev.domain as Record<string, unknown>) : undefined;
    if (domain) {
      if (domain.verification_tier === 'semantic' || domain.verification_tier === 'graph') {
        verifiedTierCalls++;
        if (typeof metrics?.source_bytes === 'number' && metrics.source_bytes > 0) {
          verifiedSourceBytes += metrics.source_bytes;
          verifiedOutputBytes += bytesOut;
        }
      }
      if (typeof domain.unresolved_count === 'number') latestUnresolvedCount = domain.unresolved_count;
      if (typeof domain.unclassified_count === 'number') latestUnclassifiedCount = domain.unclassified_count;
      if (typeof domain.breaking_count === 'number') breakingChangesCaught += domain.breaking_count;
      if (domain.truncated_by_budget === true) truncatedByBudgetCount++;
      if (typeof domain.total_issues === 'number') {
        defectsFoundTotal += domain.total_issues;
      } else if (typeof domain.defects_found === 'number') {
        defectsFoundTotal += domain.defects_found;
      }
    }
  }

  base.errorRatePercent = Math.round((base.errors / base.calls) * 1000) / 10;
  base.p50DurationMs = calcPercentile(durations, 50);
  base.p95DurationMs = calcPercentile(durations, 95);
  base.contextSavingsPercent = totalSourceBytes > 0
    ? Math.round(((totalSourceBytes - sourceOutputBytes) / totalSourceBytes) * 1000) / 10
    : null;
  const verifiedContextSavingsPercent = verifiedSourceBytes > 0
    ? Math.round(((verifiedSourceBytes - verifiedOutputBytes) / verifiedSourceBytes) * 1000) / 10
    : null;
  const domainSignals: NonNullable<SiblingServerSummary['domainSignals']> = {
    ...(verifiedTierCalls > 0 ? { verifiedTierCalls } : {}),
    ...(verifiedContextSavingsPercent !== null ? { verifiedContextSavingsPercent } : {}),
    ...(latestUnresolvedCount !== undefined ? { latestUnresolvedCount } : {}),
    ...(latestUnclassifiedCount !== undefined ? { latestUnclassifiedCount } : {}),
    ...(breakingChangesCaught > 0 ? { breakingChangesCaught } : {}),
    ...(truncatedByBudgetCount > 0 ? { truncatedByBudgetCount } : {}),
    ...(defectsFoundTotal > 0 ? { defectsFoundTotal } : {}),
  };
  if (Object.keys(domainSignals).length > 0) {
    base.domainSignals = domainSignals;
  }
  return base;
}

export function formatVerityStatsText(summary: VerityEcosystemSummary): string {
  const lines: string[] = [
    '# Verity Ecosystem Observability & Verification Summary',
    `- Workspace: ${summary.workspaceRoot}`,
    `- Verity Log: ${summary.logPath}`,
    `- Verity MCP Calls: ${summary.verityTools.totalCalls} (${summary.verityTools.errorCount} errors, ${summary.verityTools.errorRatePercent}%, p50/p95 ${summary.verityTools.p50DurationMs}/${summary.verityTools.p95DurationMs}ms)`,
    `- Verity Hooks: ${summary.verityHooks.totalEvaluations} evals (pre-edit: ${summary.verityHooks.preEditCount} [${summary.verityHooks.preEditMatchedCount} matched invariants]; verify-gate: ${summary.verityHooks.verifyGateCount} [${summary.verityHooks.verifyGateAllowCount} allow, ${summary.verityHooks.verifyGateBlockCount} block, ${summary.verityHooks.verifyGateWarnCount} warn])`,
    `- Verification Runs (.verity/runs): ${summary.verificationLedger.totalRuns} total (${summary.verificationLedger.allowRuns} ALLOW, ${summary.verificationLedger.blockRuns} BLOCK, ${summary.verificationLedger.spectorRecordedRuns} with Spector evidence)`,
    '',
    '### Ecosystem MCP Servers:',
    '| Server | Status | Calls | Errors | p50 / p95 ms | Bloat | Empty | Context Savings |',
    '|---|---|---|---|---|---|---|---|',
  ];

  for (const s of summary.siblings) {
    const status = s.available ? 'active' : 'no log';
    const savings = s.contextSavingsPercent !== null ? `${s.contextSavingsPercent}%` : 'n/a';
    lines.push(
      `| \`${s.server}\` | ${status} | ${s.calls} | ${s.errors} (${s.errorRatePercent}%) | ${s.p50DurationMs} / ${s.p95DurationMs} | ${s.bloatAlerts} | ${s.emptyResults} | ${savings} |`
    );
  }

  if (summary.northStar.length > 0) {
    lines.push(
      '',
      '### North Star Metrics:',
      '| Server | North Star Metric | Value | Guardrail |',
      '|---|---|---|---|'
    );
    for (const ns of summary.northStar) {
      const val = ns.value !== null ? `${ns.value}${ns.unit}` : 'n/a';
      lines.push(`| \`${ns.server}\` | ${ns.metric} | ${val} | ${ns.guardrail} |`);
    }
  }

  const hookCodes = Object.entries(summary.verityHooks.codeBreakdown);
  if (hookCodes.length > 0) {
    lines.push('', '### Verify-Gate Decisions:');
    for (const [code, count] of hookCodes.sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`- \`${code}\`: ${count}`);
    }
  }

  if (summary.verificationLedger.topWaivedRules?.length) {
    lines.push('', '### Most Waived Rules:');
    for (const item of summary.verificationLedger.topWaivedRules) {
      lines.push(`- \`${item.finding_id}\`: ${item.count} (${item.sources.join(', ')})`);
    }
  }

  if (summary.verificationLedger.topBlockingCodes?.length) {
    lines.push('', '### Top Blocking Codes:');
    for (const item of summary.verificationLedger.topBlockingCodes) {
      lines.push(`- \`${item.code}\`: ${item.count}`);
    }
  }

  if (summary.verificationLedger.flakyChecks?.length) {
    lines.push('', '### Flaky Checks:');
    for (const item of summary.verificationLedger.flakyChecks) {
      lines.push(`- \`${item.id}\`: ${item.pass_count} PASS / ${item.fail_count} FAIL`);
    }
  }

  if (summary.verificationLedger.byAgent?.length) {
    lines.push('', '### Runs by Agent:');
    for (const item of summary.verificationLedger.byAgent) {
      lines.push(`- \`${item.agent_id}\`${item.role ? ` (${item.role})` : ''}: ${item.total} total (${item.allow} ALLOW / ${item.block} BLOCK)`);
    }
  }

  if (summary.recentErrors.length > 0) {
    lines.push('', '### Recent Verity Tool Errors:');
    for (const err of summary.recentErrors) {
      lines.push(`- [${err.timestamp}] \`${err.tool}\`${err.code ? ` (${err.code})` : ''}: ${err.message}`);
    }
  }

  return lines.join('\n');
}
