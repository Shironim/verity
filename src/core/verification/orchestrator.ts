import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import packageMetadata from '../../../package.json';
import { AdapterInputError } from '../foundation/adapter-error';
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
import { correlateCrossEngineDrift } from './correlator';
import { inspectEngineReadiness } from '../readiness/engine-readiness';
import {
  collectGitDiff,
  listUnstagedWorkingTreeDrift,
  type GitDiffSnapshot,
} from '../foundation/git-diff';
import { collectGitPatchLines } from '../foundation/git-patch';
import { analyzeCrossLayerDrift } from './cross-layer';
import { auditVerificationIntegrity } from './integrity-audit';
import {
  loadInvariantsDocument,
  matchInvariantsForPaths,
} from '../foundation/invariants';
import type { VerificationTier } from '../foundation/types';
import { runChecksLayer } from './checks';
import { readOptionalVerificationConfig } from './config';
import {
  isValidRunId,
  loadLatestRun,
  loadRunById,
  publishRunRecord,
  RUN_SCHEMA,
  updateRunRecordAtomic,
  type AgentRole,
  type RunProvenance,
  type VerificationCoverageSummary,
  type VerityRunRecord,
} from './evidence-store';
import { runJUnitLayer } from './junit';
import { evaluateStackedGate, type WaiverRecord } from './policy';

export {
  planVerification,
  type DiffProfile,
  type PlanAgentGuidance,
  type PlanOptions,
  type PlanReport,
} from './planner';

