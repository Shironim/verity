import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

export type VerityDomainValue = string | number | boolean;

export interface VerityLogEvent {
  timestamp: string;
  server: 'verity';
  event: 'tool_call_completed' | 'tool_call_failed' | 'hook_evaluated';
  tool: string;
  action?: string;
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

function calcPercentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(idx, sorted.length - 1))] ?? 0;
}

function readJsonlLog(logPath: string, limit = 500, cutoffMs: number | null = null): Array<Record<string, unknown>> {
  const rawLines: string[] = [];
  for (const candidate of [`${logPath}.1`, logPath]) {
    if (!existsSync(candidate)) continue;
    try {
      const lines = readFileSync(candidate, 'utf8').split('\n').filter((l) => l.trim().length > 0);
      rawLines.push(...lines);
    } catch {
      // Ignore unreadable rotated file slices.
    }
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

function summarizeSiblingLog(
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
      if (typeof domain.defects_found === 'number') defectsFoundTotal += domain.defects_found;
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

export class VerityTelemetry {
  public static readonly MAX_LOG_SIZE_BYTES = 2 * 1024 * 1024;
  public static readonly MAX_EVENT_BYTES = 4096;
  public static readonly SLOW_EXECUTION_THRESHOLD_MS = 1500;
  public static readonly BLOAT_BYTE_THRESHOLD = 16 * 1024;

  private static appendLine(payload: VerityLogEvent, workspaceRoot: string): void {
    let line = JSON.stringify(payload);
    if (Buffer.byteLength(line, 'utf8') + 1 > this.MAX_EVENT_BYTES) {
      delete payload.domain;
      if (payload.error) payload.error.message = payload.error.message.slice(0, 96);
      line = JSON.stringify(payload);
    }
    if (Buffer.byteLength(line, 'utf8') + 1 > this.MAX_EVENT_BYTES) return;

    if (payload.status === 'error') {
      process.stderr.write(`[verity-telemetry ERROR] ${line}\n`);
    } else if (payload.bloat_alert) {
      process.stderr.write(`[verity-telemetry BLOAT_WARN] ${line}\n`);
    } else if (payload.event !== 'hook_evaluated' && payload.duration_ms >= this.SLOW_EXECUTION_THRESHOLD_MS) {
      process.stderr.write(`[verity-telemetry SLOW_WARN] ${line}\n`);
    }

    const logPath = resolveVerityLogPath(workspaceRoot);
    const logDir = dirname(logPath);
    if (!existsSync(logDir)) {
      mkdirSync(logDir, { recursive: true, mode: 0o700 });
    }
    if (existsSync(logPath)) {
      const st = statSync(logPath);
      if (st.size + Buffer.byteLength(line, 'utf8') + 1 > this.MAX_LOG_SIZE_BYTES) {
        renameSync(logPath, `${logPath}.1`);
      }
    }
    appendFileSync(logPath, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
  }

  public static recordToolResponse(
    meta: {
      tool: string;
      durationMs: number;
      workspaceRoot?: string;
      domain?: Record<string, VerityDomainValue>;
      errorCode?: string;
      errorMessage?: string;
    },
    response: { isError?: boolean; content?: Array<{ type?: string; text?: unknown }> }
  ): void {
    try {
      const root = meta.workspaceRoot ?? process.cwd();
      const texts = (response.content ?? [])
        .map((c) => (typeof c.text === 'string' ? c.text : ''))
        .filter(Boolean);
      const combinedText = texts.join('\n');
      const bytesOut = Buffer.byteLength(combinedText, 'utf8');
      const linesOut = combinedText ? combinedText.split('\n').length : 0;
      const responseBytes = Buffer.byteLength(JSON.stringify(response), 'utf8');
      const bloatAlert = responseBytes >= this.BLOAT_BYTE_THRESHOLD;
      const isError = Boolean(response.isError);
      const identity = computeWorkspaceIdentity(root);

      let derivedErrorCode = meta.errorCode;
      let derivedErrorMessage = meta.errorMessage;
      let derivedDomain = meta.domain;

      if (combinedText.trimStart().startsWith('{')) {
        try {
          const parsed = JSON.parse(combinedText) as Record<string, unknown>;
          if (isError) {
            if (!derivedErrorCode && typeof parsed.code === 'string') derivedErrorCode = parsed.code;
            if (!derivedErrorMessage && typeof parsed.message === 'string') derivedErrorMessage = parsed.message;
          } else if (!derivedDomain) {
            const domain: Record<string, VerityDomainValue> = {};
            const gateObj = parsed.gate && typeof parsed.gate === 'object' && !Array.isArray(parsed.gate)
              ? (parsed.gate as Record<string, unknown>)
              : undefined;
            const gateStatus = typeof gateObj?.gate === 'string'
              ? gateObj.gate
              : typeof parsed.gate_status === 'string'
                ? parsed.gate_status
                : undefined;
            if (gateStatus) domain.gate_status = gateStatus;
            if (typeof gateObj?.verification === 'string') domain.verification = gateObj.verification;
            if (typeof parsed.run_id === 'string') domain.run_id = parsed.run_id;
            if (Array.isArray(parsed.matched_invariants)) domain.matched_invariants = parsed.matched_invariants.length;
            if (Array.isArray(parsed.layers)) {
              domain.engines_run = parsed.layers.filter(
                (l) => l && typeof l === 'object' && (l as Record<string, unknown>).status !== 'SKIPPED',
              ).length;
            } else if (Array.isArray(parsed.engines_run)) {
              domain.engines_run = parsed.engines_run.length;
            }
            if (Array.isArray(gateObj?.unwaived_blocking)) {
              domain.blocking_count = gateObj.unwaived_blocking.length;
            } else if (typeof gateObj?.unwaived_blocking_count === 'number') {
              domain.blocking_count = gateObj.unwaived_blocking_count;
            } else if (Array.isArray(parsed.findings)) {
              domain.findings_count = parsed.findings.length;
            }
            if (Object.keys(domain).length > 0) derivedDomain = domain;
          }
        } catch {
          // Non-JSON responses need no domain parsing.
        }
      }

      const payload: VerityLogEvent = {
        timestamp: new Date().toISOString(),
        server: 'verity',
        event: isError ? 'tool_call_failed' : 'tool_call_completed',
        tool: meta.tool.slice(0, 64),
        duration_ms: Math.max(0, Math.round(meta.durationMs)),
        status: isError ? 'error' : 'success',
        workspace_name: identity.workspace_name,
        workspace_id: identity.workspace_id,
        metrics: {
          bytes_out: bytesOut,
          lines_out: linesOut,
          estimated_tokens: Math.round(bytesOut / 4),
          response_bytes: responseBytes,
        },
        bloat_alert: bloatAlert,
        ...(derivedDomain && Object.keys(derivedDomain).length > 0 ? { domain: derivedDomain } : {}),
        ...(isError
          ? {
              error: {
                ...(derivedErrorCode ? { code: derivedErrorCode.slice(0, 64) } : {}),
                message: (derivedErrorMessage ?? (combinedText.trim().split('\n')[0] || 'Tool error')).slice(0, 256),
              },
            }
          : {}),
      };

      this.appendLine(payload, root);
    } catch {
      // Telemetry failures must never perturb tool output.
    }
  }

  public static recordHookEvaluation(meta: {
    subcommand: 'pre-edit' | 'verify-gate';
    mode: string;
    durationMs: number;
    decision: 'allow' | 'block' | 'warn';
    workspaceRoot: string;
    code?: string;
    stagedOnly?: boolean;
    matchedInvariants?: number;
  }): void {
    try {
      const identity = computeWorkspaceIdentity(meta.workspaceRoot);
      const domain: Record<string, VerityDomainValue> = {};
      if (meta.code) domain.code = meta.code.slice(0, 64);
      if (meta.stagedOnly !== undefined) domain.staged_only = meta.stagedOnly;
      if (meta.matchedInvariants !== undefined) domain.matched_invariants = meta.matchedInvariants;

      this.appendLine(
        {
          timestamp: new Date().toISOString(),
          server: 'verity',
          event: 'hook_evaluated',
          tool: `hook:${meta.subcommand}`,
          action: meta.mode.slice(0, 32),
          duration_ms: Math.max(0, Math.round(meta.durationMs)),
          status: meta.decision,
          workspace_name: identity.workspace_name,
          workspace_id: identity.workspace_id,
          ...(Object.keys(domain).length > 0 ? { domain } : {}),
        },
        meta.workspaceRoot
      );
    } catch {
      // Hook telemetry failures must never break git/editor hooks.
    }
  }

  public static summarizeEcosystem(
    workspaceRoot: string = process.cwd(),
    options: { days?: number; limit?: number } = {}
  ): VerityEcosystemSummary {
    const resolvedRoot = resolve(workspaceRoot);
    const limit = options.limit ?? 500;
    const cutoffMs = typeof options.days === 'number' && options.days > 0
      ? Date.now() - options.days * 24 * 60 * 60 * 1000
      : null;
    const logPath = resolveVerityLogPath(resolvedRoot);
    const events = readJsonlLog(logPath, limit, cutoffMs);

    const toolDurations: number[] = [];
    const toolMap: Record<string, { calls: number; errors: number; durations: number[] }> = {};
    let totalCalls = 0;
    let errorCount = 0;
    let totalBytesOut = 0;
    let bloatAlertsCount = 0;
    const recentErrors: VerityEcosystemSummary['recentErrors'] = [];

    const verityHooks = {
      totalEvaluations: 0,
      preEditCount: 0,
      preEditMatchedCount: 0,
      verifyGateCount: 0,
      verifyGateAllowCount: 0,
      verifyGateBlockCount: 0,
      verifyGateWarnCount: 0,
      codeBreakdown: {} as Record<string, number>,
    };

    for (const ev of events) {
      if (ev.event === 'hook_evaluated') {
        verityHooks.totalEvaluations++;
        const tool = String(ev.tool ?? '');
        const domain = ev.domain && typeof ev.domain === 'object' ? (ev.domain as Record<string, unknown>) : undefined;
        if (tool === 'hook:pre-edit') {
          verityHooks.preEditCount++;
          const matched = typeof domain?.matched_invariants === 'number' ? domain.matched_invariants : 0;
          if (matched > 0 || ev.status === 'warn') verityHooks.preEditMatchedCount++;
        } else if (tool === 'hook:verify-gate') {
          verityHooks.verifyGateCount++;
          if (ev.status === 'allow') verityHooks.verifyGateAllowCount++;
          else if (ev.status === 'block') verityHooks.verifyGateBlockCount++;
          else if (ev.status === 'warn') verityHooks.verifyGateWarnCount++;
          const code = typeof domain?.code === 'string' ? domain.code : 'UNKNOWN';
          verityHooks.codeBreakdown[code] = (verityHooks.codeBreakdown[code] ?? 0) + 1;
        }
        continue;
      }

      if (ev.event !== 'tool_call_completed' && ev.event !== 'tool_call_failed') continue;
      totalCalls++;
      const toolName = String(ev.tool ?? 'unknown');
      if (!toolMap[toolName]) toolMap[toolName] = { calls: 0, errors: 0, durations: [] };
      toolMap[toolName].calls++;
      const dur = typeof ev.duration_ms === 'number' && Number.isFinite(ev.duration_ms) ? ev.duration_ms : 0;
      toolDurations.push(dur);
      toolMap[toolName].durations.push(dur);

      const metrics = ev.metrics && typeof ev.metrics === 'object' ? (ev.metrics as Record<string, unknown>) : undefined;
      if (typeof metrics?.bytes_out === 'number') totalBytesOut += metrics.bytes_out;
      if (ev.bloat_alert === true) bloatAlertsCount++;
      if (ev.status === 'error') {
        errorCount++;
        toolMap[toolName].errors++;
        const errObj = ev.error && typeof ev.error === 'object' ? (ev.error as Record<string, unknown>) : undefined;
        recentErrors.push({
          timestamp: typeof ev.timestamp === 'string' ? ev.timestamp : '',
          tool: toolName,
          ...(typeof errObj?.code === 'string' ? { code: errObj.code } : {}),
          message: typeof errObj?.message === 'string' ? errObj.message : 'Unknown error',
        });
      }
    }

    const toolBreakdown: VerityEcosystemSummary['verityTools']['toolBreakdown'] = {};
    for (const [name, st] of Object.entries(toolMap)) {
      toolBreakdown[name] = {
        calls: st.calls,
        errors: st.errors,
        p50DurationMs: calcPercentile(st.durations, 50),
        p95DurationMs: calcPercentile(st.durations, 95),
      };
    }

    // Aggregate .verity/runs/*.json verification ledger
    const verificationLedger = {
      totalRuns: 0,
      allowRuns: 0,
      blockRuns: 0,
      spectorRecordedRuns: 0,
      waivedRuns: 0,
      blockedThenFixedCount: 0,
      engineFailureCounts: {} as Record<string, number>,
    };
    const fpStates = new Map<string, { sawBlock: boolean; sawAllow: boolean }>();
    const runsDir = join(resolvedRoot, '.verity', 'runs');
    if (existsSync(runsDir)) {
      try {
        const files = readdirSync(runsDir)
          .filter((f) => f.endsWith('.json') && f !== 'latest.json')
          .slice(-100);
        for (const file of files) {
          try {
            const run = JSON.parse(readFileSync(join(runsDir, file), 'utf8')) as Record<string, unknown>;
            if (run.schema === 'verity.latest.v1') continue;
            const tsRaw = typeof run.created_at === 'string'
              ? run.created_at
              : typeof run.timestamp === 'string'
                ? run.timestamp
                : undefined;
            if (cutoffMs !== null && tsRaw) {
              const ms = Date.parse(tsRaw);
              if (Number.isFinite(ms) && ms < cutoffMs) continue;
            }
            verificationLedger.totalRuns++;
            const gateObj = run.gate && typeof run.gate === 'object' && !Array.isArray(run.gate)
              ? (run.gate as Record<string, unknown>)
              : undefined;
            const gateStatus = typeof gateObj?.gate === 'string'
              ? gateObj.gate
              : typeof run.gate_status === 'string'
                ? run.gate_status
                : undefined;
            if (gateStatus === 'ALLOW') verificationLedger.allowRuns++;
            else if (gateStatus === 'BLOCK') verificationLedger.blockRuns++;
            if (Array.isArray(run.waivers) && run.waivers.length > 0) {
              verificationLedger.waivedRuns++;
            }
            const fp = typeof run.diff_fingerprint === 'string' ? run.diff_fingerprint : undefined;
            if (fp && (gateStatus === 'ALLOW' || gateStatus === 'BLOCK')) {
              const st = fpStates.get(fp) ?? { sawBlock: false, sawAllow: false };
              if (gateStatus === 'BLOCK') st.sawBlock = true;
              if (gateStatus === 'ALLOW') st.sawAllow = true;
              fpStates.set(fp, st);
            }
            const layers = Array.isArray(run.layers) ? run.layers : [];
            let spectorRecorded = Array.isArray(run.spector_evidence) && run.spector_evidence.length > 0;
            for (const rawLayer of layers) {
              if (!rawLayer || typeof rawLayer !== 'object') continue;
              const layer = rawLayer as Record<string, unknown>;
              const engine = typeof layer.engine === 'string' ? layer.engine : undefined;
              const status = typeof layer.status === 'string' ? layer.status : undefined;
              if (engine === 'spector' && (status === 'PASS' || status === 'FAIL')) {
                spectorRecorded = true;
              }
              if (engine && (status === 'FAIL' || status === 'UNKNOWN')) {
                verificationLedger.engineFailureCounts[engine] =
                  (verificationLedger.engineFailureCounts[engine] ?? 0) + 1;
              }
            }
            if (spectorRecorded) {
              verificationLedger.spectorRecordedRuns++;
            }
          } catch {
            // Skip malformed run JSON files.
          }
        }
      } catch {
        // Ignore unreadable runs dir.
      }
    }

    const identity = computeWorkspaceIdentity(resolvedRoot);
    const globalFallbackIds = [
      computeWorkspaceIdentity(homedir()).workspace_id,
      computeWorkspaceIdentity('/').workspace_id,
    ];
    for (const st of fpStates.values()) {
      if (st.sawBlock && st.sawAllow) verificationLedger.blockedThenFixedCount++;
    }

    const spectorLocal = existsSync(join(resolvedRoot, '.spector'));
    const spectorPath =
      process.env.SPECTOR_LOG_PATH?.trim() ||
      (spectorLocal
        ? join(resolvedRoot, '.spector', 'spector.log')
        : join(homedir(), '.spector', 'spector.log'));
    const openApiPath =
      process.env.OPENAPI_MCP_LOG_PATH?.trim() ||
      (existsSync(join(resolvedRoot, '.openapi-mcp'))
        ? join(resolvedRoot, '.openapi-mcp', 'openapi.log')
        : join(homedir(), '.openapi-mcp', 'openapi.log'));

    const siblings: SiblingServerSummary[] = [
      summarizeSiblingLog('strata', join(resolvedRoot, '.strata', 'strata.log'), { cutoffMs, limit }),
      summarizeSiblingLog('septum', join(resolvedRoot, '.septum', 'septum.log'), { cutoffMs, limit }),
      summarizeSiblingLog('spector', spectorPath, {
        filterWorkspaceId: identity.workspace_id,
        fallbackWorkspaceIds: spectorLocal ? undefined : globalFallbackIds,
        cutoffMs,
        limit,
      }),
      summarizeSiblingLog('openapi-mcp', openApiPath, { filterWorkspaceId: identity.workspace_id, cutoffMs, limit }),
    ];

    const siblingByName = new Map(siblings.map((s) => [s.server, s]));
    const pct = (num: number, den: number): number | null =>
      den > 0 ? Math.round((num / den) * 1000) / 10 : null;
    const strataStat = siblingByName.get('strata');
    const septumStat = siblingByName.get('septum');
    const openApiStat = siblingByName.get('openapi-mcp');
    const spectorStat = siblingByName.get('spector');

    const septumResolved = septumStat
      ? Math.max(0, septumStat.calls - septumStat.emptyResults - septumStat.errors)
      : 0;
    const staleHooks = verityHooks.codeBreakdown['STALE'] ?? 0;
    const northStar: NorthStarMetricEntry[] = [
      {
        server: 'strata',
        metric: 'Context Savings (Verified)',
        value: strataStat?.domainSignals?.verifiedContextSavingsPercent ?? strataStat?.contextSavingsPercent ?? null,
        unit: '%',
        guardrail: strataStat && strataStat.calls > 0
          ? `bloat=${pct(strataStat.bloatAlerts, strataStat.calls)}% (${strataStat.bloatAlerts}/${strataStat.calls})${strataStat.domainSignals?.verifiedTierCalls ? `, verified_calls=${strataStat.domainSignals.verifiedTierCalls}` : ''}`
          : 'no calls',
      },
      {
        server: 'septum',
        metric: 'Resolution Rate',
        value: septumStat ? pct(septumResolved, septumStat.calls) : null,
        unit: '%',
        guardrail: septumStat && septumStat.calls > 0
          ? `empty=${pct(septumStat.emptyResults, septumStat.calls)}%${septumStat.domainSignals?.latestUnresolvedCount !== undefined ? `, unresolved=${septumStat.domainSignals.latestUnresolvedCount}` : ''}${septumStat.domainSignals?.latestUnclassifiedCount !== undefined ? `, unclassified=${septumStat.domainSignals.latestUnclassifiedCount}` : ''}`
          : 'no calls',
      },
      {
        server: 'openapi-mcp',
        metric: 'Contract Query Success',
        value: openApiStat ? pct(Math.max(0, openApiStat.calls - openApiStat.errors), openApiStat.calls) : null,
        unit: '%',
        guardrail: openApiStat && openApiStat.calls > 0
          ? `savings=${openApiStat.contextSavingsPercent !== null ? `${openApiStat.contextSavingsPercent}%` : 'n/a'}${openApiStat.domainSignals?.breakingChangesCaught ? `, breaking=${openApiStat.domainSignals.breakingChangesCaught}` : ''}${openApiStat.domainSignals?.truncatedByBudgetCount ? `, truncated=${openApiStat.domainSignals.truncatedByBudgetCount}` : ''}`
          : 'no calls',
      },
      {
        server: 'spector',
        metric: 'Median Diagnosis Latency',
        value: spectorStat && spectorStat.calls > 0 ? spectorStat.p50DurationMs : null,
        unit: 'ms',
        guardrail: spectorStat && spectorStat.calls > 0
          ? `errors=${spectorStat.errorRatePercent}%, evidence_runs=${verificationLedger.spectorRecordedRuns}${spectorStat.domainSignals?.defectsFoundTotal !== undefined ? `, defects=${spectorStat.domainSignals.defectsFoundTotal}` : ''}`
          : `evidence_runs=${verificationLedger.spectorRecordedRuns}`,
      },
      {
        server: 'verity',
        metric: 'Verified-Allow Rate',
        value: pct(verificationLedger.allowRuns, verificationLedger.totalRuns),
        unit: '%',
        guardrail: `blocked=${verificationLedger.blockRuns}/${verificationLedger.totalRuns}, fixed=${verificationLedger.blockedThenFixedCount}, waived=${verificationLedger.waivedRuns}, stale=${staleHooks}, bloat=${bloatAlertsCount}`,
      },
    ];

    return {
      workspaceRoot: resolvedRoot,
      logPath,
      verityTools: {
        totalCalls,
        errorCount,
        errorRatePercent: totalCalls > 0 ? Math.round((errorCount / totalCalls) * 1000) / 10 : 0,
        p50DurationMs: calcPercentile(toolDurations, 50),
        p95DurationMs: calcPercentile(toolDurations, 95),
        totalBytesOut,
        bloatAlertsCount,
        toolBreakdown,
      },
      verityHooks,
      verificationLedger,
      siblings,
      northStar,
      recentErrors: recentErrors.slice(-10).reverse(),
    };
  }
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

  if (summary.recentErrors.length > 0) {
    lines.push('', '### Recent Verity Tool Errors:');
    for (const err of summary.recentErrors) {
      lines.push(`- [${err.timestamp}] \`${err.tool}\`${err.code ? ` (${err.code})` : ''}: ${err.message}`);
    }
  }

  return lines.join('\n');
}
