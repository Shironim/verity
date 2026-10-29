import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { checkFeatureContractFile, ContractReadError } from '../contracts';
import type { AssessmentReasonCode } from '../results';
import { readRunnerConfig, materializeRunnerCommand } from './config';
import { parseJUnitReport } from './junit';
import type { JUnitCaseResult, RequiredTestResult, RunnerConfig, VerificationRunEvidence, VerificationStatus } from './types';

function safeWorkspacePath(rootDir: string, relativePath: string): string {
  if (isAbsolute(relativePath)) throw new Error('Configured verification paths must be relative to the project root.');
  const absolutePath = resolve(rootDir, relativePath);
  const pathFromRoot = relative(rootDir, absolutePath);
  if (!pathFromRoot || pathFromRoot === '..' || pathFromRoot.startsWith(`..${sep}`)) {
    throw new Error('Configured verification paths must stay inside the project root.');
  }
  return absolutePath;
}

async function ensureRunDirectory(rootDir: string): Promise<string> {
  const workspaceRoot = await realpath(rootDir);
  const runDirectory = resolve(workspaceRoot, '.verity', 'runs');
  await mkdir(runDirectory, { recursive: true });
  const actualRunDirectory = await realpath(runDirectory);
  const directoryFromRoot = relative(workspaceRoot, actualRunDirectory);
  if (!directoryFromRoot || directoryFromRoot === '..' || directoryFromRoot.startsWith(`..${sep}`)) {
    throw new Error('Verification evidence directory must stay inside the project root.');
  }
  return workspaceRoot;
}

function assessRequiredTests(requiredIds: string[], cases: JUnitCaseResult[]): {
  results: RequiredTestResult[];
  status: VerificationStatus;
  reasonCodes: AssessmentReasonCode[];
} {
  const casesById = new Map<string, JUnitCaseResult[]>();
  for (const testCase of cases) {
    const matches = casesById.get(testCase.id) ?? [];
    matches.push(testCase);
    casesById.set(testCase.id, matches);
  }

  const results: RequiredTestResult[] = requiredIds.map((id) => {
    const matches = casesById.get(id) ?? [];
    if (matches.length === 0) return { id, status: 'MISSING' };
    if (matches.length > 1) return { id, status: 'AMBIGUOUS' };
    return { id, status: matches[0].status };
  });

  const reasonCodes = new Set<AssessmentReasonCode>();
  if (results.some((item) => item.status === 'FAILED')) reasonCodes.add('REQUIRED_TEST_FAILED');
  if (results.some((item) => item.status === 'MISSING')) reasonCodes.add('REQUIRED_TEST_NOT_FOUND');
  if (results.some((item) => item.status === 'AMBIGUOUS')) reasonCodes.add('REQUIRED_TEST_AMBIGUOUS');
  if (results.some((item) => item.status === 'SKIPPED')) reasonCodes.add('REQUIRED_TEST_SKIPPED');

  const status = reasonCodes.has('REQUIRED_TEST_FAILED')
    ? 'FAIL'
    : reasonCodes.size > 0
      ? 'UNKNOWN'
      : 'PASS';
  return { results, status, reasonCodes: [...reasonCodes] };
}

async function writeEvidence(rootDir: string, evidence: VerificationRunEvidence): Promise<void> {
  const workspaceRoot = await ensureRunDirectory(rootDir);
  const evidencePath = safeWorkspacePath(workspaceRoot, evidence.evidence_path);
  await Bun.write(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
}

type RunnerTerminationReason = 'timeout' | 'cancelled';

interface RunnerProcessResult {
  exit_code: number;
  signal_code: string | null;
  termination_reason: RunnerTerminationReason | null;
}

async function executeRunner(
  runner: RunnerConfig,
  command: string[],
  cancellationSignal?: AbortSignal,
): Promise<RunnerProcessResult> {
  if (cancellationSignal?.aborted) {
    return { exit_code: 0, signal_code: null, termination_reason: 'cancelled' };
  }

  const controller = new AbortController();
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined) environment[name] = value;
  }
  Object.assign(environment, runner.env);
  const child = Bun.spawn({
    cmd: command,
    cwd: runner.cwd,
    env: environment,
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
    signal: controller.signal,
    killSignal: 'SIGTERM',
  });
  let terminationReason: RunnerTerminationReason | null = null;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  const requestTermination = (reason: RunnerTerminationReason): void => {
    if (settled || child.exitCode !== null || terminationReason) return;
    terminationReason = reason;
    controller.abort();
    forceKillTimer = setTimeout(() => child.kill('SIGKILL'), 5_000);
  };
  const onCancellation = (): void => requestTermination('cancelled');
  cancellationSignal?.addEventListener('abort', onCancellation, { once: true });
  if (cancellationSignal?.aborted) onCancellation();
  const timeoutTimer = setTimeout(() => requestTermination('timeout'), runner.timeout_ms);

  try {
    const exitCode = await child.exited;
    settled = true;
    return {
      exit_code: exitCode,
      signal_code: child.signalCode,
      termination_reason: terminationReason,
    };
  } finally {
    settled = true;
    clearTimeout(timeoutTimer);
    if (forceKillTimer) clearTimeout(forceKillTimer);
    cancellationSignal?.removeEventListener('abort', onCancellation);
  }
}

