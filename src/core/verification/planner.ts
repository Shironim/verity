import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  createDefaultAdapterRuntime,
  septumAdapter,
  strataAdapter,
  type AdapterRuntime,
  type LayerResult,
} from '../adapters';
import { AdapterInputError } from '../foundation/adapter-error';
import {
  classifyChangedFiles,
  collectGitDiff,
  type ChangedFileEntry,
  type GitDiffSnapshot,
} from '../foundation/git-diff';
import { collectGitPatchLines } from '../foundation/git-patch';
import {
  loadInvariantsDocument,
  matchInvariantsForPaths,
  type MatchedInvariant,
} from '../foundation/invariants';
import { isWithin, normalizeWorkspaceRelPath } from '../foundation/workspace-files';
import { inspectEngineReadiness, type EngineReadinessEntry } from '../readiness/engine-readiness';
import { resolveCheckTier, shouldRunCheckForChangedFiles } from './checks';
import { readOptionalVerificationConfig } from './config';
import { analyzeCrossLayerDrift } from './cross-layer';

export interface PlanOptions {
  rootDir?: string;
  files?: string[];
  query?: string;
  runtime?: AdapterRuntime;
  traceId?: string;
}

export type DiffProfile = 'backend_only' | 'frontend_only' | 'fullstack' | 'non_code';

export interface PlanAgentGuidance {
  diff_profile: DiffProfile;
  recommended_checks: string[];
  co_change_reminders: string[];
  requires_spector: boolean;
  spector_recommended: boolean;
  next_actions: string[];
}

export interface PlanReport {
  workspace_root: string;
  target_files: string[];
  matched_invariants: MatchedInvariant[];
  layers: LayerResult[];
  engine_readiness: EngineReadinessEntry[];
  agent_guidance: PlanAgentGuidance;
  limitations: string[];
}

function classifyDiffProfile(diff: GitDiffSnapshot | undefined): DiffProfile {
  if (!diff) return 'non_code';
  const hasUi = diff.buckets.ui_files.length > 0;
  const hasBackendOrApi =
    diff.buckets.openapi_files.length > 0
    || diff.buckets.backend_files.some((p) => !diff.buckets.ui_files.includes(p));
  if (hasUi && hasBackendOrApi) return 'fullstack';
  if (hasUi) return 'frontend_only';
  if (hasBackendOrApi || diff.buckets.js_ts_files.length > 0 || diff.buckets.test_files.length > 0) return 'backend_only';
  return 'non_code';
}

function buildPlanAgentGuidance(
  diff: GitDiffSnapshot | undefined,
  targetFiles: string[],
  matchedInvariants: MatchedInvariant[],
  config: Awaited<ReturnType<typeof readOptionalVerificationConfig>>,
  layers: LayerResult[] = [],
): PlanAgentGuidance {
  const diff_profile = classifyDiffProfile(diff);
  const matchingChecks = (config?.checks ?? []).filter((chk) => shouldRunCheckForChangedFiles(chk, targetFiles));
  const recommended_checks = matchingChecks.map((chk) => chk.id);
  const fastChecks = matchingChecks.filter((chk) => resolveCheckTier(chk) === 'fast').map((chk) => chk.id);
  const fullOnlyChecks = matchingChecks.filter((chk) => resolveCheckTier(chk) === 'full').map((chk) => chk.id);

  const targetSet = new Set(targetFiles);
  const co_change_reminders = [...new Set(
    matchedInvariants.flatMap((inv) => inv.co_change_paths ?? []).filter((p) => !targetSet.has(p)),
  )];

  const affectedRoutes = layers.flatMap((l) =>
    Array.isArray(l.metadata?.affected_routes) ? (l.metadata.affected_routes as string[]) : [],
  );
  const requires_spector = Boolean(
    matchedInvariants.some((inv) => inv.require_spector)
    || (config?.engines?.spector?.required_for_ui && (diff?.buckets.ui_files.length ?? 0) > 0),
  );
  const spector_recommended =
    requires_spector
    || (diff?.buckets.ui_files.length ?? 0) > 0
    || affectedRoutes.length > 0;

  const next_actions: string[] = [];
  if (co_change_reminders.length > 0) {
    next_actions.push(`Review co-change paths required by invariants: ${co_change_reminders.slice(0, 5).join(', ')}`);
  }
  if (recommended_checks.length > 0) {
    if (fullOnlyChecks.length > 0 && fastChecks.length > 0) {
      next_actions.push(
        `Targeted checks: ${fastChecks.slice(0, 4).join(', ')} (tier: fast); ${fullOnlyChecks.slice(0, 3).join(', ')} (tier: full only).`,
      );
    } else if (fullOnlyChecks.length > 0) {
      next_actions.push(`Targeted checks (tier: full only): ${fullOnlyChecks.slice(0, 5).join(', ')}`);
    } else {
      next_actions.push(`Targeted checks that will run for this diff: ${recommended_checks.slice(0, 5).join(', ')}`);
    }
  }
  if (requires_spector) {
    next_actions.push('UI changes require live Spector verification (concrete route URL + screenshot) via verity_record_evidence.');
  } else if (spector_recommended) {
    next_actions.push('UI files or affected routes detected; live Spector verification is recommended after edits (non-blocking).');
  }
  if (targetFiles.length > 0) {
    next_actions.push('Run verity_verify once edits are complete before committing or finishing.');
  }

  return {
    diff_profile,
    recommended_checks,
    co_change_reminders,
    requires_spector,
    spector_recommended,
    next_actions: next_actions.slice(0, 4),
  };
}

