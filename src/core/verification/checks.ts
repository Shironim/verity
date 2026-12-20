import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import type { DriftFinding, LayerResult } from '../adapters/types';
import { computeCheckCacheKey, readCheckCache, writeCheckCache } from '../foundation/check-cache';
import { TEST_FILE_RE } from '../foundation/git-diff';
import { withHostSlot } from '../foundation/host-semaphore';
import type { CommandCheckConfig, CommandCheckEvidence, VerificationConfig } from '../foundation/types';
import { executeRunner, mergeProcessEnv, redactKnownSecrets, safeCommand } from '../foundation/process';
import { findAffectedTestsByImportGraph } from './import-graph';

const DEFAULT_CHECK_CONCURRENCY = 2;
const MAX_CHECK_CONCURRENCY = 4;
const HEAVY_CHECK_KINDS = new Set(['test', 'build', 'integration', 'security']);

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '');
}

const HIGH_SIGNAL_ERROR_RE = /\berror\b|\bFAIL\b|\bERROR\b|TS\d{4}:|AssertionError|SyntaxError|TypeError|ReferenceError/i;
const SUMMARY_LINE_RE = /✖\s+\d+\s+problem|\b\d+\s+errors?\b|\bTests?\s+\d+\s+failed/i;

export function extractCheckFailureDetail(stdout?: string, stderr?: string, maxChars = 800): string {
  const combined = stripAnsi([stderr?.trim(), stdout?.trim()].filter(Boolean).join('\n')).trim();
  if (!combined) return 'Check exited non-zero.';
  if (combined.length <= maxChars) return combined;

  const lines = combined.split(/\r?\n/);
  const picked: string[] = [];
  const usedIdx = new Set<number>();
  let usedChars = 0;
  const pushLine = (idx: number): boolean => {
    if (idx < 0 || idx >= lines.length || usedIdx.has(idx)) return true;
    const line = lines[idx]!.trimEnd();
    const cost = line.length + 1;
    if (usedChars + cost > maxChars - 16) return false;
    usedIdx.add(idx);
    picked.push(line);
    usedChars += cost;
    return true;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!HIGH_SIGNAL_ERROR_RE.test(line)) continue;
    // Include immediate preceding file header line if it looks like a path
    if (i > 0 && !usedIdx.has(i - 1) && /^(?:\/|\.?\.?\/|[A-Za-z0-9_.-]+\/)/.test(lines[i - 1]!.trim())) {
      pushLine(i - 1);
    }
    if (!pushLine(i)) break;
  }

  for (let i = lines.length - 1; i >= 0; i--) {
    if (SUMMARY_LINE_RE.test(lines[i]!)) {
      pushLine(i);
      break;
    }
  }

  if (picked.length > 0) {
    return `…\n${picked.join('\n')}\n…`;
  }

  const start = combined.length - (maxChars - 2);
  const nextNewline = combined.indexOf('\n', start);
  const sliceStart = nextNewline !== -1 && nextNewline < combined.length - 1 ? nextNewline + 1 : start;
  return `…\n${combined.slice(sliceStart)}`;
}

