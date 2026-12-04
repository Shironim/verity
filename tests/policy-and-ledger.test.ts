import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AdapterRuntime } from '../src/core/adapters';
import { renderDossierMarkdown } from '../src/core/dossier';
import { loadRepoInvariants, matchInvariantsForPaths } from '../src/core/invariants';
import { loadLatestRun, RUN_SCHEMA, type VerityRunRecord } from '../src/core/verification/evidence-store';
import { evaluateStackedGate } from '../src/core/verification/policy';
import { recordRunEvidence, runDiffVerification } from '../src/core/verification/orchestrator';

const tempDirs: string[] = [];

function createRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'verity-ledger-'));
  tempDirs.push(dir);
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/billing.ts'), 'export const price = 100;\n');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Stacked gate, invariants, and atomic evidence ledger', () => {
  test('loads optional .verity/invariants.yml and rejects malformed YAML', async () => {
    const dir = createRepo();
    expect(await loadRepoInvariants(dir)).toEqual([]);

    mkdirSync(join(dir, '.verity'), { recursive: true });
    writeFileSync(
      join(dir, '.verity/invariants.yml'),
      `invariants:\n  - id: INV-BILLING\n    paths: ["src/billing*"]\n    rule: "Keep pricing single-source."\n    severity: blocking\n    required_engines: ["septum"]\n`,
    );
    const invs = await loadRepoInvariants(dir);
    expect(invs.length).toBe(1);
    expect(matchInvariantsForPaths(invs, ['src/billing.ts'])[0]?.id).toBe('INV-BILLING');

    writeFileSync(join(dir, '.verity/invariants.yml'), 'invariants: [invalid');
    await expect(loadRepoInvariants(dir)).rejects.toThrow();
  });

  test('UNKNOWN engine status always produces BLOCK and cannot become ALLOW', () => {
    const gate = evaluateStackedGate({
      diff_fingerprint: 'a'.repeat(64),
      layers: [
        { engine: 'septum', status: 'UNKNOWN', duration_ms: 5, findings: [], limitations: [] },
      ],
      correlated_findings: [],
      matched_invariants: [],
      waivers: [],
      ui_plan: [],
    });
    expect(gate.verification).toBe('UNKNOWN');
    expect(gate.gate).toBe('BLOCK');
  });

  test('waivers are strictly bound to diff_fingerprint and stale workspaces reject attachments', async () => {
    const dir = createRepo();
    writeFileSync(join(dir, 'src/billing.ts'), 'export const price = 200;\n');
    writeFileSync(join(dir, 'openapi.yml'), 'openapi: 3.0.3\ninfo:\n  title: T\n  version: 1.0.0\npaths: {}\n');

    const mockRuntime: AdapterRuntime = {
      resolveBinary: (cands) => (cands.includes('openapi-mcp') ? '/usr/local/bin/openapi-mcp' : undefined),
      withMcpSession: async () => { throw new Error('unused'); },
      runCommand: async () => ({
        exit_code: 1,
        stdout: JSON.stringify({
          issues: [{ severity: 'error', code: 'MISSING_ERROR_CONTRACT', message: 'Missing 4xx', line: 3 }],
        }),
        stderr: '',
      }),
    };

    const run = await runDiffVerification({ rootDir: dir, base: 'HEAD', runtime: mockRuntime });
    expect(run.gate.gate).toBe('BLOCK');
    const blockingId = run.gate.unwaived_blocking[0]!.id;

    // Apply waiver on exact same diff_fingerprint -> flips to ALLOW
    const waivedRun = await recordRunEvidence({
      rootDir: dir,
      runId: run.run_id,
      waiver: { finding_id: blockingId, reason: 'Intentional draft spec', reviewer: 'dimas' },
    });
    expect(waivedRun.gate.gate).toBe('ALLOW');
    expect(waivedRun.gate.waived_findings.length).toBe(1);

    const md = renderDossierMarkdown(waivedRun);
    expect(md).toContain('# Verity Verification Dossier');
    expect(md).toContain('Intentional draft spec');

    // Mutate workspace file -> diff_fingerprint mismatches -> recordRunEvidence must reject!
    writeFileSync(join(dir, 'src/billing.ts'), 'export const price = 300;\n');
    await expect(
      recordRunEvidence({
        rootDir: dir,
        runId: run.run_id,
        spector: { route: '/billing', status: 'PASS' },
      }),
    ).rejects.toThrow(/DIFF_FINGERPRINT_MISMATCH/);

    const staleMd = renderDossierMarkdown(waivedRun, { currentDiffFingerprint: 'f'.repeat(64) });
    expect(staleMd).toContain('STALE: workspace changed after this run');
  });

  test('loadLatestRun returns newest run even when >200 runs exist and newest UUID sorts first', async () => {
    const dir = createRepo();
    const runsDir = join(dir, '.verity/runs');
    mkdirSync(runsDir, { recursive: true });

    const makeRecord = (runId: string, createdAt: string): VerityRunRecord => ({
      schema: RUN_SCHEMA,
      run_id: runId,
      verity_version: '1.0.0',
      created_at: createdAt,
      updated_at: createdAt,
      workspace_root: dir,
      base_ref: 'HEAD',
      base_sha: 'a'.repeat(40),
      candidate: 'working-tree',
      candidate_sha: null,
      diff_fingerprint: 'b'.repeat(64),
      changed_files: [],
      matched_invariants: [],
      layers: [],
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
    });

    const olderTime = new Date(Date.now() - 60_000);
    for (let i = 1; i <= 205; i++) {
      const hex = i.toString(16).padStart(12, '0');
      const id = `ffffffff-ffff-4fff-8fff-${hex}`;
      const p = join(runsDir, `${id}.json`);
      writeFileSync(p, JSON.stringify(makeRecord(id, '2026-01-01T00:00:00.000Z')));
      utimesSync(p, olderTime, olderTime);
    }

    const newestId = '00000000-0000-4000-8000-000000000001';
    const newestPath = join(runsDir, `${newestId}.json`);
    writeFileSync(newestPath, JSON.stringify(makeRecord(newestId, '2026-12-05T00:00:00.000Z')));
    const nowTime = new Date();
    utimesSync(newestPath, nowTime, nowTime);

    const loaded = await loadLatestRun(dir);
    expect(loaded).not.toBe('NOT_FOUND');
    expect(loaded).not.toBe('INVALID');
    expect((loaded as VerityRunRecord).run_id).toBe(newestId);
  });
});
