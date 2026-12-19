import { describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { collectGitDiff } from '../../src/core/foundation/git-diff';
import { publishRunRecord, RUN_SCHEMA, type VerityRunRecord } from '../../src/core/verification/evidence-store';

const CLI_ENTRY = resolve(import.meta.dir, '../../src/cli/index.ts');

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'verity-receipt-')));
  git(dir, 'init');
  git(dir, 'config', 'user.email', 'test@verity.local');
  git(dir, 'config', 'user.name', 'Verity Test');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/app.ts'), 'export const v = 1;\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'init');
  return dir;
}

function makeRunRecord(dir: string, runId: string, diff: Awaited<ReturnType<typeof collectGitDiff>>): VerityRunRecord {
  const now = new Date().toISOString();
  return {
    schema: RUN_SCHEMA,
    run_id: runId,
    verity_version: '0.4.3',
    created_at: now,
    updated_at: now,
    workspace_root: dir,
    base_ref: 'HEAD',
    base_sha: diff.base_sha,
    candidate: diff.candidate,
    candidate_sha: diff.candidate_sha,
    diff_fingerprint: diff.diff_fingerprint,
    changed_files: diff.changed_files,
    matched_invariants: [],
    layers: [{ engine: 'checks', status: 'PASS', duration_ms: 1, findings: [], limitations: [] }],
    correlated_findings: [],
    ui_plan: [],
    spector_evidence: [],
    waivers: [],
    gate: {
      gate: 'ALLOW',
      verification: 'PASS',
      enforcement: 'advisory',
      unwaived_blocking: [],
      warnings: [],
      waived_findings: [],
      failed_engines: [],
      unknown_engines: [],
      skipped_engines: [],
      limitations: [],
    },
    evidence_path: `.verity/runs/${runId}.json`,
  };
}

