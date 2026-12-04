import { withEngineLock, EngineLockTimeoutError } from '../lock';
import type { GitDiffSnapshot } from '../git-diff';
import type { VerificationConfig } from '../verification/types';
import {
  extractJsonFromMcpText,
  hasFileUnder,
  isSqliteBusyMessage,
  type AdapterExecutionContext,
  type ConsumerImpactRef,
  type DriftFinding,
  type LayerResult,
  type VerifierAdapter,
} from './types';

const MAX_IMPACT_FILES = 10;

interface SeptumViolation {
  rule?: string;
  code?: string;
  source_file?: string;
  file_path?: string;
  target_file?: string;
  source_domain?: string;
  target_domain?: string;
  line?: number;
  message?: string;
  cycle?: string[];
}

function mapViolationToFinding(v: SeptumViolation, index: number, severity: 'blocking' | 'warning' | 'info'): DriftFinding {
  const rawCode = (v.rule || v.code || 'BOUNDARY_VIOLATION').toUpperCase();
  const isCycle = rawCode.includes('CIRCULAR');
  const isUnmapped = rawCode.includes('UNMAPPED');
  const code = isCycle ? 'CIRCULAR_DEPENDENCY' : isUnmapped ? 'UNMAPPED_DOMAIN' : 'BOUNDARY_VIOLATION';
  const file = v.source_file || v.file_path;
  const related = v.target_file ? [v.target_file] : v.cycle;
  return {
    id: `septum:${code}:${file ?? 'workspace'}:${index}`,
    engine: 'septum',
    severity,
    code,
    title: v.message || `${code} (${v.source_domain ?? '?'} -> ${v.target_domain ?? '?'})`,
    ...(file ? { file } : {}),
    ...(typeof v.line === 'number' ? { line: v.line } : {}),
    ...(related?.length ? { related_files: related } : {}),
    detail: v.message || `Septum detected ${rawCode} involving ${file ?? 'workspace'}.`,
    remediation: isCycle
      ? 'Break the import cycle by extracting shared interfaces or inverting the dependency.'
      : 'Align imports with the domain dependency policy in .septum/septum.db.',
  };
}

