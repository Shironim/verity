import { randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import packageMetadata from '../../../package.json';
import { AdapterInputError } from '../adapter-error';
import {
  createDefaultAdapterRuntime,
  openapiAdapter,
  septumAdapter,
  strataAdapter,
  type AdapterRuntime,
  type DriftFinding,
  type LayerResult,
} from '../adapters';
import { evaluateSpectorLayer, normalizeSpectorEvidence, type SpectorEvidenceInput } from '../adapters/spector';
import { correlateCrossEngineDrift } from '../correlator';
import { classifyChangedFiles, collectGitDiff, type ChangedFileEntry, type GitDiffSnapshot } from '../git-diff';
import { loadRepoInvariants, matchInvariantsForPaths, type MatchedInvariant } from '../invariants';
import { isWithin, normalizeWorkspaceRelPath, readBoundedWorkspaceFile } from '../workspace-files';
import { runCommandChecks } from './checks';
import { materializeRunnerCommand, readOptionalVerificationConfig } from './config';
import {
  ensureRunsDirectory,
  loadLatestRun,
  loadRunById,
  publishRunRecord,
  RUN_SCHEMA,
  updateRunRecordAtomic,
  type VerityRunRecord,
} from './evidence-store';
import { parseJUnitDocument } from './junit';
import { evaluateStackedGate, type WaiverRecord } from './policy';
import { executeRunner, redactKnownSecrets } from './process';
import type { JUnitCaseResult, RunnerConfig, VerificationConfig } from './types';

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

async function runJUnitLayer(
  workspaceRoot: string,
  runner: RunnerConfig,
  signal?: AbortSignal,
): Promise<LayerResult> {
  const started = Date.now();
  const junitRel = `.verity/runs/${randomUUID()}.junit.xml`;
  const command = materializeRunnerCommand(runner.command, junitRel);
  const env = { ...(process.env as Record<string, string>), ...runner.env };

  try {
    await ensureRunsDirectory(workspaceRoot);
    const proc = await executeRunner(runner, command, signal);
    if (proc.termination_reason || proc.signal_code) {
      return {
        engine: 'junit',
        status: 'UNKNOWN',
        duration_ms: Date.now() - started,
        findings: [
          {
            id: 'junit:terminated',
            engine: 'junit',
            severity: 'warning',
            code: proc.termination_reason === 'timeout' ? 'RUNNER_TIMED_OUT' : 'RUNNER_CANCELLED',
            title: `Test runner ${proc.termination_reason ?? 'signalled'}`,
            detail: redactKnownSecrets(proc.stderr || proc.stdout || 'Runner did not exit normally.', env).slice(0, 600),
          },
        ],
        limitations: ['runner_did_not_finish'],
      };
    }

    const reportPath = resolve(workspaceRoot, junitRel);
    const info = await lstat(reportPath);
    if (info.isSymbolicLink() || !info.isFile()) throw new Error('JUnit report must be a regular file.');
    const xml = (await readBoundedWorkspaceFile(reportPath, workspaceRoot, 5_000_000)).toString('utf8');
    const report = parseJUnitDocument(xml);

    const findings: DriftFinding[] = [];
    for (const err of report.suite_errors) {
      findings.push({
        id: `junit:suite:${err.suite}`,
        engine: 'junit',
        severity: 'blocking',
        code: 'JUNIT_SUITE_ERROR',
        title: `Test suite error in ${err.suite}`,
        detail: redactKnownSecrets(err.message, env),
      });
    }
    const failedCases = report.cases.filter((c: JUnitCaseResult) => c.status === 'FAILED');
    for (const fc of failedCases.slice(0, 25)) {
      findings.push({
        id: `junit:fail:${fc.id}`,
        engine: 'junit',
        severity: 'blocking',
        code: 'JUNIT_TEST_FAILED',
        title: `Test failed: ${fc.id}`,
        detail: redactKnownSecrets(fc.message ?? 'Test case failed.', env),
      });
    }
    const skippedCount = report.cases.filter((c) => c.status === 'SKIPPED').length;
    if (skippedCount > 0) {
      findings.push({
        id: 'junit:skipped',
        engine: 'junit',
        severity: 'info',
        code: 'JUNIT_TEST_SKIPPED',
        title: `${skippedCount} test case(s) skipped`,
        detail: `Runner reported ${skippedCount} skipped case(s) out of ${report.cases.length}.`,
      });
    }

    const status = findings.some((f) => f.severity === 'blocking')
      ? 'FAIL'
      : proc.exit_code !== 0
        ? 'UNKNOWN'
        : 'PASS';

    return {
      engine: 'junit',
      status,
      duration_ms: Date.now() - started,
      findings,
      limitations: ['junit_pass_does_not_prove_assertion_strength'],
      metadata: {
        total_cases: report.cases.length,
        failed_cases: failedCases.length,
        skipped_cases: skippedCount,
        exit_code: proc.exit_code,
      },
    };
  } catch (error) {
    return {
      engine: 'junit',
      status: 'UNKNOWN',
      duration_ms: Date.now() - started,
      findings: [
        {
          id: 'junit:error',
          engine: 'junit',
          severity: 'warning',
          code: 'JUNIT_REPORT_INVALID',
          title: 'JUnit test runner failed or produced an unreadable report',
          detail: redactKnownSecrets(error instanceof Error ? error.message : String(error), env).slice(0, 600),
        },
      ],
      limitations: ['junit_report_unavailable'],
    };
  }
}

async function runChecksLayer(workspaceRoot: string, config: VerificationConfig, signal?: AbortSignal): Promise<LayerResult> {
  if (config.checks.length === 0) {
    return {
      engine: 'checks',
      status: 'SKIPPED',
      duration_ms: 0,
      findings: [],
      limitations: ['no_command_checks_configured'],
    };
  }
  const started = Date.now();
  const checkResults = await runCommandChecks(workspaceRoot, config.checks, signal);
  const findings: DriftFinding[] = [];
  let anyFail = false;
  let anyUnknown = false;

  for (const chk of checkResults) {
    if (chk.status === 'FAIL') {
      if (chk.required) anyFail = true;
      findings.push({
        id: `checks:fail:${chk.id}`,
        engine: 'checks',
        severity: chk.required ? 'blocking' : 'warning',
        code: 'REQUIRED_CHECK_FAILED',
        title: `Command check '${chk.id}' (${chk.kind}) failed with exit code ${chk.exit_code ?? '?'}`,
        detail: (chk.stderr || chk.stdout || 'Check exited non-zero.').slice(0, 800),
      });
    } else if (chk.status !== 'PASS') {
      if (chk.required) anyUnknown = true;
      findings.push({
        id: `checks:unknown:${chk.id}`,
        engine: 'checks',
        severity: 'warning',
        code: 'REQUIRED_CHECK_UNKNOWN',
        title: `Command check '${chk.id}' did not complete (${chk.status})`,
        detail: chk.failure?.message || chk.reason_codes.join(', '),
      });
    }
  }

  return {
    engine: 'checks',
    status: anyFail ? 'FAIL' : anyUnknown ? 'UNKNOWN' : 'PASS',
    duration_ms: Date.now() - started,
    findings,
    limitations: ['command_checks_use_process_exit_status'],
    metadata: { checks: checkResults.map((c) => ({ id: c.id, status: c.status, required: c.required })) },
  };
}

export async function planVerification(options: PlanOptions = {}): Promise<PlanReport> {
  const workspaceRoot = await realpath(options.rootDir ?? process.cwd());
  const runtime = options.runtime ?? createDefaultAdapterRuntime();
  const config = await readOptionalVerificationConfig(workspaceRoot);
  const invariants = await loadRepoInvariants(workspaceRoot);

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
      patch_excerpt: '',
      patch_truncated: false,
    };
  }

  const matchedInvariants = matchInvariantsForPaths(invariants, targetFiles);
  const layers: LayerResult[] = [];
  if (syntheticDiff && targetFiles.length > 0) {
    const preflightAdapters = [septumAdapter, strataAdapter].filter((a) => a.shouldRun(syntheticDiff!, config));
    const ran = await Promise.all(preflightAdapters.map((a) => a.execute({ diff: syntheticDiff!, config, runtime })));
    layers.push(...ran);
  }

  return {
    workspace_root: workspaceRoot,
    target_files: targetFiles,
    matched_invariants: matchedInvariants,
    layers,
    limitations: [
      'pre_edit_triage_does_not_execute_tests_or_live_ui',
      ...layers.flatMap((l) => l.limitations),
    ],
  };
}

