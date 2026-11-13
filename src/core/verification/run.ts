import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import packageMetadata from '../../../package.json';
import { inspectContractCompleteness } from '../contracts/completeness';
import { parseFeatureContract } from '../contracts/reader';
import { readContractCatalog } from '../contracts/catalog';
import { analyzeDocumentZonesSafe, type DocumentKind } from '../contracts/diff';
import type { FeatureContract } from '../contracts/types';
import type { AssessmentFailure, AssessmentReasonCode } from '../results';
import { readVerificationConfig, materializeRunnerCommand } from './config';
import { parseJUnitDocument } from './junit';
import { buildVerificationInputs, captureInputs, makeInputSnapshot, SNAPSHOT_FILE_MAX_BYTES, readBoundedWorkspaceFile as readBoundedFile } from './inputs';
import { executeRunner, redactKnownSecrets, safeCommand } from './process';
import { runCommandChecks } from './checks';
import { EVIDENCE_SCHEMA, executionContext, sameExecutionContext } from './context';
import { featureEvidencePrefix, publishEvidence } from './evidence-store';
import type { DocBaselineRecord } from '../storage/db';
import { indexVerificationEvidence } from '../storage/projection';
import type { FeatureDependencyNode } from '../storage/dependency-graph';
import type {
  JUnitCaseResult,
  MdDocumentZoneSnapshot,
  RequiredTestResult,
  RunnerConfig,
  VerificationContractSnapshot,
  VerificationInputSnapshot,
  VerificationRunEvidence,
  VerificationStatus,
  VerificationConfig,
} from './types';

const MAX_JUNIT_BYTES = 5_000_000;
const MAX_DOC_BASELINE_BYTES = 256_000;

function inside(rootDir: string, path: string): boolean {
  const pathFromRoot = relative(rootDir, path);
  return pathFromRoot === '' || (pathFromRoot !== '..' && !pathFromRoot.startsWith(`..${sep}`) && !isAbsolute(pathFromRoot));
}

function safeWorkspacePath(rootDir: string, relativePath: string): string {
  if (!relativePath || isAbsolute(relativePath)) throw new Error('Configured verification paths must be relative to the project root.');
  const absolutePath = resolve(rootDir, relativePath);
  if (!inside(rootDir, absolutePath) || absolutePath === rootDir) {
    throw new Error('Configured verification paths must stay inside the project root.');
  }
  return absolutePath;
}

async function hasSymlinkComponent(rootDir: string, absolutePath: string): Promise<boolean> {
  let cursor = rootDir;
  const pathFromRoot = relative(rootDir, absolutePath);
  if (pathFromRoot === '..' || pathFromRoot.startsWith(`..${sep}`) || isAbsolute(pathFromRoot)) return true;
  for (const part of pathFromRoot.split(sep).filter(Boolean)) {
    cursor = resolve(cursor, part);
    if ((await lstat(cursor)).isSymbolicLink()) return true;
  }
  return false;
}

async function ensureRunDirectory(rootDir: string): Promise<{ workspaceRoot: string; runDirectory: string }> {
  const workspaceRoot = await realpath(rootDir);
  const stateDirectory = resolve(workspaceRoot, '.verity');
  await mkdir(stateDirectory, { recursive: true });
  const stateInfo = await lstat(stateDirectory);
  if (stateInfo.isSymbolicLink() || !stateInfo.isDirectory()) throw new Error('Evidence directory .verity must not be a symlink and must be a directory.');
  const runDirectory = resolve(stateDirectory, 'runs');
  await mkdir(runDirectory, { recursive: true });
  const runInfo = await lstat(runDirectory);
  if (runInfo.isSymbolicLink() || !runInfo.isDirectory()) throw new Error('Evidence directory .verity/runs must not be a symlink and must be a directory.');
  const actualRunDirectory = await realpath(runDirectory);
  if (!inside(workspaceRoot, actualRunDirectory)) throw new Error('Verification evidence directory must stay inside the project root.');
  return { workspaceRoot, runDirectory: actualRunDirectory };
}

function digest(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}


function mappedRequiredTests(contract: FeatureContract): Array<{
  id: string;
  verifier_id: string;
  scenario_id: string;
  invariant_id: string;
  scope_case_id: string;
}> {
  const scenarios = new Map(contract.scenarios.map((scenario) => [scenario.id, scenario]));
  const mappings = contract.verifications
    .filter((verification) => verification.required && verification.kind === 'junit')
    .flatMap((verification) => verification.covers_scenarios.flatMap((scenarioId) => {
      const scenario = scenarios.get(scenarioId);
      if (!scenario) return [];
      return scenario.coverage.flatMap((coverage) => coverage.scope_case_ids.flatMap((scopeCaseId) =>
        verification.test_case_ids.map((id) => ({
          id,
          verifier_id: verification.id,
          scenario_id: scenario.id,
          invariant_id: coverage.invariant_id,
          scope_case_id: scopeCaseId,
        }))));
    }));
  const unique = new Map<string, typeof mappings[number]>();
  for (const mapping of mappings) unique.set(JSON.stringify(mapping), mapping);
  return [...unique.values()];
}

