import type { DriftFinding, EngineId, LayerResult, UiVerificationTarget } from '../adapters/types';
import type { EngineReadinessEntry } from '../readiness/engine-readiness';
import {
  globToRegExp,
  isAutoWaiverExpired,
  matchesAutoWaiver,
  matchesAutoWaiverShape,
  type AutoWaiverRule,
  type MatchedInvariant,
} from '../foundation/invariants';

export interface WaiverRecord {
  id: string;
  finding_id: string;
  diff_fingerprint: string;
  reason: string;
  reviewer: string;
  created_at: string;
  source?: 'explicit' | 'auto_waiver';
  expires_at?: string;
}

export interface StackedGateInput {
  diff_fingerprint: string;
  layers: LayerResult[];
  correlated_findings: DriftFinding[];
  matched_invariants: MatchedInvariant[];
  waivers: WaiverRecord[];
  auto_waivers?: AutoWaiverRule[];
  ui_plan: UiVerificationTarget[];
  changed_file_paths?: string[];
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
  const invariantFindings: DriftFinding[] = [];
  const changedPaths = input.changed_file_paths ?? [];
  const checksLayer = input.layers.find((l) => l.engine === 'checks');
  const spectorLayer = input.layers.find((l) => l.engine === 'spector');

  for (const inv of input.matched_invariants) {
    if (inv.co_change_paths?.length && changedPaths.length > 0) {
      const coMatchers = inv.co_change_paths.map(globToRegExp);
      const hasCoChange = changedPaths.some((p) => coMatchers.some((re) => re.test(p)));
      if (!hasCoChange) {
        invariantFindings.push({
          id: `invariant:co-change:${inv.id}`,
          engine: 'invariants',
          severity: inv.severity,
          code: 'INVARIANT_MATCHED',
          title: `Invariant '${inv.id}' requires co-change matching [${inv.co_change_paths.join(', ')}]`,
          file: inv.matched_files[0],
          related_files: inv.matched_files,
          detail: `${inv.rule} Changed files matched ${inv.paths.join(', ')}, but none matched co_change_paths.`,
          remediation: `Update a matching file in [${inv.co_change_paths.join(', ')}] or record a justified waiver for '${`invariant:co-change:${inv.id}`}'.`,
        });
      }
    }

    if (inv.require_checks?.length) {
      const checkDetails = Array.isArray(checksLayer?.metadata?.checks)
        ? (checksLayer!.metadata!.checks as Array<{ id?: string; status?: string }>)
        : [];
      for (const reqCheck of inv.require_checks) {
        const matchedCheck = checkDetails.find((c) => c.id === reqCheck);
        if (!matchedCheck || matchedCheck.status !== 'PASS') {
          invariantFindings.push({
            id: `invariant:check:${inv.id}:${reqCheck}`,
            engine: 'invariants',
            severity: inv.severity,
            code: 'INVARIANT_MATCHED',
            title: `Invariant '${inv.id}' requires check '${reqCheck}' to PASS`,
            file: inv.matched_files[0],
            related_files: inv.matched_files,
            detail: `${inv.rule} Check '${reqCheck}' status is '${matchedCheck?.status ?? 'NOT_CONFIGURED'}'.`,
            remediation: `Configure and pass check '${reqCheck}' in .verity/config.json, or record a waiver.`,
          });
        }
      }
    }

    if (inv.require_spector) {
      const spectorPassedOrRan = spectorLayer?.status === 'PASS' || spectorLayer?.status === 'FAIL';
      if (!spectorPassedOrRan) {
        invariantFindings.push({
          id: `invariant:spector:${inv.id}`,
          engine: 'invariants',
          severity: inv.severity,
          code: 'INVARIANT_MATCHED',
          title: `Invariant '${inv.id}' requires live Spector UI verification`,
          file: inv.matched_files[0],
          related_files: inv.matched_files,
          detail: `${inv.rule} Live Spector evidence has not been attached to this run.`,
          remediation: `Verify UI with Spector MCP and attach via verity_record_evidence, or record a waiver.`,
        });
      }
    }
  }

  const allFindings: DriftFinding[] = [
    ...input.layers.flatMap((l) => l.findings),
    ...input.correlated_findings,
    ...invariantFindings,
  ];

  // Match waivers strictly against both finding_id AND current diff_fingerprint,
  // or via rule-based auto_waivers configured in .verity/invariants.yml.
  const activeWaiversByFinding = new Map<string, WaiverRecord>();
  for (const waiver of input.waivers) {
    if (waiver.diff_fingerprint === input.diff_fingerprint) {
      activeWaiversByFinding.set(waiver.finding_id, waiver);
    }
  }