async function runSingleCheck(
  root: string,
  check: CommandCheckConfig,
  signal?: AbortSignal,
  digestMemo?: Map<string, Promise<string | null>>,
): Promise<CommandCheckEvidence> {
  const started = new Date().toISOString();
  const environment = mergeProcessEnv(check.env);
  const result: CommandCheckEvidence = {
    id: check.id,
    kind: check.kind,
    required: check.required,
    status: 'NOT_RUN',
    reason_codes: [],
    command: safeCommand(check.command, environment),
    cwd: relative(root, check.cwd) || '.',
    inputs: check.inputs,
    environment_keys: Object.keys(environment).sort(),
    version: check.version ?? null,
    version_source: check.version ? 'config_declared' : 'not_captured',
    started_at: started,
    completed_at: started,
  };
  if (signal?.aborted) {
    result.reason_codes.push('CHECK_CANCELLED');
  } else {
    try {
      const cacheKey = await computeCheckCacheKey(root, check, digestMemo);
      if (cacheKey) {
        const hit = await readCheckCache(cacheKey);
        if (hit) {
          result.exit_code = 0;
          result.status = 'PASS';
          result.stdout = hit.stdout;
          result.stderr = hit.stderr;
          result.stdout_truncated = hit.stdout_truncated;
          result.stderr_truncated = hit.stderr_truncated;
          result.cached = true;
          result.cache_key = cacheKey.slice(0, 16);
          result.cached_from_at = hit.created_at;
          result.completed_at = new Date().toISOString();
          return result;
        }
      }
      const execCheck = () => executeRunner(check, check.command, signal);
      const { value: proc, queue_wait_ms } = HEAVY_CHECK_KINDS.has(check.kind)
        ? await withHostSlot(`${check.kind}:${check.id}`, execCheck, { signal })
        : { value: await execCheck(), queue_wait_ms: 0 };
      if (queue_wait_ms > 0) result.queue_wait_ms = queue_wait_ms;
      result.exit_code = proc.exit_code;
      result.signal = proc.signal_code ?? undefined;
      result.stdout = proc.stdout;
      result.stderr = proc.stderr;
      result.stdout_truncated = proc.stdout_truncated;
      result.stderr_truncated = proc.stderr_truncated;
      if (proc.termination_reason || proc.signal_code) {
        result.status = 'UNKNOWN';
        result.reason_codes.push(
          proc.termination_reason === 'timeout'
            ? 'CHECK_TIMED_OUT'
            : proc.termination_reason === 'cancelled'
              ? 'CHECK_CANCELLED'
              : 'CHECK_SIGNALLED',
        );
      } else {
        result.status = proc.exit_code === 0 ? 'PASS' : 'FAIL';
        if (proc.exit_code === 0 && cacheKey) {
          await writeCheckCache(cacheKey, {
            stdout: proc.stdout,
            stderr: proc.stderr,
            stdout_truncated: proc.stdout_truncated,
            stderr_truncated: proc.stderr_truncated,
          }).catch(() => {});
        }
        if (proc.exit_code !== 0) result.reason_codes.push('CHECK_NONZERO_EXIT');
      }
    } catch (error) {
      result.status = 'UNKNOWN';
      result.reason_codes.push('CHECK_START_FAILED');
      result.failure = {
        kind: 'INFRASTRUCTURE',
        message: redactKnownSecrets(
          error instanceof Error ? error.message : 'Check could not start.',
          environment,
        ).slice(0, 1_000),
      };
    }
  }
  result.completed_at = new Date().toISOString();
  return result;
}

export async function runCommandChecks(
  root: string,
  checks: CommandCheckConfig[],
  signal?: AbortSignal,
  concurrency = DEFAULT_CHECK_CONCURRENCY,
): Promise<CommandCheckEvidence[]> {
  const effectiveConcurrency = Math.max(1, Math.min(MAX_CHECK_CONCURRENCY, Math.floor(concurrency || DEFAULT_CHECK_CONCURRENCY)));
  const digestMemo = new Map<string, Promise<string | null>>();
  const results: CommandCheckEvidence[] = [];
  for (let i = 0; i < checks.length; i += effectiveConcurrency) {
    const batch = checks.slice(i, i + effectiveConcurrency);
    const batchResults = await Promise.all(batch.map((check) => runSingleCheck(root, check, signal, digestMemo)));
    results.push(...batchResults);
  }
  return results;
}

function normalizeMatchPath(input: string): string {
  const posix = input.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  return posix === '.' ? '' : posix;
}

const NON_CODE_DOC_OR_ASSET_RE = /(?:^|\/)(?:README[^/]*|CHANGELOG[^/]*|LICENSE[^/]*|\.gitignore|\.gitattributes|\.editorconfig)$|\.(?:md|mdx|txt|rst|png|jpe?g|gif|webp|svg|ico|pdf|woff2?)$/i;
const CODE_CHECK_KINDS = new Set(['syntax', 'lint', 'typecheck', 'test', 'build', 'integration', 'security']);

function isPureNonCodeDiff(changedFiles?: string[]): boolean {
  if (!changedFiles || changedFiles.length === 0) return false;
  return changedFiles.every((f) => NON_CODE_DOC_OR_ASSET_RE.test(normalizeMatchPath(f)));
}