/**
 * Performs pre-edit verification triage across invariants, static engines, and standalone cross-layer hints.
 */
export async function planVerification(options: PlanOptions = {}): Promise<PlanReport> {
  const workspaceRoot = await realpath(options.rootDir ?? process.cwd());
  const runtime = options.runtime ?? createDefaultAdapterRuntime();
  const config = await readOptionalVerificationConfig(workspaceRoot);
  const invariantsDoc = await loadInvariantsDocument(workspaceRoot);
  const invariants = invariantsDoc.invariants;

  const requestedFiles = (options.files ?? [])
    .map((f) => {
      const abs = resolve(workspaceRoot, f);
      if (!isWithin(workspaceRoot, abs)) throw new AdapterInputError(`Target file '${f}' is outside the workspace.`);
      return normalizeWorkspaceRelPath(workspaceRoot, abs);
    })
    .filter(Boolean);

  // If no explicit files were passed, inspect working-tree diff files if inside a git repo.
  let targetFiles = [...new Set(requestedFiles)];
  let syntheticDiff: GitDiffSnapshot | undefined;
  if (targetFiles.length === 0) {
    try {
      syntheticDiff = await collectGitDiff(workspaceRoot, 'HEAD', 'working-tree');
      targetFiles = syntheticDiff.changed_files.map((c) => c.path);
    } catch {
      targetFiles = [];
    }
  } else {
    const syntheticEntries: ChangedFileEntry[] = targetFiles.map((p) => ({
      path: p,
      status: 'M',
      added_lines: 0,
      removed_lines: 0,
    }));
    syntheticDiff = {
      workspace_root: workspaceRoot,
      repo_root: workspaceRoot,
      base_ref: 'HEAD',
      base_sha: '0'.repeat(40),
      candidate: 'working-tree',
      candidate_sha: null,
      diff_fingerprint: '0'.repeat(64),
      changed_files: syntheticEntries,
      buckets: classifyChangedFiles(syntheticEntries),
    };
  }

  const matchedInvariants = matchInvariantsForPaths(invariants, targetFiles, invariantsDoc.exempt_paths);
  const engineReadiness = inspectEngineReadiness({
    workspaceRoot,
    config,
    diff: syntheticDiff,
    runtime,
  });
  const layers: LayerResult[] = [];
  let standaloneReminders: string[] = [];
  if (syntheticDiff && targetFiles.length > 0) {
    const preflightAdapters = [septumAdapter, strataAdapter].filter((a) => a.shouldRun(syntheticDiff!, config));
    const ran = await Promise.all(preflightAdapters.map((a) => a.execute({ diff: syntheticDiff!, config, runtime, mode: 'plan', traceId: options.traceId })));
    layers.push(...ran);

    const patchResult = syntheticDiff.diff_fingerprint !== '0'.repeat(64)
      ? await collectGitPatchLines(syntheticDiff, targetFiles)
      : undefined;
    const crossFindings = await analyzeCrossLayerDrift(syntheticDiff, patchResult?.patches ?? new Map(), config?.integrity);
    standaloneReminders = crossFindings.flatMap((f) => f.related_files ?? []).filter(Boolean);
  }

  const agent_guidance = buildPlanAgentGuidance(syntheticDiff, targetFiles, matchedInvariants, config, layers);
  if (standaloneReminders.length > 0) {
    agent_guidance.co_change_reminders = [...new Set([...agent_guidance.co_change_reminders, ...standaloneReminders])];
  }

  return {
    workspace_root: workspaceRoot,
    target_files: targetFiles,
    matched_invariants: matchedInvariants,
    layers,
    engine_readiness: engineReadiness,
    agent_guidance,
    limitations: [
      'pre_edit_triage_does_not_execute_tests_or_live_ui',
      ...layers.flatMap((l) => l.limitations),
    ],
  };
}
