import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  computeCheckCacheKey,
  isCacheableCheck,
  pruneExpiredCheckCache,
  readCheckCache,
  writeCheckCache,
} from '../../src/core/foundation/check-cache';
import { parseArgs } from '../../src/cli/arguments';
import { withHostSlot } from '../../src/core/foundation/host-semaphore';
import type { CommandCheckConfig } from '../../src/core/foundation/types';
import { formatVerityStatsText } from '../../src/core/telemetry/sibling-reader';
import { VerityTelemetry } from '../../src/core/telemetry/telemetry';
import {
  loadRunByFingerprint,
  pruneOldRunRecords,
  publishRunRecord,
  RUN_SCHEMA,
  type VerityRunRecord,
} from '../../src/core/verification/evidence-store';

function makeTempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function makeRecord(dir: string, runId: string, diffFingerprint: string, createdAt: string, candidate = 'working-tree'): VerityRunRecord {
  return {
    schema: RUN_SCHEMA,
    run_id: runId,
    verity_version: '0.4.3',
    created_at: createdAt,
    updated_at: createdAt,
    workspace_root: dir,
    base_ref: 'HEAD',
    base_sha: 'a'.repeat(40),
    candidate,
    candidate_sha: null,
    diff_fingerprint: diffFingerprint,
    changed_files: [],
    matched_invariants: [],
    layers: [],
    correlated_findings: [],
    ui_plan: [],
    spector_evidence: [],
    waivers: [],
    provenance: { agent_id: 'worker-1', role: 'worker' },
    gate: {
      gate: 'ALLOW',
      verification: 'PASS',
      enforcement: 'warn',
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

describe('multi-agent verification foundation (Phases 1 & 3)', () => {
  test('indexes runs by diff_fingerprint so concurrent runs do not overwrite lookup', async () => {
    const dir = makeTempDir('verity-fp-idx-');
    try {
      const idA = '10000000-0000-4000-8000-000000000001';
      const idB = '10000000-0000-4000-8000-000000000002';
      const fpA = '1'.repeat(64);
      const fpB = '2'.repeat(64);

      await publishRunRecord(dir, makeRecord(dir, idA, fpA, '2026-12-19T00:00:01.000Z'));
      await publishRunRecord(dir, makeRecord(dir, idB, fpB, '2026-12-19T00:00:02.000Z'));

      const loadedA = await loadRunByFingerprint(dir, fpA, 'working-tree');
      const loadedB = await loadRunByFingerprint(dir, fpB, 'working-tree');
      expect(typeof loadedA === 'object' && loadedA.run_id).toBe(idA);
      expect(typeof loadedA === 'object' && loadedA.provenance?.agent_id).toBe('worker-1');
      expect(typeof loadedB === 'object' && loadedB.run_id).toBe(idB);
      expect(await loadRunByFingerprint(dir, fpA, 'staged')).toBe('NOT_FOUND');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('pruneOldRunRecords preserves young runs under TTL and cleans orphaned fingerprint index entries', async () => {
    const dir = makeTempDir('verity-ttl-prune-');
    try {
      const ids = [
        '20000000-0000-4000-8000-000000000001',
        '20000000-0000-4000-8000-000000000002',
        '20000000-0000-4000-8000-000000000003',
      ];
      const fps = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)];
      for (let i = 0; i < ids.length; i++) {
        await publishRunRecord(dir, makeRecord(dir, ids[i]!, fps[i]!, `2026-12-19T00:00:0${i}.000Z`), {
          minRetainAgeMinutes: 60,
          maxRetainedRuns: 1,
        });
      }
      const runsDir = join(dir, '.verity/runs');
      // All 3 are younger than 60m -> none pruned despite maxRetainedRuns=1.
      expect(existsSync(join(runsDir, `${ids[0]}.json`))).toBe(true);
      expect(existsSync(join(runsDir, `${ids[1]}.json`))).toBe(true);
      expect(existsSync(join(runsDir, `${ids[2]}.json`))).toBe(true);

      // Age run 0 to 120 minutes ago -> pruned, and its by-fingerprint index entry cleaned up.
      const oldDate = new Date(Date.now() - 120 * 60_000);
      utimesSync(join(runsDir, `${ids[0]}.json`), oldDate, oldDate);
      const deleted = await pruneOldRunRecords(runsDir, ids[2]!, 1, { minRetainAgeMinutes: 60 });
      expect(deleted).toBe(1);
      expect(existsSync(join(runsDir, `${ids[0]}.json`))).toBe(false);
      expect(existsSync(join(runsDir, 'by-fingerprint', `${fps[0]}.json`))).toBe(false);
      expect(existsSync(join(runsDir, `${ids[1]}.json`))).toBe(true);
      expect(existsSync(join(runsDir, `${ids[2]}.json`))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('withHostSlot enforces concurrency cap and reclaims stale dead-PID slots', async () => {
    const slotDir = makeTempDir('verity-host-slots-');
    try {
      // Seed a dead-PID stale slot.
      mkdirSync(slotDir, { recursive: true });
      writeFileSync(
        join(slotDir, 'slot-0.lock'),
        JSON.stringify({ pid: 999999, token: 'dead-token', label: 'old', acquired_at: new Date(0).toISOString() }),
      );

      let active = 0;
      let maxActive = 0;
      const tasks = Array.from({ length: 5 }, (_, idx) =>
        withHostSlot(
          `job-${idx}`,
          async () => {
            active++;
            if (active > maxActive) maxActive = active;
            await new Promise((r) => setTimeout(r, 40));
            active--;
            return idx;
          },
          { limit: 2, slotDir, timeoutMs: 5_000 },
        ),
      );

      const results = await Promise.all(tasks);
      expect(results.map((r) => r.value)).toEqual([0, 1, 2, 3, 4]);
      expect(maxActive).toBeLessThanOrEqual(2);
      expect(results.some((r) => r.queue_wait_ms > 0)).toBe(true);
    } finally {
      rmSync(slotDir, { recursive: true, force: true });
    }
  });

  test('content-addressed check cache hits on identical input, misses on 1-byte change, expires by TTL, and skips security', async () => {
    const repo = makeTempDir('verity-cache-repo-');
    const cacheDir = makeTempDir('verity-cache-store-');
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo });
      mkdirSync(join(repo, 'src'), { recursive: true });
      writeFileSync(join(repo, 'src/index.ts'), 'export const a = 1;\n');

      const testCheck: CommandCheckConfig = {
        id: 'unit',
        kind: 'test',
        required: true,
        command: ['bun', 'test'],
        cwd: repo,
        inputs: ['src'],
        env: {},
        timeout_ms: 10_000,
        max_output_bytes: 65_536,
      };
      const secCheck: CommandCheckConfig = { ...testCheck, id: 'audit', kind: 'security' };
      expect(isCacheableCheck(testCheck)).toBe(true);
      expect(isCacheableCheck(secCheck)).toBe(false);
      expect(await computeCheckCacheKey(repo, secCheck)).toBeNull();

      const key1 = await computeCheckCacheKey(repo, testCheck);
      expect(key1).toMatch(/^[a-f0-9]{64}$/);
      await writeCheckCache(key1!, { stdout: 'ok\n', stderr: '' }, { cacheDir });
      const hit = await readCheckCache(key1!, { cacheDir });
      expect(hit?.stdout).toBe('ok\n');
      expect(hit?.exit_code).toBe(0);

      // Expired TTL returns null.
      expect(await readCheckCache(key1!, { cacheDir, ttlMs: 1_000, nowMs: Date.now() + 5_000 })).toBeNull();

      // 1-byte edit invalidates cache key.
      writeFileSync(join(repo, 'src/index.ts'), 'export const a = 2;\n');
      const key2 = await computeCheckCacheKey(repo, testCheck);
      expect(key2).not.toBe(key1);
      expect(await readCheckCache(key2!, { cacheDir })).toBeNull();
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  test('verity stats aggregates and renders per-agent ALLOW/BLOCK breakdown', async () => {
    const dir = makeTempDir('verity-stats-agent-');
    try {
      const recA = makeRecord(dir, '30000000-0000-4000-8000-000000000001', '1'.repeat(64), new Date().toISOString());
      recA.provenance = { agent_id: 'worker-alpha', role: 'worker' };
      const recB = makeRecord(dir, '30000000-0000-4000-8000-000000000002', '2'.repeat(64), new Date().toISOString());
      recB.provenance = { agent_id: 'worker-alpha', role: 'worker' };
      recB.gate.gate = 'BLOCK';
      await publishRunRecord(dir, recA);
      await publishRunRecord(dir, recB);

      const summary = VerityTelemetry.summarizeEcosystem(dir);
      expect(summary.verificationLedger.byAgent).toEqual([
        { agent_id: 'worker-alpha', role: 'worker', allow: 1, block: 1, total: 2 },
      ]);
      const md = formatVerityStatsText(summary);
      expect(md).toContain('### Runs by Agent:');
      expect(md).toContain('`worker-alpha` (worker): 2 total (1 ALLOW / 1 BLOCK)');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('check-cache hashes env values, prunes expired entries, semaphore reclaims corrupt slot, and CLI parses verify --engines', async () => {
    const repo = makeTempDir('verity-p0-repo-');
    const cacheDir = makeTempDir('verity-p0-cache-');
    const slotDir = makeTempDir('verity-p0-slots-');
    try {
      execFileSync('git', ['init'], { cwd: repo, stdio: 'pipe' });
      mkdirSync(join(repo, 'src'), { recursive: true });
      writeFileSync(join(repo, 'src/index.ts'), 'export const v = 1;\n');
      const baseCheck: CommandCheckConfig = {
        id: 'test',
        kind: 'test',
        required: true,
        command: ['bun', 'test'],
        cwd: repo,
        inputs: ['src'],
        env: { NODE_ENV: 'test' },
        timeout_ms: 10_000,
        max_output_bytes: 65_536,
      };
      const k1 = await computeCheckCacheKey(repo, baseCheck);
      const k2 = await computeCheckCacheKey(repo, { ...baseCheck, env: { NODE_ENV: 'production' } });
      expect(k1).toMatch(/^[a-f0-9]{64}$/);
      expect(k2).toMatch(/^[a-f0-9]{64}$/);
      expect(k2).not.toBe(k1);

      await writeCheckCache(k1!, { stdout: 'old', stderr: '' }, { cacheDir });
      const oldPath = join(cacheDir, `${k1}.json`);
      const expiredTime = new Date(Date.now() - 48 * 60 * 60_000);
      utimesSync(oldPath, expiredTime, expiredTime);
      const removed = await pruneExpiredCheckCache({ cacheDir, ttlMs: 60_000 });
      expect(removed).toBe(1);
      expect(existsSync(oldPath)).toBe(false);

      // Corrupt/empty slot older than staleMs is reclaimed.
      const corruptSlot = join(slotDir, 'slot-0.lock');
      writeFileSync(corruptSlot, '');
      const oldSlotTime = new Date(Date.now() - 60_000);
      utimesSync(corruptSlot, oldSlotTime, oldSlotTime);
      const got = await withHostSlot('reclaim-corrupt', async () => 'ok', {
        limit: 1,
        slotDir,
        staleMs: 1_000,
        timeoutMs: 2_000,
      });
      expect(got.value).toBe('ok');

      // CLI --engines is string for verify and boolean for update.
      const verifyArgs = parseArgs(['verify', '--tier', 'fast', '--engines', 'integrity', '--summary', '--json']);
      expect(verifyArgs.flags.engines).toBe('integrity');
      expect(verifyArgs.flags.tier).toBe('fast');
      expect(verifyArgs.positional).toEqual(['verify']);
      const updateArgs = parseArgs(['update', '--engines']);
      expect(updateArgs.flags.engines).toBe(true);

      // Cross-repo check-cache isolation: identical command/inputs in two repos produce distinct keys.
      const repoB = makeTempDir('verity-p0-repo-b-');
      try {
        execFileSync('git', ['init'], { cwd: repoB, stdio: 'pipe' });
        mkdirSync(join(repoB, 'src'), { recursive: true });
        writeFileSync(join(repoB, 'src/index.ts'), 'export const v = 1;\n');
        const kRepoB = await computeCheckCacheKey(repoB, { ...baseCheck, cwd: repoB });
        expect(kRepoB).toMatch(/^[a-f0-9]{64}$/);
        expect(kRepoB).not.toBe(k1);
      } finally {
        rmSync(repoB, { recursive: true, force: true });
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(cacheDir, { recursive: true, force: true });
      rmSync(slotDir, { recursive: true, force: true });
    }
  });
});