function contractSnapshot(contract: FeatureContract, sha256: string | null): VerificationContractSnapshot {
  const scenarios = new Map(contract.scenarios.map((scenario) => [scenario.id, scenario]));
  const verifications = contract.verifications.flatMap((verification) => verification.covers_scenarios.flatMap((scenarioId) => {
    const scenario = scenarios.get(scenarioId);
    if (!scenario) return [];
    return scenario.coverage.flatMap((coverage) => coverage.scope_case_ids.map((scopeCaseId) => ({
      verifier_id: verification.id,
      kind: verification.kind,
      required: verification.required,
      scenario_id: scenario.id,
      invariant_id: coverage.invariant_id,
      scope_case_id: scopeCaseId,
      test_case_ids: [...verification.test_case_ids],
    })));
  }));
  return {
    feature_id: contract.feature_id,
    revision: contract.revision,
    sha256,
    verifications,
    oracles: contract.scenarios.map((scenario) => ({
      scenario_id: scenario.id,
      ...(scenario.oracle?.reference ? { reference: scenario.oracle.reference } : {}),
      ...(scenario.oracle?.expected_result_source ? { expected_result_source: scenario.oracle.expected_result_source } : {}),
    })),
  };
}

function setFailure(evidence: VerificationRunEvidence, failure: AssessmentFailure): void {
  if (!evidence.failure) evidence.failure = failure;
}

async function writeEvidence(rootDir: string, evidence: VerificationRunEvidence): Promise<void> {
  const { workspaceRoot } = await ensureRunDirectory(rootDir);
  const evidencePath = safeWorkspacePath(workspaceRoot, evidence.evidence_path);
  await publishEvidence(evidencePath, evidence);
}

async function collectMdBaselines(
  workspaceRoot: string,
  featureId: string,
  contractRelPath: string,
  domainPaths: string[],
  snapshot?: VerificationInputSnapshot,
  timestamp?: string,
): Promise<{
  mdSnapshots: Record<string, MdDocumentZoneSnapshot>;
  docBaselines: DocBaselineRecord[];
}> {
  const mdSnapshots: Record<string, MdDocumentZoneSnapshot> = {};
  const docBaselines: DocBaselineRecord[] = [];
  if (!snapshot) return { mdSnapshots, docBaselines };

  const targets: Array<{ relPath: string; kind: DocumentKind }> = [
    { relPath: contractRelPath, kind: 'contract' },
    ...domainPaths.map((relPath) => ({ relPath, kind: 'domain' as const })),
  ];
  const seen = new Set<string>();
  const now = timestamp ?? new Date().toISOString();

  for (const target of targets) {
    if (seen.has(target.relPath)) continue;
    seen.add(target.relPath);
    if (snapshot.changed_paths.includes(target.relPath) || snapshot.unavailable_paths.includes(target.relPath)) continue;
    const recordedRawSha = snapshot.after_sha256[target.relPath];
    if (!recordedRawSha || snapshot.before_sha256[target.relPath] !== recordedRawSha) continue;

    try {
      const abs = safeWorkspacePath(workspaceRoot, target.relPath);
      if (await hasSymlinkComponent(workspaceRoot, abs)) continue;
      const info = await lstat(abs);
      if (info.isSymbolicLink() || !info.isFile() || info.size > SNAPSHOT_FILE_MAX_BYTES) continue;
      const actual = await realpath(abs);
      if (!inside(workspaceRoot, actual)) continue;
      const bytes = await readBoundedFile(actual, workspaceRoot, SNAPSHOT_FILE_MAX_BYTES);
      if (digest(bytes) !== recordedRawSha) continue;
      const text = bytes.toString('utf8');
      const analyzed = analyzeDocumentZonesSafe(target.kind, text);
      if (!analyzed.ok) continue;

      mdSnapshots[target.relPath] = {
        kind: target.kind,
        raw_sha256: analyzed.analysis.raw_sha256,
        normative_sha256: analyzed.analysis.normative_sha256,
        context_sha256: analyzed.analysis.context_sha256,
      };
      if (bytes.byteLength <= MAX_DOC_BASELINE_BYTES) {
        docBaselines.push({
          feature_id: featureId,
          file_path: target.relPath,
          doc_kind: target.kind,
          raw_sha256: analyzed.analysis.raw_sha256,
          normative_sha256: analyzed.analysis.normative_sha256,
          context_sha256: analyzed.analysis.context_sha256,
          baseline_text: text,
          updated_at: now,
        });
      }
    } catch {
      // Non-fatal: omitting an unreadable file keeps strict raw SHA staleness fallback active.
    }
  }

  return { mdSnapshots, docBaselines };
}