  const autoWaiverRules = input.auto_waivers ?? [];
  const expiredWaiverWarnings = new Map<string, DriftFinding>();
  const now = new Date();
  const resolveWaiverForTarget = (target: {
    id: string;
    engine?: string;
    title?: string;
    detail?: string;
    file?: string;
  }): WaiverRecord | undefined => {
    const explicit = activeWaiversByFinding.get(target.id);
    if (explicit) return { ...explicit, source: explicit.source ?? 'explicit' };
    for (const rule of autoWaiverRules) {
      if (matchesAutoWaiver(rule, target, changedPaths, now)) {
        return {
          id: `auto-waiver:${rule.id}`,
          finding_id: target.id,
          diff_fingerprint: input.diff_fingerprint,
          reason: rule.reason,
          reviewer: 'invariants.yml:auto_waivers',
          created_at: now.toISOString(),
          source: 'auto_waiver',
          ...(rule.expires_at ? { expires_at: rule.expires_at } : {}),
        };
      }
      if (isAutoWaiverExpired(rule, now) && matchesAutoWaiverShape(rule, target, changedPaths)) {
        const warnKey = `${rule.id}:${target.id}`;
        if (!expiredWaiverWarnings.has(warnKey)) {
          expiredWaiverWarnings.set(warnKey, {
            id: `waiver:expired:${rule.id}:${target.id}`,
            engine: 'invariants',
            severity: 'warning',
            code: 'WAIVER_APPLIED',
            title: `Auto-waiver '${rule.id}' expired on ${rule.expires_at} and was not applied`,
            file: target.file,
            detail: `Auto-waiver rule '${rule.id}' matched '${target.id}' but expired on ${rule.expires_at}.`,
            remediation: `Fix the underlying finding '${target.id}' or renew 'auto_waivers[${rule.id}].expires_at' with justification.`,
          });
        }
      }
    }
    return undefined;
  };

  const unwaivedBlocking: DriftFinding[] = [];
  const warnings: DriftFinding[] = [];
  const waivedFindings: Array<{ finding: DriftFinding; waiver: WaiverRecord }> = [];
  const seenWaivedFindingIds = new Set<string>();
  const recordWaived = (finding: DriftFinding, waiver: WaiverRecord): void => {
    if (seenWaivedFindingIds.has(finding.id)) return;
    seenWaivedFindingIds.add(finding.id);
    waivedFindings.push({ finding, waiver });
  };

  for (const finding of allFindings) {
    if (finding.severity === 'blocking') {
      const waiver = resolveWaiverForTarget(finding);
      if (waiver) {
        recordWaived(finding, waiver);
      } else {
        unwaivedBlocking.push(finding);
      }
    } else if (finding.severity === 'warning') {
      warnings.push(finding);
    }
  }
  for (const expiredWarning of expiredWaiverWarnings.values()) {
    warnings.push(expiredWarning);
  }

  const failedEngines: EngineId[] = [];
  const unknownEngines: EngineId[] = [];
  const skippedEngines: EngineId[] = [];
  const explicitlyWaivedUnknownEngines = new Set<EngineId>();

  for (const layer of input.layers) {
    if (layer.status === 'SKIPPED') {
      skippedEngines.push(layer.engine);
    } else if (layer.status === 'UNKNOWN') {
      const engineUnknownWaiver = resolveWaiverForTarget({
        id: `engine:unknown:${layer.engine}`,
        engine: layer.engine,
        title: `Engine '${layer.engine}' returned UNKNOWN`,
        detail: layer.limitations.join(', '),
      });
      const matchedFindingWaivers = layer.findings.map((f) => ({
        finding: f,
        waiver: resolveWaiverForTarget(f),
      }));
      const allFindingsWaived =
        layer.findings.length > 0 && matchedFindingWaivers.every((item) => Boolean(item.waiver));
      if (engineUnknownWaiver || allFindingsWaived) {
        const isAllowedUnknownWaiver =
          (engineUnknownWaiver && engineUnknownWaiver.source !== 'auto_waiver') ||
          allFindingsWaived;
        if (isAllowedUnknownWaiver) {
          explicitlyWaivedUnknownEngines.add(layer.engine);
        }
        for (const item of matchedFindingWaivers) {
          if (item.waiver) {
            recordWaived(item.finding, item.waiver);
          }
        }
      } else {
        unknownEngines.push(layer.engine);
      }
    } else if (layer.status === 'FAIL') {
      // If every blocking finding in this layer was validly waived, don't fail the layer.
      const layerUnwaived = layer.findings.some(
        (f) => f.severity === 'blocking' && !resolveWaiverForTarget(f),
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

  // Detect zero-engine runs on non-empty diffs when at least one engine is relevant (or readiness wasn't supplied),
  // while treating pure non-code/docs/config/asset diffs with zero relevant engines as PASS (not_applicable_to_diff).
  // Auto-waived UNKNOWN layers must NOT satisfy ranActiveEngine; only explicit manual waivers may.
  const ranActiveEngine = input.layers.some((layer) => {
    if (layer.engine === 'integrity') {
      return false;
    }
    if (layer.engine === 'spector') {
      return layer.status === 'PASS' || layer.status === 'FAIL';
    }
    return (
      layer.status === 'PASS' ||
      layer.status === 'WARN' ||
      layer.status === 'FAIL' ||
      explicitlyWaivedUnknownEngines.has(layer.engine)
    );
  });
  const hasRelevantEngine =
    !input.engine_readiness ||
    input.engine_readiness.length === 0 ||
    input.engine_readiness.some((entry) => entry.relevant) ||
    input.matched_invariants.length > 0;
  const notApplicableDiff =
    (input.changed_files_count ?? 0) > 0 &&
    !ranActiveEngine &&
    !hasRelevantEngine &&
    unwaivedBlocking.length === 0 &&
    failedEngines.length === 0 &&
    unknownEngines.length === 0;
  const isUnverified =
    (input.changed_files_count ?? 0) > 0 &&
    !ranActiveEngine &&
    hasRelevantEngine &&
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
      ...(notApplicableDiff ? ['no_applicable_engines_for_diff'] : []),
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