export const septumAdapter: VerifierAdapter = {
  id: 'septum',

  shouldRun(diff: GitDiffSnapshot, config?: VerificationConfig): boolean {
    if (config?.engines?.septum?.enabled === false) return false;
    if (!hasFileUnder(diff.workspace_root, '.septum/septum.db')) return false;
    return diff.changed_files.length > 0;
  },

  async execute(ctx: AdapterExecutionContext): Promise<LayerResult> {
    const started = Date.now();
    const { diff, config, runtime, signal } = ctx;
    const cfg = config?.engines?.septum;
    const customCmd = cfg?.command;
    const bin = customCmd?.[0] ?? runtime.resolveBinary(['septum', 'septum-mcp'], diff.workspace_root);
    if (!bin) {
      return {
        engine: 'septum',
        status: 'SKIPPED',
        duration_ms: Date.now() - started,
        findings: [],
        limitations: ['septum executable not found in workspace or PATH'],
      };
    }

    const prefixArgs = customCmd ? customCmd.slice(1) : [];
    const timeoutMs = cfg?.timeout_ms ?? 45_000;

    try {
      return await withEngineLock(diff.workspace_root, 'septum', async () => {
        const findings: DriftFinding[] = [];
        const consumers: ConsumerImpactRef[] = [];
        const limitations: string[] = ['static_source_imports_only'];

        const serveArgs = [...prefixArgs, 'serve'];
        const payload = await runtime.withMcpSession(
          bin,
          serveArgs,
          { cwd: diff.workspace_root, timeoutMs, signal },
          async (session) => {
            const scope = diff.candidate === 'working-tree' ? 'working_tree' : 'staged';
            const boundaryRes = await session.callTool('septum_boundary', {
              workspace_path: diff.workspace_root,
              scope,
              ...(scope === 'staged' ? { snapshot: 'diff' } : {}),
              format: 'json',
            });

            if (boundaryRes.isError) {
              return { errorText: boundaryRes.text, boundary: null, impacts: [] as Array<{ file: string; data: unknown }> };
            }

            const boundary = extractJsonFromMcpText(boundaryRes.text) as Record<string, unknown>;
            const targetFiles = diff.buckets.backend_files
              .filter((file) => diff.changed_files.some((c) => c.path === file && c.status !== 'D'))
              .slice(0, MAX_IMPACT_FILES);

            const impacts: Array<{ file: string; data: unknown }> = [];
            for (const file of targetFiles) {
              const locateRes = await session.callTool('septum_symbol', {
                workspace_path: diff.workspace_root,
                action: 'locate',
                file_path: file,
                limit: 5,
                format: 'json',
              });
              if (locateRes.isError || !locateRes.text.trim()) continue;
              let symbolName: string | undefined;
              try {
                const located = extractJsonFromMcpText(locateRes.text) as Record<string, unknown>;
                const candidates = Array.isArray(located.candidates)
                  ? (located.candidates as Array<Record<string, unknown>>)
                  : Array.isArray(located.items)
                    ? (located.items as Array<Record<string, unknown>>)
                    : [];
                const preferred = candidates.find((c) => ['function', 'class', 'method'].includes(String(c.kind ?? ''))) ?? candidates[0];
                if (typeof preferred?.name === 'string' && preferred.name.trim()) {
                  symbolName = preferred.name.trim();
                }
              } catch {
                continue;
              }
              if (!symbolName) continue;

              const impactRes = await session.callTool('septum_symbol', {
                workspace_path: diff.workspace_root,
                action: 'impact',
                query: symbolName,
                file_path: file,
                format: 'json',
              });
              if (!impactRes.isError && impactRes.text.trim()) {
                try {
                  impacts.push({ file, data: extractJsonFromMcpText(impactRes.text) });
                } catch {
                  // Non-fatal: partial impact hints do not invalidate boundary checks.
                }
              }
            }
            return { errorText: undefined, boundary, impacts };
          },
        );

        if (payload.errorText) {
          const busy = isSqliteBusyMessage(payload.errorText);
          return {
            engine: 'septum',
            status: 'UNKNOWN',
            duration_ms: Date.now() - started,
            findings: [
              {
                id: 'septum:error',
                engine: 'septum',
                severity: 'warning',
                code: busy ? 'ENGINE_INDEX_BUSY' : 'ENGINE_EXECUTION_FAILED',
                title: busy ? 'Septum SQLite index is currently locked by another process' : 'Septum execution returned an error',
                detail: payload.errorText.slice(0, 600),
              },
            ],
            limitations,
          };
        }

        const boundary = payload.boundary ?? {};
        const boundaryStatus = String(boundary.status ?? 'unknown').toLowerCase();
        const newViolations = Array.isArray(boundary.new_violations)
          ? (boundary.new_violations as SeptumViolation[])
          : Array.isArray(boundary.violations)
            ? (boundary.violations as SeptumViolation[])
            : [];
        const baselineViolations = Array.isArray(boundary.baseline_violations)
          ? (boundary.baseline_violations as SeptumViolation[])
          : [];

        newViolations.forEach((v, idx) => findings.push(mapViolationToFinding(v, idx, 'blocking')));
        baselineViolations.slice(0, 10).forEach((v, idx) => findings.push(mapViolationToFinding(v, idx + 1000, 'info')));

        for (const imp of payload.impacts) {
          const data = (imp.data ?? {}) as Record<string, unknown>;
          const callSites = Array.isArray(data.call_sites) ? data.call_sites : [];
          const dependents = Array.isArray(data.import_dependents) ? data.import_dependents : [];
          const inbound = Array.isArray(data.inbound_callers) ? data.inbound_callers : [];
          for (const site of [...callSites, ...inbound]) {
            const s = site as Record<string, unknown>;
            const consumerFile = typeof s.file === 'string'
              ? s.file
              : typeof s.file_path === 'string'
                ? s.file_path
                : undefined;
            if (consumerFile) {
              consumers.push({
                source_file: imp.file,
                consumer_file: consumerFile,
                kind: typeof s.kind === 'string' ? s.kind : 'call_site',
                ...(typeof s.caller === 'string' ? { symbol: s.caller } : typeof s.symbol === 'string' ? { symbol: s.symbol } : {}),
              });
            }
          }
          for (const dep of dependents) {
            const d = (dep && typeof dep === 'object' ? dep : {}) as Record<string, unknown>;
            const nestedSource = (d.source && typeof d.source === 'object' ? d.source : {}) as Record<string, unknown>;
            const consumerFile = typeof dep === 'string'
              ? dep
              : typeof nestedSource.file === 'string'
                ? nestedSource.file
                : typeof d.file_path === 'string'
                  ? d.file_path
                  : undefined;
            if (consumerFile) {
              consumers.push({ source_file: imp.file, consumer_file: consumerFile, kind: 'import_dependent' });
            }
          }
        }

        if (boundaryStatus === 'unknown') {
          return {
            engine: 'septum',
            status: newViolations.length > 0 ? 'FAIL' : 'UNKNOWN',
            duration_ms: Date.now() - started,
            findings,
            limitations,
            metadata: { boundary_status: boundaryStatus, consumers },
          };
        }

        const hasBlocking = findings.some((f) => f.severity === 'blocking');
        return {
          engine: 'septum',
          status: hasBlocking ? 'FAIL' : 'PASS',
          duration_ms: Date.now() - started,
          findings,
          limitations,
          metadata: { boundary_status: boundaryStatus, consumers },
        };
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const isTimeout = error instanceof EngineLockTimeoutError || /timed out/i.test(msg);
      const isBusy = isSqliteBusyMessage(msg);
      return {
        engine: 'septum',
        status: 'UNKNOWN',
        duration_ms: Date.now() - started,
        findings: [
          {
            id: 'septum:runtime-failure',
            engine: 'septum',
            severity: 'warning',
            code: error instanceof EngineLockTimeoutError
              ? 'ENGINE_LOCK_TIMEOUT'
              : isBusy
                ? 'ENGINE_INDEX_BUSY'
                : isTimeout
                  ? 'ENGINE_TIMED_OUT'
                  : 'ENGINE_EXECUTION_FAILED',
            title: 'Septum adapter failed to complete cleanly',
            detail: msg.slice(0, 600),
          },
        ],
        limitations: ['septum_adapter_incomplete'],
      };
    }
  },
};