async function finalizeEvidence(
  rootDir: string,
  evidence: VerificationRunEvidence,
  depGraph?: Map<string, FeatureDependencyNode>,
  contract?: FeatureContract,
  domainPaths: string[] = [],
): Promise<VerificationRunEvidence> {
  evidence.completed_at = new Date().toISOString();
  evidence.evidence_persisted = true;
  try {
    let docBaselines: DocBaselineRecord[] = [];
    if (evidence.feature_id && evidence.input_snapshot) {
      try {
        const { workspaceRoot } = await ensureRunDirectory(rootDir);
        const contractRelPath = relative(workspaceRoot, resolve(workspaceRoot, evidence.contract_path)).split(sep).join('/');
        const collected = await collectMdBaselines(
          workspaceRoot,
          evidence.feature_id,
          contractRelPath,
          domainPaths.map((p) => relative(workspaceRoot, resolve(workspaceRoot, p)).split(sep).join('/')),
          evidence.input_snapshot,
          evidence.completed_at,
        );
        if (Object.keys(collected.mdSnapshots).length > 0) {
          evidence.md_snapshots = collected.mdSnapshots;
        }
        docBaselines = collected.docBaselines;
      } catch {
        // Non-fatal: raw input_snapshot remains the baseline.
      }
    }

    evidence.reason_codes = [...new Set(evidence.reason_codes)];
    await writeEvidence(rootDir, evidence);
    try {
      const { workspaceRoot } = await ensureRunDirectory(rootDir);
      await indexVerificationEvidence(workspaceRoot, evidence, depGraph, contract, domainPaths, docBaselines);
    } catch (error) {
      evidence.diagnostics = [...(evidence.diagnostics ?? []), { code: 'INDEX_SYNC_FAILED',
        message: error instanceof Error ? error.message.slice(0, 1_000) : 'SQLite projection could not be updated.' }];
    }
  } catch (error) {
    evidence.evidence_persisted = false;
    evidence.reason_codes = [...new Set<AssessmentReasonCode>([...evidence.reason_codes, 'EVIDENCE_WRITE_FAILED'])];
    evidence.persistence_error = {
      message: error instanceof Error ? error.message.slice(0, 1_000) : 'Unable to write verification evidence.',
      path: evidence.evidence_path,
    };
    setFailure(evidence, { kind: 'IO', message: evidence.persistence_error.message, path: evidence.evidence_path });
    if (evidence.status !== 'FAIL') evidence.status = 'UNKNOWN';
  }
  return evidence;
}

function requiredTestResults(
  mappings: ReturnType<typeof mappedRequiredTests>,
  cases: JUnitCaseResult[],
): { results: RequiredTestResult[]; reasonCodes: AssessmentReasonCode[]; status: VerificationStatus } {
  const casesById = new Map<string, JUnitCaseResult[]>();
  for (const testCase of cases) {
    const matches = casesById.get(testCase.id) ?? [];
    matches.push(testCase);
    casesById.set(testCase.id, matches);
  }
  const mappingsById = new Map<string, typeof mappings>();
  for (const mapping of mappings) {
    const related = mappingsById.get(mapping.id) ?? [];
    related.push(mapping);
    mappingsById.set(mapping.id, related);
  }
  const results: RequiredTestResult[] = [...mappingsById].map(([id, related]) => {
    const matches = casesById.get(id) ?? [];
    const status = matches.length === 0 ? 'MISSING' : matches.length > 1 ? 'AMBIGUOUS' : matches[0].status;
    return {
      id,
      status,
      mappings: related.map(({ verifier_id, scenario_id, invariant_id, scope_case_id }) => ({ verifier_id, scenario_id, invariant_id, scope_case_id })),
    };
  });
  const reasonCodes = new Set<AssessmentReasonCode>();
  if (results.some((item) => item.status === 'FAILED')) reasonCodes.add('REQUIRED_TEST_FAILED');
  if (results.some((item) => item.status === 'MISSING')) reasonCodes.add('REQUIRED_TEST_NOT_FOUND');
  if (results.some((item) => item.status === 'AMBIGUOUS')) reasonCodes.add('REQUIRED_TEST_AMBIGUOUS');
  if (results.some((item) => item.status === 'SKIPPED')) reasonCodes.add('REQUIRED_TEST_SKIPPED');
  const status: VerificationStatus = reasonCodes.has('REQUIRED_TEST_FAILED') ? 'FAIL' : reasonCodes.size > 0 ? 'UNKNOWN' : 'PASS';
  return { results, reasonCodes: [...reasonCodes], status };
}