export async function runDiffVerification(options: VerifyDiffOptions = {}): Promise<VerityRunRecord> {
  const workspaceRoot = await realpath(options.rootDir ?? process.cwd());
  const baseRef = options.base?.trim() || 'HEAD';
  const candidate = options.candidate?.trim() || 'working-tree';
  const runtime = options.runtime ?? createDefaultAdapterRuntime();

  const config = await readOptionalVerificationConfig(workspaceRoot);
  const diff = await collectGitDiff(workspaceRoot, baseRef, candidate);
  const invariants = await loadRepoInvariants(workspaceRoot);
  const matchedInvariants = matchInvariantsForPaths(invariants, diff.changed_files.map((c) => c.path));

  const engineFilter = options.engines?.length ? new Set(options.engines.map((e) => e.trim().toLowerCase())) : undefined;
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
    if (!adapter.shouldRun(diff, config)) {
      return {
        engine: adapter.id,
        status: 'SKIPPED',
        duration_ms: 0,
        findings: [],
        limitations: [`not_applicable_to_diff`],
      };
    }
    return adapter.execute({ diff, config, runtime, signal: options.signal });
  });

  if (config?.checks.length && (!engineFilter || engineFilter.has('checks'))) {
    layerPromises.push(runChecksLayer(workspaceRoot, config, options.signal));
  }
  if (config?.runner && (!engineFilter || engineFilter.has('junit'))) {
    layerPromises.push(runJUnitLayer(workspaceRoot, config.runner, options.signal));
  }

  const layers = await Promise.all(layerPromises);
  const correlation = correlateCrossEngineDrift(diff, layers);

  const spectorEnabled = config?.engines?.spector?.enabled !== false && (!engineFilter || engineFilter.has('spector'));
  if (spectorEnabled) {
    const spectorLayer = evaluateSpectorLayer(
      correlation.ui_plan,
      [],
      Boolean(config?.engines?.spector?.required_for_ui),
    );
    layers.push(spectorLayer);
  }

  const gate = evaluateStackedGate({
    diff_fingerprint: diff.diff_fingerprint,
    layers,
    correlated_findings: correlation.findings,
    matched_invariants: matchedInvariants,
    waivers: [],
    ui_plan: correlation.ui_plan,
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
    changed_files: diff.changed_files,
    matched_invariants: matchedInvariants,
    layers,
    correlated_findings: correlation.findings,
    ui_plan: correlation.ui_plan,
    spector_evidence: [],
    waivers: [],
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

  const existing = await loadRunById(workspaceRoot, options.runId);
  if (existing === 'NOT_FOUND' || existing === 'INVALID') {
    throw new AdapterInputError(`Verification run '${options.runId}' was not found or is invalid.`);
  }

  // Bind attachment strictly to the current workspace diff fingerprint so stale waivers/UI checks cannot pass silently.
  const currentDiff = await collectGitDiff(workspaceRoot, existing.base_ref, existing.candidate);
  if (currentDiff.diff_fingerprint !== existing.diff_fingerprint) {
    throw new AdapterInputError(
      `DIFF_FINGERPRINT_MISMATCH: Workspace diff changed since run '${existing.run_id}'. Re-run verity_verify before recording evidence or waivers.`,
    );
  }

  const config = await readOptionalVerificationConfig(workspaceRoot);
  const normalizedSpector = options.spector ? normalizeSpectorEvidence(options.spector) : undefined;
  let newWaiver: WaiverRecord | undefined;
  if (options.waiver) {
    if (!options.waiver.finding_id.trim() || !options.waiver.reason.trim() || !options.waiver.reviewer.trim()) {
      throw new AdapterInputError('Waiver requires non-empty finding_id, reason, and reviewer.');
    }
    newWaiver = {
      id: randomUUID(),
      finding_id: options.waiver.finding_id.trim(),
      diff_fingerprint: existing.diff_fingerprint,
      reason: options.waiver.reason.trim().slice(0, 1_000),
      reviewer: options.waiver.reviewer.trim().slice(0, 128),
      created_at: new Date().toISOString(),
    };
  }

  return updateRunRecordAtomic(workspaceRoot, options.runId, (current) => {
    const spectorEvidence = normalizedSpector
      ? [...current.spector_evidence.filter((e) => e.route !== normalizedSpector.route), normalizedSpector]
      : current.spector_evidence;
    const waivers = newWaiver ? [...current.waivers, newWaiver] : current.waivers;

    const updatedSpectorLayer = evaluateSpectorLayer(
      current.ui_plan,
      spectorEvidence,
      Boolean(config?.engines?.spector?.required_for_ui),
    );
    const layers = [
      ...current.layers.filter((l) => l.engine !== 'spector'),
      updatedSpectorLayer,
    ];

    const gate = evaluateStackedGate({
      diff_fingerprint: current.diff_fingerprint,
      layers,
      correlated_findings: current.correlated_findings,
      matched_invariants: current.matched_invariants,
      waivers,
      ui_plan: current.ui_plan,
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