export function shouldRunCheckForChangedFiles(check: CommandCheckConfig, changedFiles?: string[]): boolean {
  if (!changedFiles || changedFiles.length === 0) return true;
  const normalizedInputs = (check.inputs ?? []).map(normalizeMatchPath);
  const isCatchAll = normalizedInputs.length === 0 || normalizedInputs.some((inp) => inp === '');
  if (isCatchAll) {
    // Skip catch-all code checks when the diff only touches documentation/assets/VCS meta files.
    if (CODE_CHECK_KINDS.has(check.kind) && isPureNonCodeDiff(changedFiles)) {
      return false;
    }
    return true;
  }

  const normalizedFiles = changedFiles.map(normalizeMatchPath).filter(Boolean);
  if (normalizedFiles.length === 0) return true;

  return normalizedFiles.some((file) =>
    normalizedInputs.some((inp) => file === inp || file.startsWith(`${inp}/`)),
  );
}

export function resolveCheckTier(check: CommandCheckConfig): 'fast' | 'full' {
  if (check.tier === 'fast' || check.tier === 'full') return check.tier;
  if (check.kind === 'build' || check.kind === 'integration' || !check.required) return 'full';
  return 'fast';
}

const CORE_CONFIG_DIFF_RE = /(?:^|\/)(?:package\.json|bun\.lockb?|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|tsconfig(?:\.[^/]+)?\.json|vitest\.config\.[^/]+|jest\.config\.[^/]+|pytest\.ini|pyproject\.toml|go\.mod|Cargo\.toml)$/i;
const MAX_DIFF_SCOPED_CHANGED_FILES = 12;

function resolvePkgTestBaseCommand(cwd: string): string[] | null {
  const pkgPath = join(cwd, 'package.json');
  if (!existsSync(pkgPath)) return null;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, unknown> };
    const testScript = typeof pkg.scripts?.test === 'string' ? pkg.scripts.test.trim() : '';
    if (!testScript) return null;
    if (/^bun\s+test(?:\s|$)/.test(testScript) && !/[|;&><]/.test(testScript)) {
      return testScript.split(/\s+/);
    }
    if (/^(?:npx\s+)?vitest\s+run(?:\s|$)/.test(testScript) && !/[|;&><]/.test(testScript)) {
      return testScript.startsWith('npx') ? testScript.split(/\s+/) : ['npx', ...testScript.split(/\s+/)];
    }
    if (/^(?:npx\s+)?jest(?:\s|$)/.test(testScript) && !/[|;&><]/.test(testScript)) {
      return testScript.startsWith('npx') ? testScript.split(/\s+/) : ['npx', ...testScript.split(/\s+/)];
    }
  } catch {
    return null;
  }
  return null;
}

function resolveScopedRunnerBase(check: CommandCheckConfig): string[] | null {
  const cmd = check.command;
  if (cmd.length === 0 || cmd.includes('--')) return null;
  const [bin, arg1, arg2] = cmd;
  if (bin === 'bun' && arg1 === 'test' && cmd.length === 2) return ['bun', 'test'];
  if (bin === 'vitest' && arg1 === 'run' && cmd.length === 2) return ['vitest', 'run'];
  if (bin === 'npx' && arg1 === 'vitest' && arg2 === 'run' && cmd.length === 3) return ['npx', 'vitest', 'run'];
  if (bin === 'jest' && cmd.length === 1) return ['jest'];
  if (bin === 'npx' && arg1 === 'jest' && cmd.length === 2) return ['npx', 'jest'];
  if (bin === 'pytest' && cmd.length === 1) return ['pytest'];
  if ((bin === 'python' || bin === 'python3') && arg1 === '-m' && arg2 === 'pytest' && cmd.length === 3) {
    return [bin, '-m', 'pytest'];
  }
  if ((bin === 'bun' && arg1 === 'run' && arg2 === 'test' && cmd.length === 3)
    || ((bin === 'npm' || bin === 'pnpm' || bin === 'yarn') && arg1 === 'run' && arg2 === 'test' && cmd.length === 3)
    || ((bin === 'npm' || bin === 'pnpm' || bin === 'yarn') && arg1 === 'test' && cmd.length === 2)) {
    return resolvePkgTestBaseCommand(check.cwd);
  }
  return null;
}