export interface VerifyDiffOptions {
  rootDir?: string;
  base?: string;
  candidate?: string;
  engines?: string[];
  onlyFailed?: boolean;
  carryForwardPassed?: boolean;
  tier?: VerificationTier;
  runtime?: AdapterRuntime;
  signal?: AbortSignal;
  traceId?: string;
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

async function runIntegrityLayer(
  diff: GitDiffSnapshot,
  config: Awaited<ReturnType<typeof readOptionalVerificationConfig>>,
): Promise<LayerResult> {
  const started = Date.now();
  if (config?.integrity?.enabled === false) {
    return {
      engine: 'integrity',
      status: 'SKIPPED',
      duration_ms: 0,
      findings: [],
      limitations: ['integrity_disabled_in_config'],
    };
  }
  if (diff.changed_files.length === 0) {
    return {
      engine: 'integrity',
      status: 'PASS',
      duration_ms: Date.now() - started,
      findings: [],
      limitations: [],
    };
  }
  const patchPaths = diff.changed_files.filter((f) => f.status !== 'D').map((f) => f.path);
  const { patches, truncated, omitted_count } = await collectGitPatchLines(diff, patchPaths);
  const antiTheater = auditVerificationIntegrity(diff, patches, config?.integrity);
  const crossLayer = await analyzeCrossLayerDrift(diff, patches, config?.integrity);
  const findings = [...antiTheater, ...crossLayer];
  const hasBlocking = findings.some((f) => f.severity === 'blocking');
  const status = hasBlocking ? 'FAIL' : findings.length > 0 ? 'WARN' : 'PASS';
  return {
    engine: 'integrity',
    status,
    duration_ms: Date.now() - started,
    findings,
    limitations: truncated ? ['integrity_patch_truncated'] : [],
    metadata: {
      anti_theater_count: antiTheater.length,
      cross_layer_count: crossLayer.length,
      ...(truncated ? { patch_truncated: true, patch_omitted_count: omitted_count } : {}),
    },
  };
}

function buildCoverageSummary(layers: LayerResult[]): VerificationCoverageSummary {
  const checksLayer = layers.find((l) => l.engine === 'checks');
  const checkDetails = Array.isArray(checksLayer?.metadata?.checks)
    ? (checksLayer!.metadata!.checks as Array<{ status?: string }>)
    : [];
  let runtimePassed = checkDetails.filter((c) => c.status === 'PASS').length;
  let runtimeFailed = checkDetails.filter((c) => c.status === 'FAIL').length;
  const runtimeSkipped = checkDetails.filter((c) => c.status === 'SKIPPED').length;

  const junitLayer = layers.find((l) => l.engine === 'junit');
  if (junitLayer?.status === 'PASS') runtimePassed += 1;
  else if (junitLayer?.status === 'FAIL') runtimeFailed += 1;

  const integrityLayer = layers.find((l) => l.engine === 'integrity');
  const antiTheaterFindings = typeof integrityLayer?.metadata?.anti_theater_count === 'number'
    ? integrityLayer.metadata.anti_theater_count
    : 0;
  const crossLayerFindings = typeof integrityLayer?.metadata?.cross_layer_count === 'number'
    ? integrityLayer.metadata.cross_layer_count
    : 0;

  const enhancerIds: EngineId[] = ['septum', 'strata', 'openapi', 'spector'];
  const enhancersActive = layers
    .filter((l) => enhancerIds.includes(l.engine) && l.status !== 'SKIPPED' && l.status !== 'UNKNOWN')
    .map((l) => l.engine);

  return {
    provenance: enhancersActive.length > 0 ? 'enhanced' : 'standalone',
    runtime_checks_passed: runtimePassed,
    runtime_checks_failed: runtimeFailed,
    runtime_checks_skipped: runtimeSkipped,
    anti_theater_findings: antiTheaterFindings,
    cross_layer_findings: crossLayerFindings,
    enhancers_active: enhancersActive,
  };
}

const VALID_AGENT_ROLES = new Set<AgentRole>(['orchestrator', 'worker', 'reviewer', 'human']);

function collectRunProvenance(workspaceRoot: string, repoRoot: string): RunProvenance | undefined {
  const agentId = process.env.VERITY_AGENT_ID?.trim() || undefined;
  const sessionId = process.env.VERITY_SESSION_ID?.trim() || undefined;
  const rawRole = process.env.VERITY_AGENT_ROLE?.trim() as AgentRole | undefined;
  const role = rawRole && VALID_AGENT_ROLES.has(rawRole) ? rawRole : undefined;
  const worktree = workspaceRoot !== repoRoot ? workspaceRoot : undefined;
  if (!agentId && !sessionId && !role && !worktree) return undefined;
  return {
    ...(agentId ? { agent_id: agentId.slice(0, 128) } : {}),
    ...(sessionId ? { session_id: sessionId.slice(0, 128) } : {}),
    ...(role ? { role } : {}),
    ...(worktree ? { worktree } : {}),
  };
}

export async function runDiffVerification(options: VerifyDiffOptions = {}): Promise<VerityRunRecord> {
  if (options.tier !== undefined && options.tier !== 'fast' && options.tier !== 'full') {
    throw new AdapterInputError(`Unsupported verification tier '${String(options.tier)}'. Choose: fast, full.`);
  }
  const tier: VerificationTier = options.tier === 'fast' ? 'fast' : 'full';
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

  const extraLimitations: string[] = [];
  let carriedForwardRunId: string | undefined;
  const carriedForwardLayers = new Map<string, LayerResult>();
  let engineFilter = options.engines?.length ? new Set(options.engines.map((e) => e.trim().toLowerCase())) : undefined;
  if (options.onlyFailed && !engineFilter) {
    const latestRun = await loadLatestRun(workspaceRoot);
    if (
      latestRun !== 'NOT_FOUND' &&
      latestRun !== 'INVALID' &&
      latestRun.base_sha === diff.base_sha &&
      latestRun.candidate === diff.candidate
    ) {
      const failedEngines = latestRun.layers
        .filter(
          (l) =>
            l.status === 'FAIL' ||
            l.status === 'UNKNOWN' ||
            (l.status === 'WARN' && l.findings.some((f) => f.severity === 'blocking')),
        )
        .map((l) => l.engine.toLowerCase());
      if (failedEngines.length > 0) {
        engineFilter = new Set(failedEngines);
        extraLimitations.push(`only_failed_from_run:${latestRun.run_id}`);
        if (options.carryForwardPassed) {
          carriedForwardRunId = latestRun.run_id;
          for (const prevLayer of latestRun.layers) {
            if (prevLayer.status === 'PASS') {
              carriedForwardLayers.set(prevLayer.engine.toLowerCase(), prevLayer);
            }
          }
        }
      } else {
        extraLimitations.push('only_failed_fallback_full');
      }
    } else {
      extraLimitations.push('only_failed_fallback_full');
    }
  }
  const unstagedDrift = diff.candidate === 'staged' ? await listUnstagedWorkingTreeDrift(workspaceRoot) : [];
  const staticAdapters = [septumAdapter, strataAdapter, openapiAdapter];

  const layerPromises: Array<Promise<LayerResult>> = staticAdapters.map(async (adapter): Promise<LayerResult> => {
    if (engineFilter && !engineFilter.has(adapter.id)) {
      const carried = carriedForwardLayers.get(adapter.id);
      if (carried && carriedForwardRunId) {
        return {
          ...carried,
          limitations: [...carried.limitations, `carried_forward_from_run:${carriedForwardRunId}`],
        };
      }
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
    return adapter.execute({ diff, config, runtime, mode: 'verify', signal: options.signal, traceId: options.traceId });
  });

  const carryForwardIfAvailable = (engine: EngineId): LayerResult | undefined => {
    const carried = carriedForwardLayers.get(engine);
    if (!carried || !carriedForwardRunId) return undefined;
    return {
      ...carried,
      limitations: [...carried.limitations, `carried_forward_from_run:${carriedForwardRunId}`],
    };
  };

  if (config?.checks.length && (!engineFilter || engineFilter.has('checks'))) {
    layerPromises.push(
      unstagedDrift.length > 0
        ? Promise.resolve(buildStagedDriftLayer('checks', unstagedDrift))
        : runChecksLayer(workspaceRoot, config, options.signal, diff.changed_files.map((c) => c.path), tier),
    );
  } else if (engineFilter && !engineFilter.has('checks')) {
    const carried = carryForwardIfAvailable('checks');
    if (carried) layerPromises.push(Promise.resolve(carried));
  }
  if (config?.runner && (!engineFilter || engineFilter.has('junit'))) {
    layerPromises.push(
      unstagedDrift.length > 0
        ? Promise.resolve(buildStagedDriftLayer('junit', unstagedDrift))
        : runJUnitLayer(workspaceRoot, config.runner, options.signal),
    );
  } else if (engineFilter && !engineFilter.has('junit')) {
    const carried = carryForwardIfAvailable('junit');
    if (carried) layerPromises.push(Promise.resolve(carried));
  }
  if (!engineFilter || engineFilter.has('integrity')) {
    layerPromises.push(runIntegrityLayer(diff, config));
  } else {
    const carried = carryForwardIfAvailable('integrity');
    if (carried) layerPromises.push(Promise.resolve(carried));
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
    extra_limitations: [
      ...correlation.limitations,
      ...extraLimitations,
      ...(diff.changed_files.length === 0 ? ['empty_diff_no_changes'] : []),
      ...(engineFilter && engineFilter.size > 0 ? ['partial_engine_filter'] : []),
    ],
  });

  const provenance = collectRunProvenance(workspaceRoot, diff.repo_root);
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
    tier,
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
    coverage_summary: buildCoverageSummary(layers),
    ...(provenance ? { provenance } : {}),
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
      coverage_summary: buildCoverageSummary(layers),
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
  if (options.runId && !isValidRunId(options.runId)) {
    throw new AdapterInputError(`Invalid runId format '${options.runId}'; expected UUID.`);
  }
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
