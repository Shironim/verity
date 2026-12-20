import type { DriftFinding, UiVerificationTarget } from '../adapters/types';
import type { VerityRunRecord } from './evidence-store';

const MAX_COMPACT_RELATED_FILES = 5;
const MAX_COMPACT_UI_SOURCE_FILES = 5;

export type VerifyVerbosity = 'summary' | 'compact' | 'full';

function trimFindingForCompact(finding: DriftFinding): DriftFinding & { related_files_count?: number } {
  if (!finding.related_files || finding.related_files.length <= MAX_COMPACT_RELATED_FILES) {
    return finding;
  }
  return {
    ...finding,
    related_files: finding.related_files.slice(0, MAX_COMPACT_RELATED_FILES),
    related_files_count: finding.related_files.length,
  };
}

function trimUiPlanForCompact(
  uiPlan: UiVerificationTarget[],
): Array<UiVerificationTarget & { source_files_count?: number }> {
  return uiPlan.map((target) => {
    if (target.source_files.length <= MAX_COMPACT_UI_SOURCE_FILES) {
      return target;
    }
    return {
      ...target,
      source_files: target.source_files.slice(0, MAX_COMPACT_UI_SOURCE_FILES),
      source_files_count: target.source_files.length,
    };
  });
}

function collectFailingFiles(blockingFindings: DriftFinding[]): string[] {
  const files = new Set<string>();
  for (const finding of blockingFindings) {
    const primary = finding.file?.trim();
    if (primary) {
      files.add(primary);
    } else if (finding.related_files?.length) {
      for (const rel of finding.related_files) {
        const trimmed = rel.trim();
        if (trimmed) files.add(trimmed);
      }
    }
  }
  return [...files].sort();
}

export function formatSummaryRunResult(record: VerityRunRecord) {
  return {
    schema: record.schema,
    run_id: record.run_id,
    base_sha: record.base_sha,
    candidate: record.candidate,
    ...(record.tier ? { tier: record.tier } : {}),
    ...(record.provenance ? { provenance: record.provenance } : {}),
    ...(record.coverage_summary ? { coverage_summary: record.coverage_summary } : {}),
    diff_fingerprint: record.diff_fingerprint,
    changed_files_count: record.changed_files.length,
    failing_files: collectFailingFiles(record.gate.unwaived_blocking),
    gate: {
      gate: record.gate.gate,
      verification: record.gate.verification,
      enforcement: record.gate.enforcement,
      unwaived_blocking_count: record.gate.unwaived_blocking.length,
      warnings_count: record.gate.warnings.length,
      waived_count: record.gate.waived_findings.length,
      failed_engines: record.gate.failed_engines,
      unknown_engines: record.gate.unknown_engines,
      skipped_engines: record.gate.skipped_engines,
      limitations: record.gate.limitations,
    },
    layers: record.layers.map((l) => ({
      engine: l.engine,
      status: l.status,
      duration_ms: l.duration_ms,
      findings_count: l.findings.length,
    })),
    blocking_findings: record.gate.unwaived_blocking.slice(0, 10).map(trimFindingForCompact),
    warnings_summary: record.gate.warnings.slice(0, 10).map((w) => ({
      id: w.id,
      engine: w.engine,
      code: w.code,
      title: w.title,
      ...(w.file ? { file: w.file } : {}),
    })),
    ui_plan: trimUiPlanForCompact(record.ui_plan),
    evidence_path: record.evidence_path,
  };
}

