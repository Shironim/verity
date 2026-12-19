import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { runGit } from './foundation/git-diff';
import { globToRegExp, isAutoWaiverExpired, loadInvariantsDocument } from './foundation/invariants';
import { resolveGitHooksDir } from './hooks/scaffold';
import { inspectEngineReadiness } from './readiness/engine-readiness';
import { readOptionalVerificationConfig } from './verification/config';
import { validRunRecord } from './verification/evidence-store';

export type DoctorCheckStatus = 'PASS' | 'WARN' | 'ERROR';

export interface DoctorCheckResult {
  id: string;
  category: 'config' | 'invariants' | 'engines' | 'hooks' | 'ledger';
  status: DoctorCheckStatus;
  message: string;
  remediation?: string;
}

export interface DoctorReport {
  workspace_root: string;
  status: 'OK' | 'WARN' | 'ERROR';
  counts: {
    pass: number;
    warn: number;
    error: number;
  };
  checks: DoctorCheckResult[];
}

const STALE_LOCK_AGE_MS = 10 * 60 * 1000;
const MAX_TRACKED_FILES = 10_000;

async function listTrackedFiles(rootDir: string): Promise<string[] | null> {
  try {
    const out = await runGit(rootDir, ['ls-files', '-z']);
    const files = out.split('\0').filter(Boolean);
    return files.slice(0, MAX_TRACKED_FILES);
  } catch {
    return null;
  }
}

