import { afterEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AdapterInputError } from '../../src/core/foundation/adapter-error';
import { withEngineLock } from '../../src/core/foundation/lock';
import { readOptionalVerificationConfig } from '../../src/core/verification/config';
import { loadRunById } from '../../src/core/verification/evidence-store';
import { recordRunEvidence, runDiffVerification } from '../../src/core/verification/orchestrator';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initGitRepo(dir: string): Promise<void> {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  await writeFile(join(dir, 'app.ts'), 'export const value = 1;\n', 'utf8');
  execFileSync('git', ['add', 'app.ts'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('config.ts AdapterInputError consistency', () => {
  it('throws AdapterInputError for invalid engines, spector, and runner command configs', async () => {
    const cases: Array<{ name: string; payload: unknown }> = [
      { name: 'engines is array', payload: { engines: [] } },
      { name: 'engines.spector is not object', payload: { engines: { spector: 'yes' } } },
      { name: 'engines.spector.enabled is not boolean', payload: { engines: { spector: { enabled: 'true' } } } },
      { name: 'engines.spector.base_url invalid protocol', payload: { engines: { spector: { base_url: 'ftp://localhost:3000' } } } },
      { name: 'runner.command empty', payload: { runner: { command: [] } } },
      { name: 'runner.timeout_ms invalid', payload: { runner: { command: ['echo', '{junit_report}'], timeout_ms: 0 } } },
    ];

    for (const testCase of cases) {
      const dir = await makeTempDir('verity-cfg-err-');
      await mkdir(join(dir, '.verity'), { recursive: true });
      await writeFile(join(dir, '.verity', 'config.json'), JSON.stringify(testCase.payload), 'utf8');

      let caught: unknown;
      try {
        await readOptionalVerificationConfig(dir);
      } catch (err) {
        caught = err;
      }
      expect(caught, testCase.name).toBeInstanceOf(AdapterInputError);
    }
  });
});

describe('recordRunEvidence atomic lock & stale diff_fingerprint rejection', () => {
  it('rejects stale diff_fingerprint inside the ledger lock without mutating the run record', async () => {
    const dir = await makeTempDir('verity-evidence-lock-');
    await initGitRepo(dir);
    await writeFile(join(dir, 'app.ts'), 'export const value = 2;\n', 'utf8');

    const run = await runDiffVerification({ rootDir: dir, engines: [] });

    // Hold the ledger lock while mutating the working tree; recordRunEvidence must wait for the lock
    // and then observe the stale diff_fingerprint atomically inside the lock.
    let evidencePromise!: Promise<unknown>;
    await withEngineLock(dir, 'ledger', async () => {
      evidencePromise = recordRunEvidence({
        rootDir: dir,
        runId: run.run_id,
        waiver: {
          finding_id: 'test-finding',
          reason: 'waived',
          reviewer: 'alice',
        },
      });
      // Give recordRunEvidence a tick to reach the ledger lock.
      await new Promise((r) => setTimeout(r, 30));
      // Mutate the workspace before releasing the lock.
      await writeFile(join(dir, 'app.ts'), 'export const value = 3;\n', 'utf8');
    });

    let caught: unknown;
    try {
      await evidencePromise;
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(AdapterInputError);
    expect((caught as Error).message).toContain('DIFF_FINGERPRINT_MISMATCH');

    const reloaded = await loadRunById(dir, run.run_id);
    expect(reloaded).not.toBe('NOT_FOUND');
    expect(reloaded).not.toBe('INVALID');
    if (typeof reloaded !== 'string') {
      expect(reloaded.waivers).toHaveLength(0);
    }
  });

  it('formatPlanReport caps clones/flows in compact mode and summarizeEcosystem tracks North Star + BLOCK->ALLOW transitions', async () => {
    const { formatPlanReport } = await import('../../src/core/verification/formatters');
    const { VerityTelemetry } = await import('../../src/core/telemetry/telemetry');

    const many = Array.from({ length: 25 }, (_, i) => ({ kind: 'duplicate_candidate', file_a: `a${i}.ts`, file_b: `b${i}.ts` }));
    const formatted = formatPlanReport({ layers: [{ metadata: { clones: many, flows: many } }] }, 'compact');
    const meta = formatted.layers[0]?.metadata as Record<string, unknown>;
    expect((meta.clones as unknown[]).length).toBe(20);
    expect(meta.clones_truncated).toBe(true);
    expect((meta.flows as unknown[]).length).toBe(20);
    expect(meta.flows_truncated).toBe(true);

    const dir = await mkdtemp(join(tmpdir(), 'verity-ns-reg-'));
    try {
      await mkdir(join(dir, '.verity', 'runs'), { recursive: true });
      await mkdir(join(dir, '.strata'), { recursive: true });
      await writeFile(
        join(dir, '.strata', 'strata.log'),
        `${JSON.stringify({ timestamp: new Date().toISOString(), server: 'strata', event: 'tool_call_completed', tool: 'inspect_file', duration_ms: 10, status: 'success', metrics: { bytes_out: 200, source_bytes: 1000 }, bloat_alert: false, domain: { verification_tier: 'semantic' } })}\n`,
        'utf8',
      );
      await writeFile(join(dir, '.verity', 'runs', 'r1.json'), JSON.stringify({ created_at: new Date().toISOString(), diff_fingerprint: 'fp1', gate: { gate: 'BLOCK' }, waivers: [], layers: [] }), 'utf8');
      await writeFile(join(dir, '.verity', 'runs', 'r2.json'), JSON.stringify({ created_at: new Date().toISOString(), diff_fingerprint: 'fp1', gate: { gate: 'ALLOW' }, waivers: [{ id: 'w1' }], layers: [] }), 'utf8');

      const summary = VerityTelemetry.summarizeEcosystem(dir);
      expect(summary.verificationLedger.blockedThenFixedCount).toBe(1);
      expect(summary.verificationLedger.waivedRuns).toBe(1);
      const strataNs = summary.northStar.find((n) => n.server === 'strata');
      expect(strataNs?.value).toBe(80);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