async function reportFilePath(root: string, relativePath: string): Promise<string> {
  const { workspaceRoot, runDirectory } = await ensureRunDirectory(root);
  const reportPath = safeWorkspacePath(workspaceRoot, relativePath);
  try {
    const info = await lstat(reportPath);
    if (info.isSymbolicLink() || !info.isFile()) throw new Error('JUnit report must be a regular, non-symlink file.');
    if (info.size > MAX_JUNIT_BYTES) throw new Error(`JUnit report exceeds ${MAX_JUNIT_BYTES} bytes.`);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') throw error;
    throw error;
  }
  const actual = await realpath(reportPath);
  if (!inside(runDirectory, actual)) throw new Error('JUnit report resolved outside the current run directory.');
  return actual;
}

export interface BatchVerificationReport {
  root_dir: string;
  total: number;
  passed: number;
  failed: number;
  unknown: number;
  results: VerificationRunEvidence[];
}

interface PreparedContractRun {
  base: VerificationRunEvidence;
  contract?: FeatureContract;
  contractAbsolutePath: string;
  catalog?: Awaited<ReturnType<typeof readContractCatalog>>;
  depGraph?: Awaited<ReturnType<typeof buildVerificationInputs>>['graph']['nodes'];
  domainPaths?: string[];
  snapshotPaths: string[];
  before?: Awaited<ReturnType<typeof captureInputs>>;
  ready: boolean;
}

function createBaseEvidence(contractPath: string, junitRelativePath: string): { executionId: string; base: VerificationRunEvidence } {
  const executionId = randomUUID();
  const startedAt = new Date().toISOString();
  return {
    executionId,
    base: {
      evidence_schema: EVIDENCE_SCHEMA,
      execution_id: executionId,
      contract_path: contractPath,
      started_at: startedAt,
      completed_at: startedAt,
      status: 'UNKNOWN',
      business_status: 'UNKNOWN',
      reason_codes: [],
      evidence_persisted: false,
      junit_cases: [],
      junit_suite_errors: [],
      required_tests: [],
      evidence_path: `.verity/runs/${executionId}.json`,
      bun_version: process.versions.bun,
      verity_version: packageMetadata.version,
      runner_version: null,
      runner_version_source: 'not_captured',
      junit_report_path: junitRelativePath,
    },
  };
}

async function prepareContractRun(
  contractPath: string,
  workspaceRoot: string,
  rootDir: string,
  junitRelativePath: string,
  sharedCatalog?: Awaited<ReturnType<typeof readContractCatalog>>,
): Promise<PreparedContractRun> {
  const { executionId, base } = createBaseEvidence(contractPath, junitRelativePath);
  const contractAbsolutePath = isAbsolute(contractPath) ? resolve(contractPath) : resolve(workspaceRoot, contractPath);
  base.contract_path = contractAbsolutePath;
  let contractBytes: Buffer;
  let contract: FeatureContract;
  try {
    if (!inside(workspaceRoot, contractAbsolutePath) || contractAbsolutePath === workspaceRoot) throw new Error('Feature contract path must stay inside the project root.');
    if (await hasSymlinkComponent(workspaceRoot, contractAbsolutePath)) throw new Error('Feature contract path must not contain a symlink.');
    const contractInfo = await lstat(contractAbsolutePath);
    if (contractInfo.isSymbolicLink() || !contractInfo.isFile()) throw new Error('Feature contract must be a regular, non-symlink file.');
    contractBytes = await readBoundedFile(contractAbsolutePath, workspaceRoot, 2_000_000);
    contract = parseFeatureContract(contractBytes.toString('utf8'));
  } catch (error) {
    const missing = error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';
    const invalid = error instanceof Error && (error.message.includes('contract path') || error.message.includes('regular, non-symlink') || error.message.startsWith('Feature contract must') || error.message.includes('contract must start') || error.message.includes('contract YAML') || error.message.includes('Contract field') || error.message.includes('exceeds its'));
    base.reason_codes.push(missing ? 'CONTRACT_NOT_FOUND' : invalid ? 'CONTRACT_INVALID' : 'CONTRACT_READ_FAILED');
    setFailure(base, { kind: missing || invalid ? 'INPUT' : 'IO', message: error instanceof Error ? error.message.slice(0, 1_000) : 'Feature contract could not be read.', path: contractAbsolutePath });
    await finalizeEvidence(rootDir, base);
    return { base, contractAbsolutePath, snapshotPaths: [], ready: false };
  }
  const contractCompleteness = inspectContractCompleteness(contract);
  base.feature_id = contract.feature_id;
  base.evidence_path = `.verity/runs/${featureEvidencePrefix(contract.feature_id)}${executionId}.json`;
  base.contract_revision = contract.revision;
  const contractRelativePath = relative(workspaceRoot, contractAbsolutePath).split(sep).join('/');
  const catalog = sharedCatalog ?? await readContractCatalog(workspaceRoot);
  const initialScope = await buildVerificationInputs(workspaceRoot, contractAbsolutePath, contract, catalog);
  const depGraph = initialScope.graph.nodes;
  const domainPaths = initialScope.domainPaths;
  const snapshotPaths = initialScope.paths;
  base.dependency_diagnostics = initialScope.graph.diagnostics;
  base.dependency_files = [...depGraph.values()].filter((node) => node.role === 'transitive_dep')
    .map((node) => ({ path: node.file_path, imported_by: node.imported_by, hop: node.hop_distance }));
  const before = await captureInputs(workspaceRoot, snapshotPaths);
  if (initialScope.graph.diagnostics.some((item) => item.blocking)) {
    before.complete = false;
    base.reason_codes.push('DISCOVERY_INCOMPLETE');
  }
  const contractDigest = digest(contractBytes);
  if (before.digests[contractRelativePath] !== contractDigest) {
    before.complete = false;
    before.unavailable.push(contractRelativePath);
  }
  base.contract_snapshot = contractSnapshot(contract, contractDigest);
  if (contractCompleteness.status !== 'COMPLETE') {
    base.reason_codes.push('CONTRACT_INCOMPLETE');
    base.input_snapshot = makeInputSnapshot(snapshotPaths, before, before);
    if (!base.input_snapshot.complete) base.reason_codes.push('DISCOVERY_INCOMPLETE');
    await finalizeEvidence(rootDir, base, depGraph, contract, domainPaths);
    return { base, contract, contractAbsolutePath, catalog, depGraph, domainPaths, snapshotPaths, before, ready: false };
  }
  if (contract.verifications.some((verification) => verification.required && verification.kind !== 'junit')) {
    base.reason_codes.push('VERIFIER_UNSUPPORTED');
  }
  return { base, contract, contractAbsolutePath, catalog, depGraph, domainPaths, snapshotPaths, before, ready: true };
}

