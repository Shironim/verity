import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AdapterRuntime } from '../../src/core/adapters';
import { renderDossierMarkdown } from '../../src/core/dossier';
import { formatEngineReadinessMarkdown } from '../../src/core/readiness/engine-readiness';
import { loadInvariantsDocument, loadRepoInvariants, matchInvariantsForPaths } from '../../src/core/foundation/invariants';
import { loadLatestRun, publishRunRecord, RUN_SCHEMA, type VerityRunRecord } from '../../src/core/verification/evidence-store';
import { readOptionalVerificationConfig } from '../../src/core/verification/config';
import { runCommandChecks } from '../../src/core/verification/checks';
import { runJUnitLayer } from '../../src/core/verification/junit';
import { evaluateStackedGate } from '../../src/core/verification/policy';
import { recordRunEvidence, runDiffVerification } from '../../src/core/verification/orchestrator';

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

  test('loadLatestRun skips corrupt or legacy v1 files when valid v2 runs exist and returns INVALID when all are corrupt', async () => {
    const dir = createRepo();
    const runsDir = join(dir, '.verity/runs');
    mkdirSync(runsDir, { recursive: true });

    const badId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const badPath = join(runsDir, `${badId}.json`);
    writeFileSync(badPath, '{not-valid-json');
    expect(await loadLatestRun(dir)).toBe('INVALID');

    const validId = '11111111-1111-4111-8111-111111111111';
    const validRecord: VerityRunRecord = {
      schema: RUN_SCHEMA,
      run_id: validId,
      verity_version: '0.3.0',
      created_at: '2026-12-05T01:00:00.000Z',
      updated_at: '2026-12-05T01:00:00.000Z',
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
      evidence_path: `.verity/runs/${validId}.json`,
    };
    writeFileSync(join(runsDir, `${validId}.json`), JSON.stringify(validRecord));
    const loaded = await loadLatestRun(dir);
    expect(loaded).not.toBe('INVALID');
    expect((loaded as VerityRunRecord).run_id).toBe(validId);
  });

  test('readOptionalVerificationConfig parses valid config and rejects symlinks', async () => {
    const dir = createRepo();
    expect(await readOptionalVerificationConfig(dir)).toBeUndefined();

    mkdirSync(join(dir, '.verity'), { recursive: true });
    writeFileSync(
      join(dir, '.verity/config.json'),
      JSON.stringify({
        checks: [
          { id: 'echo-one', kind: 'custom', required: true, command: ['bun', '--version'] },
          { id: 'echo-two', kind: 'syntax', required: false, command: ['bun', '--version'] },
        ],
      }),
    );
    const cfg = await readOptionalVerificationConfig(dir);
    expect(cfg?.checks.length).toBe(2);
    expect(cfg?.checks[0]?.id).toBe('echo-one');

    const checkResults = await runCommandChecks(dir, cfg!.checks);
    expect(checkResults.map((c) => c.id)).toEqual(['echo-one', 'echo-two']);
    expect(checkResults.every((c) => c.status === 'PASS')).toBe(true);

    const symlinkRepo = createRepo();
    mkdirSync(join(symlinkRepo, '.verity'), { recursive: true });
    writeFileSync(join(symlinkRepo, 'real.json'), '{}');
    symlinkSync(join(symlinkRepo, 'real.json'), join(symlinkRepo, '.verity/config.json'));
    await expect(readOptionalVerificationConfig(symlinkRepo)).rejects.toThrow(/symbolic link/);
  });

  test('runJUnitLayer parses PASS/FAIL XML, redacts secrets, handles timeout, and cleans up temp junit.xml', async () => {
    const dir = createRepo();
    const passScript = `
      const fs = require('node:fs');
      const out = process.argv[1];
      fs.writeFileSync(out, '<testsuite name="unit" tests="1"><testcase name="ok" classname="Suite"/></testsuite>');
    `;
    const passRes = await runJUnitLayer(dir, {
      command: [process.execPath, '-e', passScript, '{junit_report}'],
      timeout_ms: 5_000,
      cwd: dir,
      env: {},
      config_sha256: '0'.repeat(64),
    });
    expect(passRes.status).toBe('PASS');
    expect(passRes.metadata?.total_cases).toBe(1);
    const remainingJunitFiles = readdirSync(join(dir, '.verity/runs')).filter((f) => f.endsWith('.junit.xml'));
    expect(remainingJunitFiles).toEqual([]);

    const failScript = `
      const fs = require('node:fs');
      const out = process.argv[1];
      fs.writeFileSync(out, '<testsuite name="unit" errors="1"><testcase name="bad" classname="Suite"><failure message="token=super_secret_val"/></testcase></testsuite>');
      process.exit(1);
    `;
    const failRes = await runJUnitLayer(dir, {
      command: [process.execPath, '-e', failScript, '{junit_report}'],
      timeout_ms: 5_000,
      cwd: dir,
      env: { API_TOKEN: 'super_secret_val' },
      config_sha256: '0'.repeat(64),
    });
    expect(failRes.status).toBe('FAIL');
    expect(failRes.findings.some((f) => f.code === 'JUNIT_SUITE_ERROR')).toBe(true);
    const caseFail = failRes.findings.find((f) => f.code === 'JUNIT_TEST_FAILED');
    expect(caseFail?.detail).toContain('[REDACTED]');
    expect(caseFail?.detail).not.toContain('super_secret_val');

    const timeoutRes = await runJUnitLayer(dir, {
      command: [process.execPath, '-e', 'setTimeout(() => {}, 2000)', '{junit_report}'],
      timeout_ms: 50,
      cwd: dir,
      env: {},
      config_sha256: '0'.repeat(64),
    });
    expect(timeoutRes.status).toBe('UNKNOWN');
    expect(timeoutRes.findings[0]?.code).toBe('RUNNER_TIMED_OUT');
  });

  test('zero-engine run on non-empty diff resolves to UNVERIFIED (BLOCK) with copy-paste install commands, then auto-detects once installed', async () => {
    const dir = createRepo();
    writeFileSync(join(dir, 'src/Button.vue'), '<template><button>Buy</button></template>\n');

    const missingRuntime: AdapterRuntime = {
      resolveBinary: () => undefined,
      runCommand: async () => ({ exit_code: 0, stdout: '', stderr: '' }),
      withMcpSession: async () => { throw new Error('unused'); },
    };

    const unverifiedRun = await runDiffVerification({ rootDir: dir, base: 'HEAD', runtime: missingRuntime });
    expect(unverifiedRun.gate.verification).toBe('UNVERIFIED');
    expect(unverifiedRun.gate.gate).toBe('BLOCK');
    expect(unverifiedRun.gate.limitations).toContain('no_verification_engines_ran');
    expect(unverifiedRun.gate.warnings.some((w) => w.code === 'NO_VERIFICATION_ENGINES_RAN')).toBe(true);
    const strataWarn = unverifiedRun.gate.warnings.find((w) => w.engine === 'strata' && w.code === 'ENGINE_NOT_INSTALLED');
    expect(strataWarn?.remediation).toContain('strata-mcp');

    const md = renderDossierMarkdown(unverifiedRun);
    expect(md).toContain('## Missing or Uninitialized Verification Engines');
    expect(md).toContain('bun add -g @dimassetoid/strata-mcp');
    const winMd = formatEngineReadinessMarkdown(unverifiedRun.engine_readiness ?? [], 'win32').join('\n');
    expect(winMd).toContain('Standalone (Windows PowerShell)');
    expect(winMd).toContain('install.ps1');

    // Once strata binary is installed, the very next run automatically detects and executes it
    const installedRuntime: AdapterRuntime = {
      resolveBinary: (cands) => (cands.includes('strata') ? '/usr/local/bin/strata' : undefined),
      runCommand: async () => ({ exit_code: 0, stdout: '', stderr: '' }),
      withMcpSession: async (_cmd, _args, _opts, fn) =>
        fn({
          callTool: async (name, args) => {
            if (name === 'map_workspace' && args.view === 'overview') {
              return { text: JSON.stringify({ workspaceRevision: 'rev:1:ok', data: {} }) };
            }
            return { text: JSON.stringify({ data: {} }) };
          },
        }),
    };
    const verifiedRun = await runDiffVerification({ rootDir: dir, base: 'HEAD', runtime: installedRuntime });
    expect(verifiedRun.gate.verification).toBe('PASS');
    expect(verifiedRun.gate.gate).toBe('ALLOW');
    expect(verifiedRun.engine_readiness?.find((e) => e.engine === 'strata')?.status).toBe('ready');
  });

  test('publishRunRecord maintains O(1) latest.json pointer and prunes old runs to ring-buffer limit', async () => {
    const dir = createRepo();
    const makeRec = (id: string, createdAt: string): VerityRunRecord => ({
      schema: RUN_SCHEMA,
      run_id: id,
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
      evidence_path: `.verity/runs/${id}.json`,
    });

    const ids = [
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000002',
      '00000000-0000-4000-8000-000000000003',
      '00000000-0000-4000-8000-000000000004',
      '00000000-0000-4000-8000-000000000005',
    ];
    for (let i = 0; i < ids.length; i++) {
      await publishRunRecord(dir, makeRec(ids[i]!, `2026-12-05T00:00:0${i}.000Z`), { maxRetainedRuns: 3 });
    }

    const files = readdirSync(join(dir, '.verity/runs'));
    const runFiles = files.filter((f) => f !== 'latest.json' && f.endsWith('.json'));
    expect(files).toContain('latest.json');
    expect(runFiles.length).toBe(3);
    expect(runFiles).toContain(`${ids[4]}.json`);

    const latest = await loadLatestRun(dir);
    expect(latest).not.toBe('NOT_FOUND');
    expect(latest).not.toBe('INVALID');
    expect((latest as VerityRunRecord).run_id).toBe(ids[4]);
  });

  test('non-code/docs/config/asset diff skips irrelevant engines and passes as ALLOW (no_applicable_engines_for_diff)', async () => {
    const dir = createRepo();
    mkdirSync(join(dir, '.septum'), { recursive: true });
    writeFileSync(join(dir, '.septum/septum.db'), '');
    mkdirSync(join(dir, '.agents'), { recursive: true });
    writeFileSync(join(dir, '.gitignore'), 'node_modules/\n');
    writeFileSync(join(dir, '.env.example'), 'PORT=3000\n');
    writeFileSync(join(dir, '.agents/hooks.json'), '{}\n');
    writeFileSync(join(dir, 'manual.pdf'), '%PDF-1.4\n');

    let septumCalled = false;
    const runtime: AdapterRuntime = {
      resolveBinary: (cands) => (cands.includes('septum') ? '/usr/local/bin/septum' : undefined),
      runCommand: async () => ({ exit_code: 0, stdout: '', stderr: '' }),
      withMcpSession: async () => {
        septumCalled = true;
        throw new Error('should not execute septum when irrelevant');
      },
    };

    const run = await runDiffVerification({ rootDir: dir, base: 'HEAD', runtime });
    expect(septumCalled).toBe(false);
    expect(run.layers.find((l) => l.engine === 'septum')?.status).toBe('SKIPPED');
    expect(run.gate.verification).toBe('PASS');
    expect(run.gate.gate).toBe('ALLOW');
    expect(run.gate.limitations).toContain('no_applicable_engines_for_diff');
  });

  test('waiving engine:unknown:<engine> for matching diff_fingerprint resolves UNKNOWN block to ALLOW', () => {
    const fp = 'd'.repeat(64);
    const gate = evaluateStackedGate({
      diff_fingerprint: fp,
      layers: [
        {
          engine: 'septum',
          status: 'UNKNOWN',
          duration_ms: 5,
          findings: [
            {
              id: 'septum:unknown:resolution',
              engine: 'septum',
              severity: 'warning',
              code: 'ENGINE_EXECUTION_FAILED',
              title: 'Incomplete resolution',
              detail: 'node:test',
            },
          ],
          limitations: [],
        },
      ],
      correlated_findings: [],
      matched_invariants: [],
      waivers: [
        {
          id: 'w1',
          finding_id: 'engine:unknown:septum',
          diff_fingerprint: fp,
          reason: 'Confirmed dynamic runtime import',
          reviewer: 'dimas',
          created_at: new Date().toISOString(),
        },
      ],
      ui_plan: [],
    });
    expect(gate.unknown_engines).toEqual([]);
    expect(gate.verification).toBe('PASS');
    expect(gate.gate).toBe('ALLOW');
  });

  test('blanket auto_waiver on engine:unknown:<engine> does NOT satisfy ranActiveEngine (stays UNVERIFIED / BLOCK)', () => {
    const fp = 'e'.repeat(64);
    const gate = evaluateStackedGate({
      diff_fingerprint: fp,
      changed_files_count: 2,
      layers: [
        {
          engine: 'septum',
          status: 'UNKNOWN',
          duration_ms: 5,
          findings: [
            {
              id: 'septum:unknown:resolution',
              engine: 'septum',
              severity: 'warning',
              code: 'ENGINE_EXECUTION_FAILED',
              title: 'Incomplete resolution',
              detail: 'infra error',
            },
          ],
          limitations: [],
        },
      ],
      correlated_findings: [],
      matched_invariants: [],
      waivers: [],
      auto_waivers: [
        {
          id: 'auto-septum-unknown',
          finding_id: 'engine:unknown:septum',
          reason: 'temporary blanket rule',
          expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        },
      ],
      ui_plan: [],
    });
    expect(gate.verification).toBe('UNVERIFIED');
    expect(gate.gate).toBe('BLOCK');
  });

  test('validates engines.spector.base_url in .verity/config.json and normalizes trailing slash', async () => {
    const dir = createRepo();
    mkdirSync(join(dir, '.verity'), { recursive: true });
    writeFileSync(
      join(dir, '.verity/config.json'),
      JSON.stringify({
        checks: [],
        engines: {
          spector: { enabled: true, required_for_ui: false, base_url: 'http://localhost:3000/' },
        },
      }),
    );
    const cfg = await readOptionalVerificationConfig(dir);
    expect(cfg?.engines?.spector?.base_url).toBe('http://localhost:3000');

    writeFileSync(
      join(dir, '.verity/config.json'),
      JSON.stringify({
        checks: [],
        engines: { spector: { base_url: 'ftp://localhost:3000' } },
      }),
    );
    await expect(readOptionalVerificationConfig(dir)).rejects.toThrow(/http: or https:/);

    writeFileSync(
      join(dir, '.verity/config.json'),
      JSON.stringify({
        checks: [],
        engines: { openapi: { service_origins: ['https://API.internal.test/v1', 'https://api.internal.test/v2'] } },
      }),
    );
    const openapiCfg = await readOptionalVerificationConfig(dir);
    expect(openapiCfg?.engines?.openapi?.service_origins).toEqual(['https://api.internal.test']);

    writeFileSync(
      join(dir, '.verity/config.json'),
      JSON.stringify({
        checks: [],
        engines: { openapi: { service_origins: ['ftp://api.internal.test'] } },
      }),
    );
    await expect(readOptionalVerificationConfig(dir)).rejects.toThrow(/http: or https:/);
  });

  test('loads auto_waivers from .verity/invariants.yml and auto-waives matching UNKNOWN septum layers with audit trail', async () => {
    const dir = createRepo();
    mkdirSync(join(dir, '.verity'), { recursive: true });
    writeFileSync(
      join(dir, '.verity/invariants.yml'),
      [
        'invariants: []',
        'auto_waivers:',
        '  - id: WAIVE-NUXT-KNOWN-SAFE',
        '    finding_id: "septum:unknown:resolution"',
        '    engine: "septum"',
        '    detail_pattern: "tsconfig_paths"',
        '    paths: ["web/**"]',
        '    reason: "Nuxt generated aliases are verified by nuxt typecheck."',
      ].join('\n'),
    );

    const doc = await loadInvariantsDocument(dir);
    expect(doc.auto_waivers.length).toBe(1);
    expect(doc.auto_waivers[0]?.id).toBe('WAIVE-NUXT-KNOWN-SAFE');

    const fp = 'e'.repeat(64);
    const gate = evaluateStackedGate({
      diff_fingerprint: fp,
      layers: [
        {
          engine: 'septum',
          status: 'UNKNOWN',
          duration_ms: 5,
          findings: [
            {
              id: 'septum:unknown:resolution',
              engine: 'septum',
              severity: 'warning',
              code: 'ENGINE_EXECUTION_FAILED',
              title: 'Septum boundary resolution is incomplete.',
              detail: 'web/app/components/Alert.vue:vue:tsconfig_paths',
            },
          ],
          limitations: [],
        },
      ],
      correlated_findings: [],
      matched_invariants: [],
      waivers: [],
      auto_waivers: doc.auto_waivers,
      ui_plan: [],
      changed_file_paths: ['web/app/components/Alert.vue'],
      changed_files_count: 1,
    });

    expect(gate.unknown_engines).toEqual([]);
    expect(gate.verification).toBe('PASS');
    expect(gate.gate).toBe('ALLOW');
    expect(gate.waived_findings.length).toBe(1);
    expect(gate.waived_findings[0]?.waiver.id).toBe('auto-waiver:WAIVE-NUXT-KNOWN-SAFE');
    expect(gate.waived_findings[0]?.waiver.reviewer).toBe('invariants.yml:auto_waivers');

    // Invalid auto_waivers shape must throw
    writeFileSync(join(dir, '.verity/invariants.yml'), 'auto_waivers:\n  - id: BAD\n');
    await expect(loadInvariantsDocument(dir)).rejects.toThrow(/finding_id/);
  });
});