describe('verity verify-receipt', () => {
  test('returns exit 0 when receipt fingerprint matches, gate is ALLOW, and no waivers expired', async () => {
    const dir = makeRepo();
    try {
      writeFileSync(join(dir, 'src/app.ts'), 'export const v = 2;\n');
      const diff = await collectGitDiff(dir, 'HEAD', 'working-tree');
      const runId = '11111111-1111-4111-8111-111111111111';
      await publishRunRecord(dir, makeRunRecord(dir, runId, diff));

      const okProc = spawnSync(process.execPath, ['run', CLI_ENTRY, 'verify-receipt', '--root', dir, '--json'], {
        encoding: 'utf8',
      });
      expect(okProc.status).toBe(0);
      expect((JSON.parse(okProc.stdout) as { status: string }).status).toBe('PASS');

      // Mutate 1 byte -> DIFF_FINGERPRINT_MISMATCH (exit 1)
      writeFileSync(join(dir, 'src/app.ts'), 'export const v = 3;\n');
      const mismatchProc = spawnSync(process.execPath, ['run', CLI_ENTRY, 'verify-receipt', '--root', dir, '--run-id', runId, '--json'], {
        encoding: 'utf8',
      });
      expect(mismatchProc.status).toBe(1);
      expect((JSON.parse(mismatchProc.stdout) as { reasons: string[] }).reasons.join(' ')).toContain('DIFF_FINGERPRINT_MISMATCH');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('fails on expired waivers (exit 1) and returns NOT_FOUND (exit 2) when missing', async () => {
    const dir = makeRepo();
    try {
      const missingProc = spawnSync(process.execPath, ['run', CLI_ENTRY, 'verify-receipt', '--root', dir, '--json'], {
        encoding: 'utf8',
      });
      expect(missingProc.status).toBe(2);

      writeFileSync(join(dir, 'src/app.ts'), 'export const v = 2;\n');
      const diff = await collectGitDiff(dir, 'HEAD', 'working-tree');
      const runId = '22222222-2222-4222-8222-222222222222';
      const rec = makeRunRecord(dir, runId, diff);
      rec.waivers.push({
        id: 'auto-waiver:old',
        finding_id: 'integrity:bypass:src/app.ts',
        diff_fingerprint: diff.diff_fingerprint,
        reason: 'old migration',
        reviewer: 'invariants.yml:auto_waivers',
        created_at: new Date().toISOString(),
        source: 'auto_waiver',
        expires_at: '2020-01-01',
      });
      const filePath = await publishRunRecord(dir, rec);

      const expiredProc = spawnSync(process.execPath, ['run', CLI_ENTRY, 'verify-receipt', '--root', dir, '--run-file', filePath, '--json'], {
        encoding: 'utf8',
      });
      expect(expiredProc.status).toBe(1);
      expect((JSON.parse(expiredProc.stdout) as { reasons: string[] }).reasons.join(' ')).toContain('EXPIRED_WAIVER');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('enforces --fail-on-waived and --max-age-minutes flags', async () => {
    const dir = makeRepo();
    try {
      writeFileSync(join(dir, 'src/app.ts'), 'export const v = 2;\n');
      const diff = await collectGitDiff(dir, 'HEAD', 'working-tree');
      const runId = '33333333-3333-4333-8333-333333333333';
      const rec = makeRunRecord(dir, runId, diff);
      rec.created_at = new Date(Date.now() - 120 * 60 * 1000).toISOString();
      rec.waivers.push({
        id: 'waiver:ok',
        finding_id: 'integrity:bypass:src/app.ts',
        diff_fingerprint: diff.diff_fingerprint,
        reason: 'temporary waiver',
        reviewer: 'qa',
        created_at: new Date().toISOString(),
      });
      await publishRunRecord(dir, rec);

      const proc = spawnSync(
        process.execPath,
        ['run', CLI_ENTRY, 'verify-receipt', '--root', dir, '--run-id', runId, '--fail-on-waived', '--max-age-minutes', '60', '--json'],
        { encoding: 'utf8' },
      );
      expect(proc.status).toBe(1);
      const reasons = (JSON.parse(proc.stdout) as { reasons: string[] }).reasons.join(' ');
      expect(reasons).toContain('WAIVED_FINDINGS_DISALLOWED');
      expect(reasons).toContain('RECEIPT_EXPIRED');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('resolves active receipt by fingerprint and enforces --expect-base-sha and --expect-agent', async () => {
    const dir = makeRepo();
    try {
      writeFileSync(join(dir, 'src/app.ts'), 'export const v = 2;\n');
      const diff = await collectGitDiff(dir, 'HEAD', 'working-tree');
      const runId = '44444444-4444-4444-8444-444444444444';
      const rec = makeRunRecord(dir, runId, diff);
      rec.provenance = { agent_id: 'subagent-a', role: 'worker' };
      await publishRunRecord(dir, rec);

      // Publish a newer run on a different fingerprint so latest.json moves away from runId.
      const otherRunId = '55555555-5555-4555-8555-555555555555';
      const otherRec = makeRunRecord(dir, otherRunId, { ...diff, diff_fingerprint: '9'.repeat(64) });
      otherRec.created_at = new Date(Date.now() + 10_000).toISOString();
      await publishRunRecord(dir, otherRec);

      // Matching base_sha + agent_id passes via by-fingerprint lookup (without --run-id).
      const okProc = spawnSync(
        process.execPath,
        [
          'run',
          CLI_ENTRY,
          'verify-receipt',
          '--root',
          dir,
          '--expect-base-sha',
          diff.base_sha.slice(0, 12),
          '--expect-agent',
          'subagent-a',
          '--json',
        ],
        { encoding: 'utf8' },
      );
      expect(okProc.status).toBe(0);
      const okBody = JSON.parse(okProc.stdout) as { run_id: string; provenance?: { agent_id?: string } };
      expect(okBody.run_id).toBe(runId);
      expect(okBody.provenance?.agent_id).toBe('subagent-a');

      // Mismatched base_sha + agent_id fails deterministically.
      const badProc = spawnSync(
        process.execPath,
        [
          'run',
          CLI_ENTRY,
          'verify-receipt',
          '--root',
          dir,
          '--expect-base-sha',
          'deadbeef0000',
          '--expect-agent',
          'subagent-b',
          '--json',
        ],
        { encoding: 'utf8' },
      );
      expect(badProc.status).toBe(1);
      const badReasons = (JSON.parse(badProc.stdout) as { reasons: string[] }).reasons.join(' ');
      expect(badReasons).toContain('BASE_SHA_MISMATCH');
      expect(badReasons).toContain('AGENT_ATTRIBUTION_MISMATCH');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