async function applySettingsBeforeRun(
  prepared: PreparedContractRun,
  workspaceRoot: string,
  settings: VerificationConfig,
  junitRelativePath: string,
): Promise<void> {
  const { contract, contractAbsolutePath, catalog, before } = prepared;
  if (!contract || !catalog || !before) return;
  const runtimeScope = await buildVerificationInputs(workspaceRoot, contractAbsolutePath, contract, catalog, settings);
  const runtimePaths = runtimeScope.paths.filter((path) => !prepared.snapshotPaths.includes(path));
  if (runtimePaths.length > 0) {
    const runtimeBefore = await captureInputs(workspaceRoot, runtimePaths);
    prepared.snapshotPaths = [...new Set([...prepared.snapshotPaths, ...runtimePaths])].sort();
    Object.assign(before.digests, runtimeBefore.digests);
    before.unavailable.push(...runtimeBefore.unavailable);
    before.complete &&= runtimeBefore.complete;
  }
  const runner = settings.runner;
  prepared.base.runner_config_sha256 = runner.config_sha256;
  prepared.base.execution_context = executionContext(settings);
  prepared.base.runner_version = runner.version ?? null;
  prepared.base.runner_version_source = runner.version ? 'config_declared' : 'not_captured';
  prepared.base.runner_command = safeCommand(materializeRunnerCommand(runner.command, junitRelativePath), { ...process.env as Record<string, string>, ...runner.env });
  prepared.base.junit_report_path = junitRelativePath;
  prepared.base.runner_cwd = relative(workspaceRoot, runner.cwd) || '.';
  prepared.base.runner_environment_keys = Object.keys({ ...process.env, ...runner.env }).sort();
}

async function capturePreparedAfter(
  prepared: PreparedContractRun,
  workspaceRoot: string,
  settings: VerificationConfig,
): Promise<VerificationInputSnapshot> {
  const { base, contract, contractAbsolutePath, catalog, before } = prepared;
  if (!before || !contract || !catalog) return makeInputSnapshot([], { digests: {}, unavailable: [], complete: false }, { digests: {}, unavailable: [], complete: false });
  if (!sameExecutionContext(base.execution_context, executionContext(settings))) {
    before.complete = false;
    base.reason_codes.push('INPUT_CHANGED_DURING_RUN');
  }
  const currentScope = await buildVerificationInputs(workspaceRoot, contractAbsolutePath, contract, catalog, settings);
  if (currentScope.graph.diagnostics.some((item) => item.blocking)) before.complete = false;
  const currentPaths = [...new Set([...prepared.snapshotPaths, ...currentScope.paths])].sort();
  return makeInputSnapshot(currentPaths, before, await captureInputs(workspaceRoot, currentPaths));
}

