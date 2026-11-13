import { lstat, readdir } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { CommandCheckConfig, CommandCheckEvidence } from './types';
import { executeRunner, redactKnownSecrets, safeCommand } from './process';
import { isExcludedDirectoryName, isExcludedRelativePath } from '../discovery/ignore';

/** Expand declared scopes before/after execution and at gate evaluation, including new files. */
export async function commandCheckInputPaths(root: string, checks: Array<Pick<CommandCheckConfig, 'inputs'>>): Promise<string[]> {
  const paths = new Set<string>();
  let visited = 0;
  const visit = async (path: string): Promise<void> => {
    if (++visited > 2_000 || paths.size >= 500) { paths.add('<command check scope exceeds limits>'); return; }
    const absolute = resolve(root, path);
    const rel = relative(root, absolute).split(sep).join('/');
    try {
      if (isAbsolute(rel) || rel === '..' || rel.startsWith('../')) throw new Error('Outside workspace');
      let cursor = root;
      for (const part of rel.split('/').filter(Boolean)) {
        cursor = resolve(cursor, part);
        if ((await lstat(cursor)).isSymbolicLink()) throw new Error('Symlink input');
      }
      const info = await lstat(absolute);
      if (info.isFile()) { paths.add(rel); return; }
      if (!info.isDirectory()) throw new Error('Unsupported input');
      for (const entry of (await readdir(absolute, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
        if (visited >= 2_000 || paths.size >= 500) { paths.add('<command check scope exceeds limits>'); break; }
        const child = rel ? rel + '/' + entry.name : entry.name;
        if (entry.isDirectory() && (isExcludedDirectoryName(entry.name) || isExcludedRelativePath(child, true))) continue;
        if (child === '.verity/runs') continue;
        if (/^\.verity\/verity\.db(?:-wal|-shm)?$/.test(child)) continue;
        await visit(child);
      }
    } catch { paths.add(rel || '<command check input unavailable>'); }
  };
  for (const path of [...new Set(checks.flatMap((check) => check.inputs))].sort()) await visit(path);
  return [...paths].sort();
}

export async function runCommandChecks(root: string, checks: CommandCheckConfig[], signal?: AbortSignal): Promise<CommandCheckEvidence[]> {
  const results: CommandCheckEvidence[] = [];
  for (const check of checks) {
    const started = new Date().toISOString();
    const environment = { ...process.env as Record<string, string>, ...check.env };
    const result: CommandCheckEvidence = {
      id: check.id, kind: check.kind, required: check.required, status: 'NOT_RUN', reason_codes: [],
      command: safeCommand(check.command, environment), cwd: relative(root, check.cwd) || '.', inputs: check.inputs,
      environment_keys: Object.keys(environment).sort(), version: check.version ?? null,
      version_source: check.version ? 'config_declared' : 'not_captured',
      started_at: started, completed_at: started,
    };
    if (signal?.aborted) {
      result.reason_codes.push('CHECK_CANCELLED');
    } else {
      try {
        const process = await executeRunner(check, check.command, signal);
        result.exit_code = process.exit_code;
        result.signal = process.signal_code ?? undefined;
        result.stdout = process.stdout;
        result.stderr = process.stderr;
        result.stdout_truncated = process.stdout_truncated;
        result.stderr_truncated = process.stderr_truncated;
        if (process.termination_reason || process.signal_code) {
          result.status = 'UNKNOWN';
          result.reason_codes.push(process.termination_reason === 'timeout' ? 'CHECK_TIMED_OUT' : process.termination_reason === 'cancelled' ? 'CHECK_CANCELLED' : 'CHECK_SIGNALLED');
        } else {
          result.status = process.exit_code === 0 ? 'PASS' : 'FAIL';
          if (process.exit_code !== 0) result.reason_codes.push('CHECK_NONZERO_EXIT');
        }
      } catch (error) {
        result.status = 'UNKNOWN';
        result.reason_codes.push('CHECK_START_FAILED');
        result.failure = { kind: 'INFRASTRUCTURE', message: redactKnownSecrets(error instanceof Error ? error.message : 'Check could not start.', environment).slice(0, 1_000) };
      }
    }
    result.completed_at = new Date().toISOString();
    results.push(result);
  }
  return results;
}
