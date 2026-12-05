import type { DriftFinding, EngineId, LayerResult, UiVerificationTarget } from '../adapters/types';
import type { EngineReadinessEntry } from '../engine-readiness';
import type { MatchedInvariant } from '../invariants';

export interface WaiverRecord {
  id: string;
  finding_id: string;
  diff_fingerprint: string;
  reason: string;
  reviewer: string;
  created_at: string;
}

export interface StackedGateInput {
  diff_fingerprint: string;
  layers: LayerResult[];
  correlated_findings: DriftFinding[];
  matched_invariants: MatchedInvariant[];
  waivers: WaiverRecord[];
  ui_plan: UiVerificationTarget[];
  changed_files_count?: number;
  engine_readiness?: EngineReadinessEntry[];
  extra_limitations?: string[];
}

export interface StackedGateResult {
  gate: 'ALLOW' | 'BLOCK';
  verification: 'PASS' | 'FAIL' | 'UNKNOWN' | 'UNVERIFIED';
  enforcement: 'advisory';
  unwaived_blocking: DriftFinding[];
  warnings: DriftFinding[];
  waived_findings: Array<{ finding: DriftFinding; waiver: WaiverRecord }>;
  failed_engines: EngineId[];
  unknown_engines: EngineId[];
  skipped_engines: EngineId[];
  limitations: string[];
}

export function evaluateStackedGate(input: StackedGateInput): StackedGateResult {
  const allFindings: DriftFinding[] = [
    ...input.layers.flatMap((l) => l.findings),
    ...input.correlated_findings,
  ];

  // Match waivers strictly against both finding_id AND current diff_fingerprint.
  const activeWaiversByFinding = new Map<string, WaiverRecord>();
  for (const waiver of input.waivers) {
    if (waiver.diff_fingerprint === input.diff_fingerprint) {
      activeWaiversByFinding.set(waiver.finding_id, waiver);
    }
  }

  const unwaivedBlocking: DriftFinding[] = [];
  const warnings: DriftFinding[] = [];
  const waivedFindings: Array<{ finding: DriftFinding; waiver: WaiverRecord }> = [];

  for (const finding of allFindings) {
    if (finding.severity === 'blocking') {
      const waiver = activeWaiversByFinding.get(finding.id);
      if (waiver) {
        waivedFindings.push({ finding, waiver });
      } else {
        unwaivedBlocking.push(finding);
      }
    } else if (finding.severity === 'warning') {
      warnings.push(finding);
    }
  }

  const failedEngines: EngineId[] = [];
  const unknownEngines: EngineId[] = [];
  const skippedEngines: EngineId[] = [];

  for (const layer of input.layers) {
    if (layer.status === 'SKIPPED') {
      skippedEngines.push(layer.engine);
    } else if (layer.status === 'UNKNOWN') {
      unknownEngines.push(layer.engine);
    } else if (layer.status === 'FAIL') {
      // If every blocking finding in this layer was validly waived, don't fail the layer.
      const layerUnwaived = layer.findings.some(
        (f) => f.severity === 'blocking' && !activeWaiversByFinding.has(f.id),
      );
      const hasBlockingFindings = layer.findings.some((f) => f.severity === 'blocking');
      if (layerUnwaived || !hasBlockingFindings) {
        failedEngines.push(layer.engine);
      }
    }
  }

  // Enforce invariant required_engines: if a matched invariant has severity=blocking and requires an engine that was SKIPPED/UNKNOWN, escalate to UNKNOWN.
  for (const inv of input.matched_invariants) {
    if (inv.severity === 'blocking') {
      for (const reqEngine of inv.required_engines) {
        const layer = input.layers.find((l) => l.engine === reqEngine);
        if (!layer || layer.status === 'SKIPPED') {
          const eng = reqEngine as EngineId;
          if (!unknownEngines.includes(eng)) unknownEngines.push(eng);
          warnings.push({
            id: `invariant:missing-engine:${inv.id}:${reqEngine}`,
            engine: 'invariants',
            severity: 'warning',
            code: 'INVARIANT_MATCHED',
            title: `Blocking invariant '${inv.id}' requires engine '${reqEngine}' which did not run`,
            file: inv.matched_files[0],
            related_files: inv.matched_files,
            detail: inv.rule,
          });
        }
      }
    }
  }

  // Surface actionable install/init guidance for relevant engines that are missing or uninitialized.
  const actionableMissing = (input.engine_readiness ?? []).filter(
    (entry) => entry.relevant && (entry.status === 'missing' || entry.status === 'needs_init'),
  );
  for (const entry of actionableMissing) {
    const isInit = entry.status === 'needs_init';
    warnings.push({
      id: `readiness:${entry.status}:${entry.engine}`,
      engine: entry.engine,
      severity: 'warning',
      code: isInit ? 'ENGINE_NOT_INDEXED' : 'ENGINE_NOT_INSTALLED',
      title: isInit
        ? `Engine '${entry.engine}' is installed but not initialized (${entry.index_path} missing)`
        : `Engine '${entry.engine}' (${entry.package_name}) is not installed`,
      detail: `${entry.relevance_reason}. ${entry.role}.`,
      ...(entry.recommended_action ? { remediation: `Run: ${entry.recommended_action}` } : {}),
    });
  }

  // Detect zero-engine runs on non-empty diffs so Verity never returns a false ALLOW/PASS when nothing was verified.
  const ranActiveEngine = input.layers.some((layer) => {
    if (layer.engine === 'spector') {
      return layer.status === 'PASS' || layer.status === 'FAIL';
    }
    return layer.status === 'PASS' || layer.status === 'WARN' || layer.status === 'FAIL';
  });
  const isUnverified =
    (input.changed_files_count ?? 0) > 0 &&
    !ranActiveEngine &&
    unwaivedBlocking.length === 0 &&
    failedEngines.length === 0 &&
    unknownEngines.length === 0;

  if (isUnverified) {
    warnings.push({
      id: 'verity:unverified:no-engines',
      engine: 'correlator',
      severity: 'warning',
      code: 'NO_VERIFICATION_ENGINES_RAN',
      title: 'No verification engines ran for this diff (UNVERIFIED)',
      detail: 'All verification engines were skipped because required binaries/indexes are missing or no checks/runner are configured in .verity/config.json.',
      remediation: actionableMissing.length > 0
        ? `Install relevant engine(s): ${actionableMissing.map((e) => e.recommended_action).filter(Boolean).join(' ; ')}`
        : 'Install septum/strata/openapi-mcp or configure checks/runner in .verity/config.json, then re-run verity verify.',
    });
  }

  const verification: StackedGateResult['verification'] =
    unwaivedBlocking.length > 0 || failedEngines.length > 0
      ? 'FAIL'
      : unknownEngines.length > 0
        ? 'UNKNOWN'
        : isUnverified
          ? 'UNVERIFIED'
          : 'PASS';

  const limitations = [
    ...new Set([
      'advisory_local_and_ci_gate',
      ...input.layers.flatMap((l) => l.limitations),
      ...(input.extra_limitations ?? []),
      ...(input.ui_plan.length > 0 ? ['ui_verification_requires_live_spector_evidence'] : []),
      ...(isUnverified ? ['no_verification_engines_ran'] : []),
    ]),
  ].sort();

  return {
    gate: verification === 'PASS' ? 'ALLOW' : 'BLOCK',
    verification,
    enforcement: 'advisory',
    unwaived_blocking: unwaivedBlocking,
    warnings,
    waived_findings: waivedFindings,
    failed_engines: failedEngines,
    unknown_engines: unknownEngines,
    skipped_engines: skippedEngines,
    limitations,
  };
}