async function finalizePreparedOutcome(
  prepared: PreparedContractRun,
  rootDir: string,
  workspaceRoot: string,
  settings: VerificationConfig,
  checks: VerificationRunEvidence['checks'],
  runnerOutcome: {
    processResult?: Awaited<ReturnType<typeof executeRunner>>;
    startError?: unknown;
    report?: ReturnType<typeof parseJUnitDocument>;
    reportError?: unknown;
    junitRelativePath: string;
  },
): Promise<VerificationRunEvidence> {
  const { base, contract, depGraph, domainPaths } = prepared;
  base.checks = checks;
  const requiredChecks = (checks ?? []).filter((check) => check.required);
  const checkFailure = requiredChecks.some((check) => check.status === 'FAIL');
  const checkUnknown = requiredChecks.some((check) => check.status !== 'PASS' && check.status !== 'FAIL');
  if (checkFailure) { base.status = 'FAIL'; base.reason_codes.push('REQUIRED_CHECK_FAILED'); }
  if (checkUnknown) base.reason_codes.push('REQUIRED_CHECK_UNKNOWN');
  for (const check of requiredChecks.filter((check) => check.status !== 'PASS')) base.reason_codes.push(...check.reason_codes);

  const runner = settings.runner;
  if (runnerOutcome.startError !== undefined) {
    base.reason_codes.push('RUNNER_START_FAILED');
    setFailure(base, {
      kind: 'INFRASTRUCTURE',
      message: redactKnownSecrets(
        runnerOutcome.startError instanceof Error ? runnerOutcome.startError.message : 'Unable to start runner.',
        { ...process.env as Record<string, string>, ...runner.env },
      ).slice(0, 1_000),
    });
    base.input_snapshot = await capturePreparedAfter(prepared, workspaceRoot, settings);
    return finalizeEvidence(rootDir, base, depGraph, contract, domainPaths);
  }

  const processResult = runnerOutcome.processResult!;
  base.runner_exit_code = processResult.exit_code;
  base.runner_signal = processResult.signal_code ?? undefined;
  base.runner_timed_out = processResult.termination_reason === 'timeout';
  base.runner_cancelled = processResult.termination_reason === 'cancelled';
  base.runner_stdout = processResult.stdout;
  base.runner_stderr = processResult.stderr;
  base.runner_stdout_truncated = processResult.stdout_truncated;
  base.runner_stderr_truncated = processResult.stderr_truncated;

  base.input_snapshot = await capturePreparedAfter(prepared, workspaceRoot, settings);
  if (!base.input_snapshot.complete) base.reason_codes.push('DISCOVERY_INCOMPLETE');
  if (base.input_snapshot.changed_paths.length > 0) base.reason_codes.push('INPUT_CHANGED_DURING_RUN');
  if (processResult.termination_reason) {
    base.reason_codes.push(processResult.termination_reason === 'timeout' ? 'RUNNER_TIMED_OUT' : 'RUNNER_CANCELLED');
    setFailure(base, { kind: 'INFRASTRUCTURE', message: processResult.termination_reason === 'timeout' ? 'Runner exceeded its configured deadline.' : 'Runner execution was cancelled.' });
    return finalizeEvidence(rootDir, base, depGraph, contract, domainPaths);
  }
  if (processResult.signal_code) base.reason_codes.push('RUNNER_SIGNALLED');

  if (runnerOutcome.reportError !== undefined || !runnerOutcome.report) {
    const error = runnerOutcome.reportError;
    const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT';
    base.reason_codes.push(missing ? 'JUNIT_REPORT_MISSING' : 'JUNIT_REPORT_INVALID');
    if (processResult.exit_code !== 0) base.reason_codes.push('RUNNER_NONZERO_EXIT');
    setFailure(base, {
      kind: missing ? 'INFRASTRUCTURE' : 'IO',
      message: error instanceof Error ? error.message.slice(0, 1_000) : 'JUnit report could not be read.',
      path: runnerOutcome.junitRelativePath,
    });
    return finalizeEvidence(rootDir, base, depGraph, contract, domainPaths);
  }

  const report = runnerOutcome.report;
  const activeEnvironment = { ...process.env as Record<string, string>, ...runner.env };
  base.junit_cases = report.cases.map((testCase) => ({ ...testCase, ...(testCase.message ? { message: redactKnownSecrets(testCase.message, activeEnvironment) } : {}) }));
  base.junit_suite_errors = report.suite_errors.map((suiteError) => ({ ...suiteError, message: redactKnownSecrets(suiteError.message, activeEnvironment) }));
  const assessment = requiredTestResults(mappedRequiredTests(contract!), report.cases);
  base.required_tests = assessment.results;
  base.reason_codes.push(...assessment.reasonCodes);
  if (report.suite_errors.length > 0) base.reason_codes.push('JUNIT_SUITE_ERROR');
  if (processResult.exit_code !== 0) base.reason_codes.push('RUNNER_NONZERO_EXIT');
  const hasUncertainty = base.reason_codes.some((reason) => [
    'CONTRACT_INCOMPLETE', 'DISCOVERY_INCOMPLETE', 'INPUT_CHANGED_DURING_RUN', 'VERIFIER_UNSUPPORTED',
    'REQUIRED_TEST_NOT_FOUND', 'REQUIRED_TEST_AMBIGUOUS', 'REQUIRED_TEST_SKIPPED', 'JUNIT_SUITE_ERROR',
    'RUNNER_NONZERO_EXIT', 'RUNNER_SIGNALLED', 'RUNNER_CANCELLED', 'RUNNER_TIMED_OUT',
  ].includes(reason));
  base.business_status = assessment.status === 'FAIL'
    ? 'FAIL'
    : assessment.status === 'PASS' && !hasUncertainty
      ? 'PASS'
      : 'UNKNOWN';
  base.status = base.business_status === 'FAIL' || checkFailure ? 'FAIL'
    : base.business_status === 'PASS' && !checkUnknown ? 'PASS' : 'UNKNOWN';
  return finalizeEvidence(rootDir, base, depGraph, contract, domainPaths);
}

