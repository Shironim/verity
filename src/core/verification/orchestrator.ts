import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import packageMetadata from '../../../package.json';
import { AdapterInputError } from '../adapter-error';
import {
  createDefaultAdapterRuntime,
  openapiAdapter,
  septumAdapter,
  strataAdapter,
  type AdapterRuntime,
  type EngineId,
  type LayerResult,
} from '../adapters';
import { evaluateSpectorLayer, normalizeSpectorEvidence, validateSpectorEvidenceTarget, type SpectorEvidenceInput } from '../adapters/spector';
import { correlateCrossEngineDrift } from '../correlator';
import { inspectEngineReadiness, type EngineReadinessEntry } from '../engine-readiness';
import { classifyChangedFiles, collectGitDiff, listUnstagedWorkingTreeDrift, type ChangedFileEntry, type GitDiffSnapshot } from '../git-diff';
import {
  loadInvariantsDocument,
  matchInvariantsForPaths,
  type MatchedInvariant,
} from '../invariants';
import { isWithin, normalizeWorkspaceRelPath } from '../workspace-files';
import { runChecksLayer } from './checks';
import { readOptionalVerificationConfig } from './config';
import {
  loadLatestRun,
  loadRunById,
  publishRunRecord,
  RUN_SCHEMA,
  updateRunRecordAtomic,
  type VerityRunRecord,
} from './evidence-store';
import { runJUnitLayer } from './junit';
import { evaluateStackedGate, type WaiverRecord } from './policy';

export interface PlanOptions {
  rootDir?: string;
  files?: string[];
  query?: string;
  runtime?: AdapterRuntime;
}

export interface PlanReport {
  workspace_root: string;
  target_files: string[];
  matched_invariants: MatchedInvariant[];
  layers: LayerResult[];
  engine_readiness: EngineReadinessEntry[];
  limitations: string[];
}

export interface VerifyDiffOptions {
  rootDir?: string;
  base?: string;
  candidate?: string;
  engines?: string[];
  runtime?: AdapterRuntime;
  signal?: AbortSignal;
}

export interface RecordEvidenceOptions {
  rootDir?: string;
  runId: string;
  spector?: SpectorEvidenceInput;
  waiver?: {
    finding_id: string;
    reason: string;
    reviewer: string;
  };
}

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
  if (syntheticDiff && targetFiles.length > 0) {
    const preflightAdapters = [septumAdapter, strataAdapter].filter((a) => a.shouldRun(syntheticDiff!, config));
    const ran = await Promise.all(preflightAdapters.map((a) => a.execute({ diff: syntheticDiff!, config, runtime, mode: 'plan' })));
    layers.push(...ran);
  }

  return {
    workspace_root: workspaceRoot,
    target_files: targetFiles,
    matched_invariants: matchedInvariants,
    layers,
    engine_readiness: engineReadiness,
    limitations: [
      'pre_edit_triage_does_not_execute_tests_or_live_ui',
      ...layers.flatMap((l) => l.limitations),
    ],
  };
}

function buildStagedDriftLayer(engine: EngineId, driftPaths: string[]): LayerResult {
  const sample = driftPaths.slice(0, 5).join(', ');
  return {
    engine,
    status: 'UNKNOWN',
    duration_ms: 0,
    findings: [
      {
        id: `${engine}:staged-working-tree-drift`,
        engine,
        severity: 'blocking',
        code: 'STAGED_WORKING_TREE_DRIFT',
        title: `Cannot verify staged snapshot with ${engine}: working tree differs from Git index`,
        file: driftPaths[0],
        related_files: driftPaths.slice(0, 10),
        detail: `Working tree has unstaged edits on ${driftPaths.length} tracked file(s) (${sample}). ${engine} reads working-tree files, so staged verification is blocked fail-closed.`,
        remediation: 'Stage or stash unstaged edits so the working tree matches the Git index, then re-run `verity verify --candidate staged`.',
      },
    ],
    limitations: ['staged_working_tree_drift'],
  };
}