export async function runDoctor(rootDir: string = process.cwd()): Promise<DoctorReport> {
  const workspaceRoot = await realpath(rootDir);
  const checks: DoctorCheckResult[] = [];

  // 1. Validate .verity/config.json
  let loadedConfig;
  try {
    loadedConfig = await readOptionalVerificationConfig(workspaceRoot);
    checks.push({
      id: 'config:schema',
      category: 'config',
      status: 'PASS',
      message: loadedConfig
        ? `.verity/config.json valid (${loadedConfig.checks.length} check(s) configured).`
        : 'No .verity/config.json found (standalone defaults active).',
    });
  } catch (error) {
    checks.push({
      id: 'config:schema',
      category: 'config',
      status: 'ERROR',
      message: `.verity/config.json invalid: ${error instanceof Error ? error.message : String(error)}`,
      remediation: 'Fix JSON syntax or schema errors in .verity/config.json, or re-run `verity init`.',
    });
  }

  // 2. Validate .verity/invariants.yml + dead glob & expired waiver checks
  const trackedFiles = await listTrackedFiles(workspaceRoot);
  try {
    const invDoc = await loadInvariantsDocument(workspaceRoot);
    checks.push({
      id: 'invariants:schema',
      category: 'invariants',
      status: 'PASS',
      message: `.verity/invariants.yml valid (${invDoc.invariants.length} invariant(s), ${invDoc.auto_waivers.length} auto_waiver(s)).`,
    });

    if (trackedFiles && trackedFiles.length > 0) {
      const deadGlobs: string[] = [];
      for (const glob of invDoc.exempt_paths) {
        const re = globToRegExp(glob);
        if (!trackedFiles.some((f) => re.test(f))) deadGlobs.push(`exempt_paths:${glob}`);
      }
      for (const inv of invDoc.invariants) {
        for (const glob of inv.paths) {
          const re = globToRegExp(glob);
          if (!trackedFiles.some((f) => re.test(f))) deadGlobs.push(`invariants[${inv.id}]:${glob}`);
        }
      }
      for (const waiver of invDoc.auto_waivers) {
        for (const glob of waiver.paths ?? []) {
          const re = globToRegExp(glob);
          if (!trackedFiles.some((f) => re.test(f))) deadGlobs.push(`auto_waivers[${waiver.id}]:${glob}`);
        }
      }
      if (deadGlobs.length > 0) {
        checks.push({
          id: 'invariants:dead-globs',
          category: 'invariants',
          status: 'WARN',
          message: `Detected ${deadGlobs.length} glob(s) matching zero tracked files: ${deadGlobs.slice(0, 5).join(', ')}.`,
          remediation: 'Update or remove stale glob patterns in .verity/invariants.yml.',
        });
      }
    }

    const expiredWaivers = invDoc.auto_waivers.filter((w) => isAutoWaiverExpired(w));
    if (expiredWaivers.length > 0) {
      checks.push({
        id: 'invariants:expired-waivers',
        category: 'invariants',
        status: 'WARN',
        message: `${expiredWaivers.length} auto_waiver(s) expired: ${expiredWaivers.map((w) => w.id).join(', ')}.`,
        remediation: 'Remove or renew expired entries in .verity/invariants.yml.',
      });
    }
  } catch (error) {
    checks.push({
      id: 'invariants:schema',
      category: 'invariants',
      status: 'ERROR',
      message: `.verity/invariants.yml invalid: ${error instanceof Error ? error.message : String(error)}`,
      remediation: 'Fix YAML syntax or field validation errors in .verity/invariants.yml.',
    });
  }

  // 3. Engine readiness
  try {
    const readiness = inspectEngineReadiness({
      workspaceRoot,
      config: loadedConfig,
      probeVersions: true,
    });
    const readyCount = readiness.filter((r) => r.status === 'ready').length;
    const needsInit = readiness.filter((r) => r.status === 'needs_init');
    checks.push({
      id: 'engines:readiness',
      category: 'engines',
      status: needsInit.length > 0 ? 'WARN' : 'PASS',
      message: `${readyCount}/${readiness.length} optional enhancer engine(s) ready${needsInit.length > 0 ? ` (${needsInit.map((e) => e.engine).join(', ')} need init)` : ''}.`,
      ...(needsInit.length > 0
        ? { remediation: needsInit.map((e) => e.recommended_action).filter(Boolean).join(' ; ') }
        : {}),
    });
  } catch (error) {
    checks.push({
      id: 'engines:readiness',
      category: 'engines',
      status: 'WARN',
      message: `Unable to inspect engine readiness: ${error instanceof Error ? error.message : String(error)}`,
    });
  }

  // 4. Git pre-commit hook status (supports regular repos, linked worktrees, and submodules)
  const hooksDir = resolveGitHooksDir(workspaceRoot);
  const gitHookPath = hooksDir ? join(hooksDir, 'pre-commit') : resolve(workspaceRoot, '.git/hooks/pre-commit');
  if (existsSync(gitHookPath)) {
    try {
      const content = readFileSync(gitHookPath, 'utf8');
      const hasVerity = /verity\s+hook\s+verify-gate/i.test(content);
      checks.push({
        id: 'hooks:git-pre-commit',
        category: 'hooks',
        status: hasVerity ? 'PASS' : 'WARN',
        message: hasVerity
          ? 'Git pre-commit hook invokes verity verify-gate.'
          : 'Git pre-commit hook exists but does not invoke verity verify-gate.',
        ...(hasVerity ? {} : { remediation: 'Run `verity init` or add `verity hook verify-gate --git --staged` to pre-commit.' }),
      });
    } catch {
      checks.push({
        id: 'hooks:git-pre-commit',
        category: 'hooks',
        status: 'WARN',
        message: 'Could not read .git/hooks/pre-commit.',
      });
    }
  } else {
    checks.push({
      id: 'hooks:git-pre-commit',
      category: 'hooks',
      status: 'WARN',
      message: 'No .git/hooks/pre-commit installed.',
      remediation: 'Run `verity init` to scaffold hooks for your workspace.',
    });
  }

  // 5. Ledger (.verity/runs/) and stale lock health
  const verityDir = resolve(workspaceRoot, '.verity');
  const runsDir = join(verityDir, 'runs');
  if (existsSync(runsDir)) {
    let entries: string[] = [];
    try {
      entries = readdirSync(runsDir);
    } catch {
      entries = [];
    }
    const pendingFiles = entries.filter((name) => name.endsWith('.pending'));
    const runFiles = entries.filter((name) => name.endsWith('.json') && name !== 'latest.json');
    let corruptCount = 0;
    for (const file of runFiles.slice(0, 50)) {
      try {
        const parsed = JSON.parse(readFileSync(join(runsDir, file), 'utf8'));
        if (!validRunRecord(parsed)) corruptCount += 1;
      } catch {
        corruptCount += 1;
      }
    }
    const issues: string[] = [];
    if (pendingFiles.length > 0) issues.push(`${pendingFiles.length} orphaned .pending file(s)`);
    if (corruptCount > 0) issues.push(`${corruptCount} invalid run record(s)`);
    checks.push({
      id: 'ledger:runs',
      category: 'ledger',
      status: issues.length > 0 ? 'WARN' : 'PASS',
      message: issues.length > 0
        ? `.verity/runs/ issues detected: ${issues.join(', ')}.`
        : `.verity/runs/ healthy (${runFiles.length} run record(s)).`,
      ...(issues.length > 0
        ? { remediation: 'Remove orphaned .pending or corrupted run JSON files from .verity/runs/.' }
        : {}),
    });
  } else {
    checks.push({
      id: 'ledger:runs',
      category: 'ledger',
      status: 'PASS',
      message: 'No .verity/runs/ directory yet (created automatically on first `verity verify`).',
    });
  }

  const locksDir = join(verityDir, 'locks');
  if (existsSync(locksDir)) {
    const staleLocks: string[] = [];
    const nowMs = Date.now();
    try {
      for (const name of readdirSync(locksDir)) {
        const info = lstatSync(join(locksDir, name));
        if (nowMs - info.mtimeMs > STALE_LOCK_AGE_MS) staleLocks.push(name);
      }
    } catch {
      // Ignore unreadable locks directory.
    }
    if (staleLocks.length > 0) {
      checks.push({
        id: 'ledger:stale-locks',
        category: 'ledger',
        status: 'WARN',
        message: `Detected ${staleLocks.length} stale lock file(s): ${staleLocks.join(', ')}.`,
        remediation: 'Confirm no verity process is running, then remove stale lock files from .verity/locks/.',
      });
    }
  }

  const pass = checks.filter((c) => c.status === 'PASS').length;
  const warn = checks.filter((c) => c.status === 'WARN').length;
  const error = checks.filter((c) => c.status === 'ERROR').length;
  return {
    workspace_root: workspaceRoot,
    status: error > 0 ? 'ERROR' : warn > 0 ? 'WARN' : 'OK',
    counts: { pass, warn, error },
    checks,
  };
}

export function formatDoctorReportMarkdown(report: DoctorReport): string {
  const lines = [
    `# Verity Doctor: \`${report.status}\``,
    '',
    `- **Workspace:** \`${report.workspace_root}\``,
    `- **Summary:** ${report.counts.pass} PASS · ${report.counts.warn} WARN · ${report.counts.error} ERROR`,
    '',
  ];
  for (const check of report.checks) {
    lines.push(`- **[${check.status}]** \`${check.id}\` — ${check.message}`);
    if (check.remediation) {
      lines.push(`  - *Fix:* ${check.remediation}`);
    }
  }
  return lines.join('\n');
}