export async function runVerification(
  contractPath: string,
  rootDir: string = process.cwd(),
  options: { signal?: AbortSignal } = {},
): Promise<VerificationRunEvidence> {
  let workspaceRoot: string;
  try {
    workspaceRoot = await realpath(rootDir);
  } catch (error) {
    const { base } = createBaseEvidence(contractPath, '');
    base.reason_codes.push('CONTRACT_READ_FAILED');
    setFailure(base, { kind: 'IO', message: error instanceof Error ? error.message : 'Project root could not be resolved.', path: rootDir });
    return finalizeEvidence(rootDir, base);
  }
  const junitRelativePath = `.verity/runs/${randomUUID()}.junit.xml`;
  const prepared = await prepareContractRun(contractPath, workspaceRoot, rootDir, junitRelativePath);
  if (!prepared.ready) return prepared.base;

  let settings: VerificationConfig;
  try {
    settings = await readVerificationConfig(workspaceRoot);
  } catch (error) {
    const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT';
    prepared.base.reason_codes.push(missing ? 'RUNNER_CONFIG_MISSING' : 'RUNNER_CONFIG_INVALID');
    setFailure(prepared.base, { kind: 'INPUT', message: error instanceof Error ? error.message : 'Runner configuration is invalid.', path: '.verity/config.json' });
    const after = await captureInputs(workspaceRoot, prepared.snapshotPaths);
    prepared.base.input_snapshot = makeInputSnapshot(prepared.snapshotPaths, prepared.before!, after);
    if (!prepared.base.input_snapshot.complete) prepared.base.reason_codes.push('DISCOVERY_INCOMPLETE');
    if (prepared.base.input_snapshot.changed_paths.length) prepared.base.reason_codes.push('INPUT_CHANGED_DURING_RUN');
    return finalizeEvidence(rootDir, prepared.base, prepared.depGraph, prepared.contract, prepared.domainPaths);
  }

  await applySettingsBeforeRun(prepared, workspaceRoot, settings, junitRelativePath);
  try {
    await ensureRunDirectory(workspaceRoot);
  } catch (error) {
    prepared.base.reason_codes.push('EVIDENCE_WRITE_FAILED');
    setFailure(prepared.base, { kind: 'IO', message: error instanceof Error ? error.message : 'Run directory is unavailable.', path: '.verity/runs' });
    prepared.base.input_snapshot = makeInputSnapshot(prepared.snapshotPaths, prepared.before!, await captureInputs(workspaceRoot, prepared.snapshotPaths));
    return finalizeEvidence(rootDir, prepared.base, prepared.depGraph, prepared.contract, prepared.domainPaths);
  }

  const checks = await runCommandChecks(workspaceRoot, settings.checks, options.signal);
  let processResult: Awaited<ReturnType<typeof executeRunner>> | undefined;
  let startError: unknown;
  try {
    processResult = await executeRunner(settings.runner, materializeRunnerCommand(settings.runner.command, junitRelativePath), options.signal);
  } catch (error) {
    startError = error;
  }

  let report: ReturnType<typeof parseJUnitDocument> | undefined;
  let reportError: unknown;
  if (startError === undefined && processResult && !processResult.termination_reason) {
    try {
      const actualReportPath = await reportFilePath(workspaceRoot, junitRelativePath);
      report = parseJUnitDocument((await readBoundedFile(actualReportPath, await realpath(rootDir), MAX_JUNIT_BYTES)).toString('utf8'));
    } catch (error) {
      reportError = error;
    }
  }

  return finalizePreparedOutcome(prepared, rootDir, workspaceRoot, settings, checks, {
    processResult, startError, report, reportError, junitRelativePath,
  });
}