export async function runDiffVerification(options: VerifyDiffOptions = {}): Promise<VerityRunRecord> {
  const workspaceRoot = await realpath(options.rootDir ?? process.cwd());
  const baseRef = options.base?.trim() || 'HEAD';
  const candidate = options.candidate?.trim() || 'working-tree';
  const runtime = options.runtime ?? createDefaultAdapterRuntime();

  const config = await readOptionalVerificationConfig(workspaceRoot);
  const diff = await collectGitDiff(workspaceRoot, baseRef, candidate);
  const invariantsDoc = await loadInvariantsDocument(workspaceRoot);
  const matchedInvariants = matchInvariantsForPaths(
    invariantsDoc.invariants,
    diff.changed_files.map((c) => c.path),
    invariantsDoc.exempt_paths,
  );
  const engineReadiness = inspectEngineReadiness({
    workspaceRoot,
    config,
    diff,
    runtime,
  });

  const engineFilter = options.engines?.length ? new Set(options.engines.map((e) => e.trim().toLowerCase())) : undefined;
  const unstagedDrift = diff.candidate === 'staged' ? await listUnstagedWorkingTreeDrift(workspaceRoot) : [];
  const staticAdapters = [septumAdapter, strataAdapter, openapiAdapter];

  const layerPromises: Array<Promise<LayerResult>> = staticAdapters.map(async (adapter): Promise<LayerResult> => {
    if (engineFilter && !engineFilter.has(adapter.id)) {
      return {
        engine: adapter.id,
        status: 'SKIPPED',
        duration_ms: 0,
        findings: [],
        limitations: [`skipped_by_engine_filter`],
      };
    }
    const readiness = engineReadiness.find((entry) => entry.engine === adapter.id);
    const shouldSkipByReadiness = Boolean(readiness && !readiness.relevant && adapter.id !== 'openapi');
    if (shouldSkipByReadiness || !adapter.shouldRun(diff, config)) {
      const skipReason = readiness?.status === 'disabled'
        ? 'engine_disabled_in_config'
        : readiness?.relevant && readiness.status === 'needs_init'
          ? 'engine_not_indexed'
          : readiness?.relevant && readiness.status === 'missing'
            ? 'engine_not_installed'
            : 'not_applicable_to_diff';
      return {
        engine: adapter.id,
        status: 'SKIPPED',
        duration_ms: 0,
        findings: [],
        limitations: [skipReason],
      };
    }
    if ((adapter.id === 'strata' || (adapter.id === 'septum' && diff.unborn_head)) && unstagedDrift.length > 0) {
      return buildStagedDriftLayer(adapter.id, unstagedDrift);
    }
    return adapter.execute({ diff, config, runtime, mode: 'verify', signal: options.signal });
  });

  if (config?.checks.length && (!engineFilter || engineFilter.has('checks'))) {
    layerPromises.push(
      unstagedDrift.length > 0
        ? Promise.resolve(buildStagedDriftLayer('checks', unstagedDrift))
        : runChecksLayer(workspaceRoot, config, options.signal, diff.changed_files.map((c) => c.path)),
    );
  }
  if (config?.runner && (!engineFilter || engineFilter.has('junit'))) {
    layerPromises.push(
      unstagedDrift.length > 0
        ? Promise.resolve(buildStagedDriftLayer('junit', unstagedDrift))
        : runJUnitLayer(workspaceRoot, config.runner, options.signal),
    );
  }

  const layers = await Promise.all(layerPromises);
  const correlation = correlateCrossEngineDrift(diff, layers, {
    spectorBaseUrl: config?.engines?.spector?.base_url,
    openapiServiceOrigins: config?.engines?.openapi?.service_origins,
  });

  const spectorEnabled = config?.engines?.spector?.enabled !== false && (!engineFilter || engineFilter.has('spector'));
  if (spectorEnabled) {
    const spectorLayer = evaluateSpectorLayer(
      correlation.ui_plan,
      [],
      Boolean(config?.engines?.spector?.required_for_ui),
      config?.engines?.spector?.base_url,
    );
    layers.push(spectorLayer);
  }

  const gate = evaluateStackedGate({
    diff_fingerprint: diff.diff_fingerprint,
    layers,
    correlated_findings: correlation.findings,
    matched_invariants: matchedInvariants,
    waivers: [],
    auto_waivers: invariantsDoc.auto_waivers,
    ui_plan: correlation.ui_plan,
    changed_file_paths: diff.changed_files.map((c) => c.path),
    changed_files_count: diff.changed_files.length,
    engine_readiness: engineReadiness,
    extra_limitations: correlation.limitations,
  });

  const runId = randomUUID();
  const now = new Date().toISOString();
  const record: VerityRunRecord = {
    schema: RUN_SCHEMA,
    run_id: runId,
    verity_version: packageMetadata.version,
    created_at: now,
    updated_at: now,
    workspace_root: workspaceRoot,
    base_ref: diff.base_ref,
    base_sha: diff.base_sha,
    candidate: diff.candidate,
    candidate_sha: diff.candidate_sha,
    diff_fingerprint: diff.diff_fingerprint,
    ...(diff.content_fingerprint ? { content_fingerprint: diff.content_fingerprint } : {}),
    changed_files: diff.changed_files,
    matched_invariants: matchedInvariants,
    layers,
    correlated_findings: correlation.findings,
    ui_plan: correlation.ui_plan,
    spector_evidence: [],
    waivers: [],
    engine_readiness: engineReadiness,
    gate,
    evidence_path: `.verity/runs/${runId}.json`,
  };

  await publishRunRecord(workspaceRoot, record);
  return record;
}

