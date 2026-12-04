import type { DriftFinding, EngineId, LayerResult, UiVerificationTarget } from '../adapters/types';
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
}

export interface StackedGateResult {
  gate: 'ALLOW' | 'BLOCK';
  verification: 'PASS' | 'FAIL' | 'UNKNOWN';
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

  const verification: StackedGateResult['verification'] =
    unwaivedBlocking.length > 0 || failedEngines.length > 0
      ? 'FAIL'
      : unknownEngines.length > 0
        ? 'UNKNOWN'
        : 'PASS';

  const limitations = [
    ...new Set([
      'advisory_local_and_ci_gate',
      ...input.layers.flatMap((l) => l.limitations),
      ...(input.ui_plan.length > 0 ? ['ui_verification_requires_live_spector_evidence'] : []),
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
