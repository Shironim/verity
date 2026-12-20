import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  calcPercentile,
  computeWorkspaceIdentity,
  formatVerityStatsText,
  readJsonlLog,
  resolveVerityLogPath,
  summarizeSiblingLog,
  type NorthStarMetricEntry,
  type SiblingServerSummary,
  type VerityDomainValue,
  type VerityEcosystemSummary,
  type VerityLogEvent,
} from './sibling-reader';

export {
  computeWorkspaceIdentity,
  formatVerityStatsText,
  resolveVerityLogPath,
  type NorthStarMetricEntry,
  type SiblingServerSummary,
  type VerityDomainValue,
  type VerityEcosystemSummary,
  type VerityLogEvent,
};

export function sanitizeErrorMessage(raw: string): string {
  return raw
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(/([?&]?(?:api[_-]?key|token|secret|password|passwd|access[_-]?token|client[_-]?secret)\s*[:=]\s*)([^\s&'",;]+)/gi, '$1[REDACTED]')
    .replace(/(:\/\/[^/\s:@]+:)[^/\s@]+(@)/g, '$1[REDACTED]$2');
}

export class VerityTelemetry {
  private static readonly traceStorage = new AsyncLocalStorage<{ traceId: string }>();
  public static readonly MAX_LOG_SIZE_BYTES = 2 * 1024 * 1024;
  public static readonly MAX_EVENT_BYTES = 4096;
  public static readonly SLOW_EXECUTION_THRESHOLD_MS = 1500;
  public static readonly BLOAT_BYTE_THRESHOLD = 16 * 1024;

  public static withTrace<T>(traceId: string, fn: () => T): T {
    return this.traceStorage.run({ traceId }, fn);
  }

  public static getActiveTraceId(): string | undefined {
    return this.traceStorage.getStore()?.traceId;
  }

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
    if (basename(logDir) === '.verity') {
      const gitignorePath = join(logDir, '.gitignore');
      if (!existsSync(gitignorePath)) {
        try {
          writeFileSync(gitignorePath, '*\n!.gitignore\n!invariants.yml\n!config.yml\n', {
            encoding: 'utf8',
            flag: 'wx',
          });
        } catch {
          // Concurrent writer created .gitignore first.
        }
      }
    }
    if (existsSync(logPath)) {
      try {
        const st = statSync(logPath);
        if (st.size + Buffer.byteLength(line, 'utf8') + 1 > this.MAX_LOG_SIZE_BYTES) {
          renameSync(logPath, `${logPath}.1`);
        }
      } catch {
        // Another writer may have rotated the file concurrently; fall through to append.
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

      const activeTraceId = this.getActiveTraceId();
      const payload: VerityLogEvent = {
        timestamp: new Date().toISOString(),
        server: 'verity',
        event: isError ? 'tool_call_failed' : 'tool_call_completed',
        tool: meta.tool.slice(0, 64),
        ...(activeTraceId ? { trace_id: activeTraceId.slice(0, 64) } : {}),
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
                message: sanitizeErrorMessage(
                  derivedErrorMessage ?? (combinedText.trim().split('\n')[0] || 'Tool error')
                ).slice(0, 256),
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

      const activeTraceId = this.getActiveTraceId();
      this.appendLine(
        {
          timestamp: new Date().toISOString(),
          server: 'verity',
          event: 'hook_evaluated',
          tool: `hook:${meta.subcommand}`,
          action: meta.mode.slice(0, 32),
          ...(activeTraceId ? { trace_id: activeTraceId.slice(0, 64) } : {}),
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
        const tool = typeof ev.tool === 'string' ? ev.tool : '';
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
      const toolName = typeof ev.tool === 'string' ? ev.tool : 'unknown';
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
    const verificationLedger: VerityEcosystemSummary['verificationLedger'] = {
      totalRuns: 0,
      allowRuns: 0,
      blockRuns: 0,
      spectorRecordedRuns: 0,
      waivedRuns: 0,
      blockedThenFixedCount: 0,
      engineFailureCounts: {} as Record<string, number>,
    };
    const waivedRuleMap = new Map<string, { count: number; sources: Set<string> }>();
    const blockingCodeCounts = new Map<string, number>();
    const warningCodeCounts = new Map<string, number>();
    const checkOutcomeCounts = new Map<string, { pass_count: number; fail_count: number }>();
    const agentOutcomeCounts = new Map<string, { agent_id: string; role?: string; allow: number; block: number; total: number }>();
    const fpStates = new Map<string, { sawBlock: boolean; sawAllow: boolean }>();
    const runsDir = join(resolvedRoot, '.verity', 'runs');
    if (existsSync(runsDir)) {
      try {
        const files = readdirSync(runsDir)
          .filter((f) => f.endsWith('.json') && f !== 'latest.json')
          .map((f) => {
            try {
              return { f, mtimeMs: statSync(join(runsDir, f)).mtimeMs };
            } catch {
              return null;
            }
          })
          .filter((entry): entry is { f: string; mtimeMs: number } => entry !== null)
          .sort((a, b) => b.mtimeMs - a.mtimeMs)
          .slice(0, 100)
          .map((entry) => entry.f);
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
            const prov = run.provenance && typeof run.provenance === 'object' && !Array.isArray(run.provenance)
              ? (run.provenance as { agent_id?: unknown; role?: unknown })
              : undefined;
            const provAgentId = typeof prov?.agent_id === 'string' && prov.agent_id.trim()
              ? prov.agent_id.trim()
              : typeof prov?.role === 'string' && prov.role.trim()
                ? `role:${prov.role.trim()}`
                : undefined;
            if (provAgentId) {
              const role = typeof prov?.role === 'string' && prov.role.trim() ? prov.role.trim() : undefined;
              const entry = agentOutcomeCounts.get(provAgentId) ?? {
                agent_id: provAgentId,
                ...(role ? { role } : {}),
                allow: 0,
                block: 0,
                total: 0,
              };
              entry.total += 1;
              if (gateStatus === 'ALLOW') entry.allow += 1;
              else if (gateStatus === 'BLOCK') entry.block += 1;
              agentOutcomeCounts.set(provAgentId, entry);
            }
            if (Array.isArray(run.waivers) && run.waivers.length > 0) {
              verificationLedger.waivedRuns++;
            }
            const waivedFindings = Array.isArray(gateObj?.waived_findings) ? gateObj.waived_findings : [];
            for (const rawWf of waivedFindings) {
              if (!rawWf || typeof rawWf !== 'object') continue;
              const wf = rawWf as { finding?: { id?: unknown }; waiver?: { source?: unknown } };
              const findingId = typeof wf.finding?.id === 'string' ? wf.finding.id : undefined;
              if (!findingId) continue;
              const entry = waivedRuleMap.get(findingId) ?? { count: 0, sources: new Set<string>() };
              entry.count += 1;
              entry.sources.add(typeof wf.waiver?.source === 'string' ? wf.waiver.source : 'explicit');
              waivedRuleMap.set(findingId, entry);
            }
            const unwaivedBlocking = Array.isArray(gateObj?.unwaived_blocking) ? gateObj.unwaived_blocking : [];
            for (const rawFinding of unwaivedBlocking) {
              if (!rawFinding || typeof rawFinding !== 'object') continue;
              const code = typeof (rawFinding as { code?: unknown }).code === 'string'
                ? (rawFinding as { code: string }).code
                : undefined;
              if (code) blockingCodeCounts.set(code, (blockingCodeCounts.get(code) ?? 0) + 1);
            }
            const warningsList = Array.isArray(gateObj?.warnings) ? gateObj.warnings : [];
            for (const rawWarning of warningsList) {
              if (!rawWarning || typeof rawWarning !== 'object') continue;
              const code = typeof (rawWarning as { code?: unknown }).code === 'string'
                ? (rawWarning as { code: string }).code
                : undefined;
              if (code) warningCodeCounts.set(code, (warningCodeCounts.get(code) ?? 0) + 1);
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
              if (engine === 'checks' && layer.metadata && typeof layer.metadata === 'object') {
                const checks = (layer.metadata as { checks?: unknown }).checks;
                if (Array.isArray(checks)) {
                  for (const rawCheck of checks) {
                    if (!rawCheck || typeof rawCheck !== 'object') continue;
                    const chk = rawCheck as { id?: unknown; status?: unknown };
                    if (typeof chk.id !== 'string') continue;
                    if (chk.status !== 'PASS' && chk.status !== 'FAIL') continue;
                    const outcome = checkOutcomeCounts.get(chk.id) ?? { pass_count: 0, fail_count: 0 };
                    if (chk.status === 'PASS') outcome.pass_count += 1;
                    if (chk.status === 'FAIL') outcome.fail_count += 1;
                    checkOutcomeCounts.set(chk.id, outcome);
                  }
                }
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
    const topWaivedRules = [...waivedRuleMap.entries()]
      .map(([finding_id, entry]) => ({ finding_id, count: entry.count, sources: [...entry.sources].sort() }))
      .sort((a, b) => b.count - a.count || a.finding_id.localeCompare(b.finding_id))
      .slice(0, 10);
    const topBlockingCodes = [...blockingCodeCounts.entries()]
      .map(([code, count]) => ({ code, count }))
      .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code))
      .slice(0, 10);
    const topWarningCodes = [...warningCodeCounts.entries()]
      .map(([code, count]) => ({ code, count }))
      .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code))
      .slice(0, 10);
    const flakyChecks = [...checkOutcomeCounts.entries()]
      .filter(([, outcome]) => outcome.pass_count > 0 && outcome.fail_count > 0)
      .map(([id, outcome]) => ({ id, ...outcome }))
      .sort((a, b) => (b.pass_count + b.fail_count) - (a.pass_count + a.fail_count) || a.id.localeCompare(b.id));
    if (topWaivedRules.length > 0) verificationLedger.topWaivedRules = topWaivedRules;
    if (topBlockingCodes.length > 0) verificationLedger.topBlockingCodes = topBlockingCodes;
    if (topWarningCodes.length > 0) verificationLedger.topWarningCodes = topWarningCodes;
    if (flakyChecks.length > 0) verificationLedger.flakyChecks = flakyChecks;
    const byAgent = [...agentOutcomeCounts.values()]
      .sort((a, b) => b.total - a.total || a.agent_id.localeCompare(b.agent_id))
      .slice(0, 15);
    if (byAgent.length > 0) verificationLedger.byAgent = byAgent;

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