function findMatchingTestsForFile(workspaceRoot: string, checkCwd: string, relFile: string): string[] {
  const normalized = normalizeMatchPath(relFile);
  if (!normalized) return [];
  const absTarget = resolve(workspaceRoot, normalized);
  const cwdRel = relative(checkCwd, absTarget).replace(/\\/g, '/');
  if (cwdRel.startsWith('..') || cwdRel === '') return [];

  if (TEST_FILE_RE.test(normalized)) {
    return existsSync(absTarget) ? [cwdRel] : [];
  }

  const ext = extname(cwdRel);
  const stem = basename(cwdRel, ext);
  const dir = dirname(cwdRel);
  const candidates: string[] = [];

  if (ext === '.py') {
    candidates.push(join(dir, `test_${stem}.py`), join('tests', `test_${stem}.py`), join('tests', 'unit', `test_${stem}.py`));
  } else if (ext && !ext.endsWith('.json')) {
    for (const suffix of ['.test', '.spec']) {
      candidates.push(
        join(dir, `${stem}${suffix}${ext}`),
        join(dir, '__tests__', `${stem}${suffix}${ext}`),
        join('tests', `${stem}${suffix}${ext}`),
        join('tests', 'unit', `${stem}${suffix}${ext}`),
        join('test', `${stem}${suffix}${ext}`),
      );
      if (cwdRel.startsWith('src/')) {
        const sub = cwdRel.slice('src/'.length);
        const subDir = dirname(sub);
        candidates.push(
          join('tests', subDir, `${stem}${suffix}${ext}`),
          join('tests', 'unit', subDir, `${stem}${suffix}${ext}`),
        );
      }
    }
  }

  const matches: string[] = [];
  for (const cand of candidates) {
    const clean = cand.replace(/\\/g, '/');
    if (existsSync(resolve(checkCwd, clean))) {
      matches.push(clean);
    }
  }
  return matches;
}

export function resolveDiffScopedTestCheck(
  workspaceRoot: string,
  check: CommandCheckConfig,
  changedFiles?: string[],
  tier: 'fast' | 'full' = 'full',
): { check: CommandCheckConfig; scopedFiles?: string[] } {
  if (tier !== 'fast' || check.kind !== 'test' || !changedFiles || changedFiles.length === 0) {
    return { check };
  }
  if (changedFiles.length > MAX_DIFF_SCOPED_CHANGED_FILES || changedFiles.some((f) => CORE_CONFIG_DIFF_RE.test(f))) {
    return { check };
  }
  const baseCommand = resolveScopedRunnerBase(check);
  if (!baseCommand) return { check };

  const matched = new Set<string>();
  const cwdChangedFiles: string[] = [];
  for (const file of changedFiles) {
    const absTarget = resolve(workspaceRoot, normalizeMatchPath(file));
    const cwdRel = relative(check.cwd, absTarget).replace(/\\/g, '/');
    if (cwdRel && !cwdRel.startsWith('..')) {
      cwdChangedFiles.push(cwdRel);
    }
    for (const testRel of findMatchingTestsForFile(workspaceRoot, check.cwd, file)) {
      matched.add(testRel);
    }
  }
  const graphResult = findAffectedTestsByImportGraph(check.cwd, cwdChangedFiles);
  if (graphResult.overflow || graphResult.truncated_scan) {
    return { check };
  }
  for (const testRel of graphResult.tests) {
    matched.add(testRel);
  }
  if (matched.size === 0) return { check };

  const scopedFiles = [...matched].sort();
  return {
    check: {
      ...check,
      command: [...baseCommand, ...scopedFiles],
    },
    scopedFiles,
  };
}