export async function recordRunEvidence(options: RecordEvidenceOptions): Promise<VerityRunRecord> {
  const workspaceRoot = await realpath(options.rootDir ?? process.cwd());
  if (!options.spector && !options.waiver) {
    throw new AdapterInputError('Provide either spector evidence or a waiver payload.');
  }

  const normalizedSpector = options.spector ? normalizeSpectorEvidence(options.spector) : undefined;
  if (options.waiver) {
    if (!options.waiver.finding_id.trim() || !options.waiver.reason.trim() || !options.waiver.reviewer.trim()) {
      throw new AdapterInputError('Waiver requires non-empty finding_id, reason, and reviewer.');
    }
  }

  const config = await readOptionalVerificationConfig(workspaceRoot);
  const invariantsDoc = await loadInvariantsDocument(workspaceRoot);

  return updateRunRecordAtomic(workspaceRoot, options.runId, async (current) => {
    if (normalizedSpector) {
      validateSpectorEvidenceTarget(normalizedSpector, current.ui_plan, config?.engines?.spector?.base_url);
    }

    // Bind attachment strictly to the current workspace diff fingerprint inside the ledger lock so concurrent evidence writes cannot race.
    const currentDiff = await collectGitDiff(workspaceRoot, current.base_ref, current.candidate);
    if (currentDiff.diff_fingerprint !== current.diff_fingerprint) {
      throw new AdapterInputError(
        `DIFF_FINGERPRINT_MISMATCH: Workspace diff changed since run '${current.run_id}'. Re-run verity_verify before recording evidence or waivers.`,
      );
    }

    const newWaiver: WaiverRecord | undefined = options.waiver
      ? {
          id: randomUUID(),
          finding_id: options.waiver.finding_id.trim(),
          diff_fingerprint: current.diff_fingerprint,
          reason: options.waiver.reason.trim().slice(0, 1_000),
          reviewer: options.waiver.reviewer.trim().slice(0, 128),
          created_at: new Date().toISOString(),
        }
      : undefined;

    const spectorEvidence = normalizedSpector
      ? [...current.spector_evidence.filter((e) => e.route !== normalizedSpector.route), normalizedSpector]
      : current.spector_evidence;
    const waivers = newWaiver ? [...current.waivers, newWaiver] : current.waivers;

    const hasSpectorLayer = current.layers.some((l) => l.engine === 'spector');
    const spectorDisabled = config?.engines?.spector?.enabled === false;
    const layers =
      normalizedSpector || hasSpectorLayer || !spectorDisabled
        ? [
            ...current.layers.filter((l) => l.engine !== 'spector'),
            evaluateSpectorLayer(
              current.ui_plan,
              spectorEvidence,
              Boolean(config?.engines?.spector?.required_for_ui),
              config?.engines?.spector?.base_url,
            ),
          ]
        : current.layers;

    const gate = evaluateStackedGate({
      diff_fingerprint: current.diff_fingerprint,
      layers,
      correlated_findings: current.correlated_findings,
      matched_invariants: current.matched_invariants,
      waivers,
      auto_waivers: invariantsDoc.auto_waivers,
      ui_plan: current.ui_plan,
      changed_file_paths: current.changed_files.map((c) => c.path),
      changed_files_count: current.changed_files.length,
      engine_readiness: current.engine_readiness,
      extra_limitations: current.gate.limitations.filter((l) => l.startsWith('ui_plan_')),
    });

    return {
      ...current,
      updated_at: new Date().toISOString(),
      layers,
      spector_evidence: spectorEvidence,
      waivers,
      gate,
    };
  });
}

export async function getRunDossier(options: { rootDir?: string; runId?: string } = {}): Promise<{
  run: VerityRunRecord;
  stale: boolean;
  current_diff_fingerprint?: string;
}> {
  const workspaceRoot = await realpath(options.rootDir ?? process.cwd());
  const loaded = options.runId
    ? await loadRunById(workspaceRoot, options.runId)
    : await loadLatestRun(workspaceRoot);

  if (loaded === 'NOT_FOUND') {
    throw new AdapterInputError('No verification run found. Run verity verify first.');
  }
  if (loaded === 'INVALID') {
    throw new AdapterInputError('Persisted verification run evidence is corrupt or invalid.');
  }

  let currentFingerprint: string | undefined;
  let stale = false;
  try {
    const currentDiff = await collectGitDiff(workspaceRoot, loaded.base_ref, loaded.candidate);
    currentFingerprint = currentDiff.diff_fingerprint;
    stale = currentFingerprint !== loaded.diff_fingerprint;
  } catch {
    // Non-fatal if base ref disappeared; stale remains false with fingerprint unknown.
  }

  return { run: loaded, stale, current_diff_fingerprint: currentFingerprint };
}