export function formatCompactRunResult(record: VerityRunRecord, verbosity: VerifyVerbosity = 'compact') {
  if (verbosity === 'summary') {
    return formatSummaryRunResult(record);
  }
  if (verbosity === 'full') {
    return {
      schema: record.schema,
      run_id: record.run_id,
      verity_version: record.verity_version,
      created_at: record.created_at,
      updated_at: record.updated_at,
      workspace_root: record.workspace_root,
      base_ref: record.base_ref,
      candidate: record.candidate,
      diff_fingerprint: record.diff_fingerprint,
      changed_files_count: record.changed_files.length,
      ...(record.coverage_summary ? { coverage_summary: record.coverage_summary } : {}),
      changed_files_sample: record.changed_files.slice(0, 20).map((f) => `${f.status}:${f.path}`),
      matched_invariants: record.matched_invariants,
      layers: record.layers.map((l) => ({
        engine: l.engine,
        status: l.status,
        duration_ms: l.duration_ms,
        findings_count: l.findings.length,
        ...(l.findings.length > 0 ? { findings: l.findings.slice(0, 20) } : {}),
        ...(l.engine === 'checks' && l.metadata?.checks ? { checks: l.metadata.checks } : {}),
        limitations: l.limitations,
      })),
      correlated_findings: record.correlated_findings,
      ui_plan: record.ui_plan,
      spector_evidence: record.spector_evidence,
      waivers: record.waivers,
      ...(record.engine_readiness
        ? {
            engine_readiness: record.engine_readiness.map((e) => ({
              engine: e.engine,
              status: e.status,
              relevant: e.relevant,
              relevance_reason: e.relevance_reason,
              ...(e.status !== 'ready' && e.recommended_action ? { recommended_action: e.recommended_action } : {}),
              ...(e.status !== 'ready' ? { install: e.install } : {}),
            })),
          }
        : {}),
      gate: record.gate,
      evidence_path: record.evidence_path,
    };
  }
  return {
    schema: record.schema,
    run_id: record.run_id,
    verity_version: record.verity_version,
    created_at: record.created_at,
    updated_at: record.updated_at,
    workspace_root: record.workspace_root,
    base_ref: record.base_ref,
    candidate: record.candidate,
    diff_fingerprint: record.diff_fingerprint,
    changed_files_count: record.changed_files.length,
    ...(record.coverage_summary ? { coverage_summary: record.coverage_summary } : {}),
    changed_files_sample: record.changed_files.slice(0, 20).map((f) => `${f.status}:${f.path}`),
    matched_invariants: record.matched_invariants,
    layers: record.layers.map((l) => ({
      engine: l.engine,
      status: l.status,
      duration_ms: l.duration_ms,
      findings_count: l.findings.length,
      ...(l.findings.length > 0 ? { findings: l.findings.slice(0, 20).map(trimFindingForCompact) } : {}),
      ...(l.engine === 'checks' && l.metadata?.checks ? { checks: l.metadata.checks } : {}),
      limitations: l.limitations,
    })),
    correlated_findings: record.correlated_findings.map(trimFindingForCompact),
    ui_plan: trimUiPlanForCompact(record.ui_plan),
    spector_evidence: record.spector_evidence,
    waivers: record.waivers,
    ...(record.engine_readiness
      ? {
          engine_readiness: record.engine_readiness.map((e) => ({
            engine: e.engine,
            status: e.status,
            relevant: e.relevant,
            relevance_reason: e.relevance_reason,
            ...(e.status !== 'ready' && e.recommended_action ? { recommended_action: e.recommended_action } : {}),
            ...(e.status !== 'ready' ? { install: e.install } : {}),
          })),
        }
      : {}),
    gate: {
      ...record.gate,
      unwaived_blocking: record.gate.unwaived_blocking.map(trimFindingForCompact),
      warnings: record.gate.warnings.map(trimFindingForCompact),
    },
    evidence_path: record.evidence_path,
  };
}

export function formatPlanReport<
  T extends {
    target_files?: string[];
    engine_readiness?: Array<{ engine: string; status: string; relevant: boolean; recommended_action?: string }>;
    layers: Array<{ metadata?: Record<string, unknown> }>;
  },
>(
  report: T,
  verbosity: VerifyVerbosity = 'compact',
): T {
  if (verbosity === 'full') return report;
  const maxConsumers = verbosity === 'summary' ? 10 : 20;
  const maxList = verbosity === 'summary' ? 5 : 20;
  const maxTargetFiles = verbosity === 'summary' ? 15 : 30;
  const extra: Record<string, unknown> = {};
  if (Array.isArray(report.target_files) && report.target_files.length > maxTargetFiles) {
    extra.target_files = report.target_files.slice(0, maxTargetFiles);
    extra.target_files_total = report.target_files.length;
  }
  if (Array.isArray(report.engine_readiness)) {
    extra.engine_readiness = report.engine_readiness.map((e) => ({
      engine: e.engine,
      status: e.status,
      relevant: e.relevant,
      ...(e.status !== 'ready' && e.recommended_action ? { recommended_action: e.recommended_action } : {}),
    }));
  }
  return {
    ...report,
    ...extra,
    layers: report.layers.map((layer) => {
      if (!layer.metadata) return layer;
      const meta = { ...layer.metadata };
      if (Array.isArray(meta.consumers) && meta.consumers.length > maxConsumers) {
        meta.total_consumers_count = meta.consumers.length;
        meta.consumers = meta.consumers.slice(0, maxConsumers);
        meta.consumers_truncated = true;
      }
      if (Array.isArray(meta.clones) && meta.clones.length > maxList) {
        meta.total_clones_count = meta.clones.length;
        meta.clones = meta.clones.slice(0, maxList);
        meta.clones_truncated = true;
      }
      if (Array.isArray(meta.flows)) {
        if (verbosity === 'summary') {
          const count = meta.flows.length;
          meta.total_flows_count = count;
          delete meta.flows;
          if (count > 0) meta.flows_truncated = true;
        } else if (meta.flows.length > maxList) {
          meta.total_flows_count = meta.flows.length;
          meta.flows = meta.flows.slice(0, maxList);
          meta.flows_truncated = true;
        }
      }
      return { ...layer, metadata: meta };
    }),
  };
}