export async function runVerification(
  contractPath: string,
  rootDir: string = process.cwd(),
  options: { signal?: AbortSignal } = {},
): Promise<VerificationRunEvidence> {
  const executionId = randomUUID();
  const evidenceRelativePath = `.verity/runs/${executionId}.json`;
  const junitRelativePath = `.verity/runs/${executionId}.junit.xml`;
  const startedAt = new Date().toISOString();
  const base: VerificationRunEvidence = {
    execution_id: executionId,
    contract_path: contractPath,
    started_at: startedAt,
    completed_at: startedAt,
    status: 'UNKNOWN',
    reason_codes: [],
    junit_cases: [],
    required_tests: [],
    evidence_path: evidenceRelativePath,
  };

  let contract;
  try {
    contract = checkFeatureContractFile(contractPath, rootDir);
    base.feature_id = contract.contract.feature_id;
    base.contract_revision = contract.contract.revision;
  } catch (error) {
    if (error instanceof ContractReadError) {
      const cause = error.cause;
      const missing = cause !== null && typeof cause === 'object' && 'code' in cause && cause.code === 'ENOENT';
      base.reason_codes.push(missing ? 'CONTRACT_NOT_FOUND' : 'CONTRACT_READ_FAILED');
      base.failure = {
        kind: missing ? 'INPUT' : 'IO',
        message: error.message,
        path: error.file_path,
      };
    } else {
      base.reason_codes.push('CONTRACT_INVALID');
      base.failure = {
        kind: 'INPUT',
        message: error instanceof Error ? error.message : String(error),
        path: contractPath,
      };
    }
    base.completed_at = new Date().toISOString();
    await writeEvidence(rootDir, base);
    return base;
  }

  const hasUnsupportedRequiredVerifier = contract.contract.verifications.some((verification) =>
    verification.required && verification.kind !== 'junit'
  );
  if (hasUnsupportedRequiredVerifier) base.reason_codes.push('VERIFIER_UNSUPPORTED');

  if (contract.completeness.status !== 'COMPLETE') {
    base.reason_codes.push('CONTRACT_INCOMPLETE');
    base.completed_at = new Date().toISOString();
    await writeEvidence(rootDir, base);
    return base;
  }

  let runner: RunnerConfig;
  try {
    runner = await readRunnerConfig(rootDir);
  } catch (error) {
    base.reason_codes.push(error instanceof Error && error.message.includes('ENOENT')
      ? 'RUNNER_CONFIG_MISSING'
      : 'RUNNER_CONFIG_INVALID');
    base.completed_at = new Date().toISOString();
    await writeEvidence(rootDir, base);
    return base;
  }

  const junitPath = safeWorkspacePath(rootDir, junitRelativePath);
  base.runner_command = materializeRunnerCommand(runner.command, junitRelativePath);
  base.junit_report_path = junitRelativePath;
  await ensureRunDirectory(rootDir);

  base.runner_cwd = relative(await realpath(rootDir), runner.cwd) || '.';
  base.runner_environment_keys = Object.keys({ ...process.env, ...runner.env }).sort();
  let processResult: RunnerProcessResult;
  try {
    processResult = await executeRunner(runner, base.runner_command, options.signal);
    base.runner_exit_code = processResult.exit_code;
    base.runner_signal = processResult.signal_code ?? undefined;
    base.runner_timed_out = processResult.termination_reason === 'timeout';
    base.runner_cancelled = processResult.termination_reason === 'cancelled';
  } catch {
    base.reason_codes.push('RUNNER_START_FAILED');
    base.completed_at = new Date().toISOString();
    await writeEvidence(rootDir, base);
    return base;
  }

  if (processResult.termination_reason) {
    base.reason_codes.push(processResult.termination_reason === 'timeout' ? 'RUNNER_TIMED_OUT' : 'RUNNER_CANCELLED');
    base.completed_at = new Date().toISOString();
    await writeEvidence(rootDir, base);
    return base;
  }

  let cases: JUnitCaseResult[];
  try {
    const xml = await readFile(junitPath, 'utf8');
    cases = parseJUnitReport(xml);
  } catch (error) {
    base.reason_codes.push(error instanceof Error && error.message.includes('ENOENT')
      ? 'JUNIT_REPORT_MISSING'
      : 'JUNIT_REPORT_INVALID');
    if (processResult.exit_code !== 0) base.reason_codes.push('RUNNER_NONZERO_EXIT');
    base.completed_at = new Date().toISOString();
    await writeEvidence(rootDir, base);
    return base;
  }

  const requiredIds = contract.contract.verifications
    .filter((verification) => verification.required && verification.kind === 'junit')
    .flatMap((verification) => verification.test_case_ids);
  const assessment = assessRequiredTests([...new Set(requiredIds)], cases);
  base.junit_cases = cases;
  base.required_tests = assessment.results;
  base.reason_codes.push(...assessment.reasonCodes);
  if (processResult.exit_code !== 0) base.reason_codes.push('RUNNER_NONZERO_EXIT');
  base.status = assessment.status === 'FAIL'
    ? 'FAIL'
    : processResult.exit_code === 0 && assessment.status === 'PASS' && !hasUnsupportedRequiredVerifier
      ? 'PASS'
      : 'UNKNOWN';
  base.completed_at = new Date().toISOString();

  await writeEvidence(rootDir, base);
  return base;
}
