import { describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runDoctor } from '../../src/core/doctor';

const CLI_ENTRY = resolve(import.meta.dir, '../../src/cli/index.ts');

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'verity-doctor-')));
  git(dir, 'init');
  git(dir, 'config', 'user.email', 'test@verity.local');
  git(dir, 'config', 'user.name', 'Verity Test');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/index.ts'), 'export const ok = true;\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'init');
  return dir;
}

describe('verity doctor', () => {
  test('reports dead globs, expired auto_waivers, orphaned pending runs, and stale locks', async () => {
    const dir = makeRepo();
    try {
      mkdirSync(join(dir, '.verity/runs'), { recursive: true });
      mkdirSync(join(dir, '.verity/locks'), { recursive: true });
      writeFileSync(
        join(dir, '.verity/invariants.yml'),
        [
          'invariants:',
          '  - id: dead-inv',
          '    paths: ["nonexistent/**"]',
          '    rule: "dead rule"',
          'auto_waivers:',
          '  - id: old-waiver',
          '    finding_id: "integrity:*"',
          '    reason: "expired"',
          '    expires_at: "2020-01-01"',
          '',
        ].join('\n'),
      );
      writeFileSync(join(dir, '.verity/runs/abc.pending'), '{}');
      const lockFile = join(dir, '.verity/locks/ledger.lock');
      writeFileSync(lockFile, '12345');
      const past = new Date(Date.now() - 20 * 60 * 1000);
      utimesSync(lockFile, past, past);

      const report = await runDoctor(dir);
      expect(report.status).toBe('WARN');
      expect(report.checks.some((c) => c.id === 'invariants:dead-globs' && c.status === 'WARN')).toBe(true);
      expect(report.checks.some((c) => c.id === 'invariants:expired-waivers' && c.status === 'WARN')).toBe(true);
      expect(report.checks.some((c) => c.id === 'ledger:runs' && c.status === 'WARN')).toBe(true);
      expect(report.checks.some((c) => c.id === 'ledger:stale-locks' && c.status === 'WARN')).toBe(true);

      const strictProc = spawnSync(process.execPath, ['run', CLI_ENTRY, 'doctor', '--root', dir, '--strict', '--json'], {
        encoding: 'utf8',
      });
      expect(strictProc.status).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);

  test('reports ERROR and exits 1 when .verity/config.json is malformed', async () => {
    const dir = makeRepo();
    try {
      mkdirSync(join(dir, '.verity'), { recursive: true });
      writeFileSync(join(dir, '.verity/config.json'), '{not-json');

      const proc = spawnSync(process.execPath, ['run', CLI_ENTRY, 'doctor', '--root', dir, '--json'], {
        encoding: 'utf8',
      });
      expect(proc.status).toBe(1);
      const parsed = JSON.parse(proc.stdout) as { status: string; counts: { error: number } };
      expect(parsed.status).toBe('ERROR');
      expect(parsed.counts.error).toBeGreaterThanOrEqual(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);
});