/** Verify all active contracts in a workspace with a single shared checks and runner execution. */
export async function runBatchVerification(
  rootDir: string = process.cwd(),
  options: { signal?: AbortSignal } = {},
): Promise<BatchVerificationReport> {
  const workspaceRoot = await realpath(rootDir);
  const catalog = await readContractCatalog(workspaceRoot);
  const contractPaths = catalog.contracts.map((entry) => entry.file_path).sort();
  const junitRelativePath = `.verity/runs/${randomUUID()}.junit.xml`;
  const preparedAll = await Promise.all(
    contractPaths.map((filePath) => prepareContractRun(filePath, workspaceRoot, rootDir, junitRelativePath, catalog)),
  );
  const readyRuns = preparedAll.filter((item) => item.ready);
  const resultsByPath = new Map<string, VerificationRunEvidence>(
    preparedAll.filter((item) => !item.ready).map((item) => [item.contractAbsolutePath, item.base]),
  );

  if (readyRuns.length > 0) {
    let settings: VerificationConfig | undefined;
    let configError: unknown;
    try {
      settings = await readVerificationConfig(workspaceRoot);
    } catch (error) {
      configError = error;
    }

    if (!settings) {
      const missing = configError instanceof Error && 'code' in configError && configError.code === 'ENOENT';
      for (const prepared of readyRuns) {
        prepared.base.reason_codes.push(missing ? 'RUNNER_CONFIG_MISSING' : 'RUNNER_CONFIG_INVALID');
        setFailure(prepared.base, { kind: 'INPUT', message: configError instanceof Error ? configError.message : 'Runner configuration is invalid.', path: '.verity/config.json' });
        const after = await captureInputs(workspaceRoot, prepared.snapshotPaths);
        prepared.base.input_snapshot = makeInputSnapshot(prepared.snapshotPaths, prepared.before!, after);
        if (!prepared.base.input_snapshot.complete) prepared.base.reason_codes.push('DISCOVERY_INCOMPLETE');
        if (prepared.base.input_snapshot.changed_paths.length) prepared.base.reason_codes.push('INPUT_CHANGED_DURING_RUN');
        resultsByPath.set(prepared.contractAbsolutePath, await finalizeEvidence(rootDir, prepared.base, prepared.depGraph, prepared.contract, prepared.domainPaths));
      }
    } else {
      for (const prepared of readyRuns) {
        await applySettingsBeforeRun(prepared, workspaceRoot, settings, junitRelativePath);
      }
      let runDirError: unknown;
      try {
        await ensureRunDirectory(workspaceRoot);
      } catch (error) {
        runDirError = error;
      }
      if (runDirError !== undefined) {
        for (const prepared of readyRuns) {
          prepared.base.reason_codes.push('EVIDENCE_WRITE_FAILED');
          setFailure(prepared.base, { kind: 'IO', message: runDirError instanceof Error ? runDirError.message : 'Run directory is unavailable.', path: '.verity/runs' });
          prepared.base.input_snapshot = makeInputSnapshot(prepared.snapshotPaths, prepared.before!, await captureInputs(workspaceRoot, prepared.snapshotPaths));
          resultsByPath.set(prepared.contractAbsolutePath, await finalizeEvidence(rootDir, prepared.base, prepared.depGraph, prepared.contract, prepared.domainPaths));
        }
      } else {
        const checks = await runCommandChecks(workspaceRoot, settings.checks, options.signal);
        let processResult: Awaited<ReturnType<typeof executeRunner>> | undefined;
        let startError: unknown;
        try {
          processResult = await executeRunner(settings.runner, materializeRunnerCommand(settings.runner.command, junitRelativePath), options.signal);
        } catch (error) {
          startError = error;
        }
        let report: ReturnType<typeof parseJUnitDocument> | undefined;
        let reportError: unknown;
        if (startError === undefined && processResult && !processResult.termination_reason) {
          try {
            const actualReportPath = await reportFilePath(workspaceRoot, junitRelativePath);
            report = parseJUnitDocument((await readBoundedFile(actualReportPath, workspaceRoot, MAX_JUNIT_BYTES)).toString('utf8'));
          } catch (error) {
            reportError = error;
          }
        }
        for (const prepared of readyRuns) {
          const finalized = await finalizePreparedOutcome(prepared, rootDir, workspaceRoot, settings, checks, {
            processResult, startError, report, reportError, junitRelativePath,
          });
          resultsByPath.set(prepared.contractAbsolutePath, finalized);
        }
      }
    }
  }

  const results = preparedAll.map((item) => resultsByPath.get(item.contractAbsolutePath) ?? item.base);
  return {
    root_dir: workspaceRoot,
    total: results.length,
    passed: results.filter((item) => item.status === 'PASS').length,
    failed: results.filter((item) => item.status === 'FAIL').length,
    unknown: results.filter((item) => item.status === 'UNKNOWN').length,
    results,
  };
}