export async function runChecksLayer(
  workspaceRoot: string,
  config: VerificationConfig,
  signal?: AbortSignal,
  changedFiles?: string[],
  tier: 'fast' | 'full' = 'full',
): Promise<LayerResult> {
  if (config.checks.length === 0) {
    return {
      engine: 'checks',
      status: 'SKIPPED',
      duration_ms: 0,
      findings: [],
      limitations: ['no_command_checks_configured'],
    };
  }

  const checksToRun: CommandCheckConfig[] = [];
  const skippedByInputs: CommandCheckConfig[] = [];
  const skippedByTier: CommandCheckConfig[] = [];
  for (const check of config.checks) {
    if (!shouldRunCheckForChangedFiles(check, changedFiles)) {
      skippedByInputs.push(check);
      continue;
    }
    if (tier === 'fast' && resolveCheckTier(check) === 'full') {
      skippedByTier.push(check);
      continue;
    }
    checksToRun.push(check);
  }

  const skippedChecks = [...skippedByInputs, ...skippedByTier];

  if (checksToRun.length === 0) {
    const limitations: string[] = [];
    if (skippedByInputs.length > 0) limitations.push('all_checks_skipped_unchanged_inputs');
    if (skippedByTier.length > 0) limitations.push('skipped_by_fast_tier');
    if (limitations.length === 0) limitations.push('all_checks_skipped_unchanged_inputs');
    return {
      engine: 'checks',
      status: 'SKIPPED',
      duration_ms: 0,
      findings: [],
      limitations,
      metadata: {
        checks: skippedChecks.map((c) => ({ id: c.id, status: 'SKIPPED', required: c.required })),
        skipped_checks: skippedChecks.map((c) => c.id),
        skipped_checks_count: skippedChecks.length,
        ...(skippedByTier.length > 0 ? { skipped_by_fast_tier: skippedByTier.map((c) => c.id) } : {}),
      },
    };
  }

  const scopedFilesByCheckId = new Map<string, string[]>();
  let hasUnscopedCompoundTest = false;
  const effectiveChecksToRun = checksToRun.map((chk) => {
    const scoped = resolveDiffScopedTestCheck(workspaceRoot, chk, changedFiles, tier);
    if (scoped.scopedFiles) {
      scopedFilesByCheckId.set(chk.id, scoped.scopedFiles);
    } else if (tier === 'fast' && chk.kind === 'test' && !resolveScopedRunnerBase(chk)) {
      hasUnscopedCompoundTest = true;
    }
    return scoped.check;
  });

  const started = Date.now();
  const checkResults = await runCommandChecks(
    workspaceRoot,
    effectiveChecksToRun,
    signal,
    config.check_concurrency ?? DEFAULT_CHECK_CONCURRENCY,
  );
  const findings: DriftFinding[] = [];
  let anyFail = false;
  let anyUnknown = false;

  for (const chk of checkResults) {
    if (chk.status === 'FAIL') {
      if (chk.required) anyFail = true;
      const isToolMissing = chk.exit_code === 127;
      findings.push({
        id: `checks:fail:${chk.id}`,
        engine: 'checks',
        severity: chk.required ? 'blocking' : 'warning',
        code: isToolMissing ? 'CHECK_TOOL_MISSING' : 'REQUIRED_CHECK_FAILED',
        title: isToolMissing
          ? `Command check '${chk.id}' (${chk.kind}) could not run: tool not found (exit code 127)`
          : `Command check '${chk.id}' (${chk.kind}) failed with exit code ${chk.exit_code ?? '?'}`,
        detail: extractCheckFailureDetail(chk.stdout, chk.stderr, 800),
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

  const limitations = ['command_checks_use_process_exit_status'];
  if (scopedFilesByCheckId.size > 0) {
    limitations.push('diff_scoped_test_selection');
  }
  if (hasUnscopedCompoundTest) {
    limitations.push('compound_test_script_not_diff_scoped');
  }
  if (skippedByInputs.length > 0) {
    limitations.push('some_checks_skipped_unchanged_inputs');
  }
  if (skippedByTier.length > 0) {
    limitations.push('some_checks_skipped_by_fast_tier');
  }

  const cachedCheckIds = checkResults.filter((c) => c.cached).map((c) => c.id);
  return {
    engine: 'checks',
    status: anyFail ? 'FAIL' : anyUnknown ? 'UNKNOWN' : 'PASS',
    duration_ms: Date.now() - started,
    findings,
    limitations,
    metadata: {
      checks: [
        ...checkResults.map((c) => ({
          id: c.id,
          status: c.status,
          required: c.required,
          ...(scopedFilesByCheckId.has(c.id) ? { scoped_files: scopedFilesByCheckId.get(c.id) } : {}),
        })),
        ...skippedChecks.map((c) => ({ id: c.id, status: 'SKIPPED', required: c.required })),
      ],
      ...(cachedCheckIds.length > 0 ? { cached_checks: cachedCheckIds } : {}),
      ...(skippedChecks.length > 0
        ? {
            skipped_checks: skippedChecks.map((c) => c.id),
            skipped_checks_count: skippedChecks.length,
          }
        : {}),
    },
  };
}