test('CLI blocks verification when the JUnit runner skips every case', () => {
  const dir = createRepo();
  writeFileSync(join(dir, 'src/billing.ts'), 'export const price = 200;\n');
  mkdirSync(join(dir, '.verity'));
  writeFileSync(join(dir, '.verity/config.json'), JSON.stringify({
    runner: {
      command: [process.execPath, '-e',
        'require("node:fs").writeFileSync(process.argv[1], \'<testsuite><testcase name="skip"><skipped/></testcase></testsuite>\')',
        '{junit_report}'],
    },
  }));
  const cli = join(import.meta.dir, '../../src/cli/index.ts');
  const result = Bun.spawnSync([process.execPath, cli, 'verify', '--engines=junit', '--json'], { cwd: dir });
  if (!result.stdout.length) throw new Error(result.stderr.toString());
  const record = JSON.parse(result.stdout.toString());
  expect(result.exitCode).toBe(2);
  expect(record.gate).toMatchObject({ gate: 'BLOCK', verification: 'UNKNOWN' });
  expect(record.gate.unknown_engines).toContain('junit');
});

test('publishRunRecord never regresses latest.json to an older created_at under sequential or concurrent writes', async () => {
  const dir = createRepo();
  const makeRec = (id: string, createdAt: string): VerityRunRecord => ({
    schema: RUN_SCHEMA,
    run_id: id,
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
    evidence_path: `.verity/runs/${id}.json`,
  });

  const olderId = '10000000-0000-4000-8000-000000000001';
  const newerId = '10000000-0000-4000-8000-000000000002';
  await Promise.all([
    publishRunRecord(dir, makeRec(newerId, '2026-12-06T00:00:02.000Z')),
    publishRunRecord(dir, makeRec(olderId, '2026-12-06T00:00:01.000Z')),
  ]);

  const latestAfterConcurrent = await loadLatestRun(dir);
  expect(latestAfterConcurrent).not.toBe('NOT_FOUND');
  expect(latestAfterConcurrent).not.toBe('INVALID');
  expect((latestAfterConcurrent as VerityRunRecord).run_id).toBe(newerId);

  // Even when an older run publishes later sequentially, latest.json must stay at newerId.
  const oldestId = '10000000-0000-4000-8000-000000000000';
  await publishRunRecord(dir, makeRec(oldestId, '2026-12-06T00:00:00.000Z'), { maxRetainedRuns: 2 });
  const latestAfterStale = await loadLatestRun(dir);
  expect((latestAfterStale as VerityRunRecord).run_id).toBe(newerId);
});

test('runDiffVerification fails fast on unsupported tier before invoking git or adapters', async () => {
  let adapterCalled = false;
  const runtime: AdapterRuntime = {
    resolveBinary: () => {
      adapterCalled = true;
      return undefined;
    },
    runCommand: async () => {
      adapterCalled = true;
      return { exit_code: 0, stdout: '', stderr: '' };
    },
    withMcpSession: async (_cmd, _args, _opts, fn) => {
      adapterCalled = true;
      return fn({ callTool: async () => ({ text: '{}' }) });
    },
  };

  await expect(
    runDiffVerification({
      rootDir: '/nonexistent-verity-path-should-not-be-read',
      tier: 'invalid' as 'fast',
      runtime,
    }),
  ).rejects.toThrow(/Unsupported verification tier/);
  expect(adapterCalled).toBe(false);
});
