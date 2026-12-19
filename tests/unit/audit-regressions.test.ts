import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { septumAdapter } from '../../src/core/adapters/septum';
import { strataAdapter } from '../../src/core/adapters/strata';
import type { AdapterRuntime, McpSession } from '../../src/core/adapters/types';
import { classifyChangedFiles, collectGitDiff } from '../../src/core/foundation/git-diff';
import { evaluateVerifyGateHook } from '../../src/core/hooks/verify-gate';
import { publishRunRecord, RUN_SCHEMA, type VerityRunRecord } from '../../src/core/verification/evidence-store';
import { runJUnitLayer } from '../../src/core/verification/junit';
import { planVerification, recordRunEvidence } from '../../src/core/verification/orchestrator';

const tempDirs: string[] = [];

function createGitProject(): string {
  const dir = mkdtempSync(join(tmpdir(), 'verity-audit-reg-'));
  tempDirs.push(dir);
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, '.gitignore'), '.verity/runs/\n.verity/locks/\n');
  writeFileSync(join(dir, 'src/a.ts'), 'export const a = 1;\n');
  writeFileSync(join(dir, 'src/b.ts'), 'export const b = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function makeAllowRunRecord(
  diff: Awaited<ReturnType<typeof collectGitDiff>>,
  overrides: Partial<VerityRunRecord> = {},
): VerityRunRecord {
  const now = new Date().toISOString();
  return {
    schema: RUN_SCHEMA,
    run_id: '11111111-1111-4111-8111-111111111111',
    verity_version: '0.1.0',
    evidence_path: '.verity/runs/11111111-1111-4111-8111-111111111111.json',
    created_at: now,
    updated_at: now,
    workspace_root: diff.workspace_root,
    base_ref: 'HEAD',
    base_sha: diff.base_sha,
    candidate: 'working-tree',
    candidate_sha: null,
    diff_fingerprint: diff.diff_fingerprint,
    content_fingerprint: diff.content_fingerprint,
    changed_files: diff.changed_files,
    matched_invariants: [],
    ui_plan: [],
    layers: [
      {
        engine: 'checks',
        status: 'PASS',
        duration_ms: 1,
        findings: [],
        limitations: [],
      },
    ],
    correlated_findings: [],
    spector_evidence: [],
    waivers: [],
    gate: {
      gate: 'ALLOW',
      verification: 'VERIFIED',
      summary: 'Verified',
      blocking_count: 0,
      warning_count: 0,
      waived_count: 0,
      unwaived_blocking: [],
      limitations: [],
    },
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Audit regression tests', () => {
  test('verify-gate blocks partial staging when content_fingerprint differs from working-tree run', async () => {
    const dir = createGitProject();
    writeFileSync(join(dir, 'src/a.ts'), 'export const a = 2;\n');
    writeFileSync(join(dir, 'src/b.ts'), 'export const b = 2;\n');

    const workingDiff = await collectGitDiff(dir, 'HEAD', 'working-tree');
    await publishRunRecord(dir, makeAllowRunRecord(workingDiff));

    // Stage only src/a.ts, leaving src/b.ts unstaged.
    execFileSync('git', ['add', 'src/a.ts'], { cwd: dir, stdio: 'ignore' });

    const decision = await evaluateVerifyGateHook({ rootDir: dir, stagedOnly: true });
    expect(decision.decision).toBe('block');
    expect(decision.code).toBe('STALE_VERIFICATION_RUN');
  });

  test('verify-gate blocks partial staging on legacy run without content_fingerprint when unstaged files exist outside staged paths', async () => {
    const dir = createGitProject();
    writeFileSync(join(dir, 'src/a.ts'), 'export const a = 2;\n');
    writeFileSync(join(dir, 'src/b.ts'), 'export const b = 2;\n');

    const workingDiff = await collectGitDiff(dir, 'HEAD', 'working-tree');
    await publishRunRecord(dir, makeAllowRunRecord(workingDiff, { content_fingerprint: undefined }));

    // Stage only src/a.ts, leaving src/b.ts unstaged.
    execFileSync('git', ['add', 'src/a.ts'], { cwd: dir, stdio: 'ignore' });

    const decision = await evaluateVerifyGateHook({ rootDir: dir, stagedOnly: true });
    expect(decision.decision).toBe('block');
    expect(decision.code).toBe('STALE_VERIFICATION_RUN');
  });

  test('runJUnitLayer reads report written from subdirectory runner.cwd and cleans up temp file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'verity-junit-cwd-'));
    tempDirs.push(dir);
    const subDir = join(dir, 'packages', 'app');
    mkdirSync(subDir, { recursive: true });

    const xml = JSON.stringify('<testsuite name="sub"><testcase name="ok"/></testsuite>');
    const result = await runJUnitLayer(dir, {
      command: [
        process.execPath,
        '-e',
        'require("node:fs").writeFileSync(process.argv[1], ' + xml + ')',
        '{junit_report}',
      ],
      timeout_ms: 5000,
      cwd: subDir,
      env: {},
      config_sha256: '0'.repeat(64),
    });

    expect(result.status).toBe('PASS');
    expect(result.metadata?.executed_cases).toBe(1);
    expect(result.metadata?.passed_cases).toBe(1);
    const leftover = readdirSync(join(dir, '.verity', 'runs')).filter((f) => f.endsWith('.junit.xml'));
    expect(leftover).toEqual([]);
  });

  test('recordRunEvidence waiver does not append spector layer when spector is disabled and absent', async () => {
    const dir = createGitProject();
    mkdirSync(join(dir, '.verity'), { recursive: true });
    writeFileSync(
      join(dir, '.verity', 'config.json'),
      JSON.stringify({
        engines: {
          spector: { enabled: false },
        },
      }),
    );

    writeFileSync(join(dir, 'src/a.ts'), 'export const a = 3;\n');
    const diff = await collectGitDiff(dir, 'HEAD', 'working-tree');
    const run = makeAllowRunRecord(diff, {
      layers: [
        {
          engine: 'checks',
          status: 'FAIL',
          duration_ms: 1,
          findings: [
            {
              id: 'checks:lint',
              engine: 'checks',
              severity: 'blocking',
              code: 'CHECK_FAILED',
              title: 'Lint failed',
              detail: 'Lint error',
            },
          ],
          limitations: [],
        },
      ],
      gate: {
        gate: 'BLOCK',
        verification: 'VERIFIED',
        summary: 'Blocked',
        blocking_count: 1,
        warning_count: 0,
        waived_count: 0,
        unwaived_blocking: [
          {
            id: 'checks:lint',
            engine: 'checks',
            severity: 'blocking',
            code: 'CHECK_FAILED',
            title: 'Lint failed',
            detail: 'Lint error',
          },
        ],
        limitations: [],
      },
    });
    await publishRunRecord(dir, run);

    const updated = await recordRunEvidence({
      rootDir: dir,
      runId: run.run_id,
      waiver: {
        finding_id: 'checks:lint',
        reason: 'Waived for regression test',
        reviewer: 'tester',
      },
    });

    expect(updated.layers.some((l) => l.engine === 'spector')).toBe(false);
    expect(updated.waivers).toHaveLength(1);
    expect(updated.gate.gate).toBe('ALLOW');
  });

  test('classifyChangedFiles does not classify .verity/ paths as config_files', () => {
    const buckets = classifyChangedFiles([
      { path: '.verity/config.json', status: 'M', added_lines: 1, removed_lines: 0 },
      { path: 'package.json', status: 'M', added_lines: 1, removed_lines: 0 },
    ]);
    expect(buckets.config_files).toEqual(['package.json']);
  });

  test('planVerification distinguishes fast and full-only checks in next_actions', async () => {
    const dir = createGitProject();
    mkdirSync(join(dir, '.verity'), { recursive: true });
    writeFileSync(
      join(dir, '.verity/config.json'),
      JSON.stringify({
        checks: [
          { id: 'typecheck', kind: 'typecheck', required: true, command: ['bun', 'run', 'typecheck'] },
          { id: 'build', kind: 'build', required: false, command: ['bun', 'run', 'build'] },
        ],
      }),
    );

    const plan = await planVerification({ rootDir: dir, files: ['src/a.ts'] });
    expect(plan.agent_guidance.recommended_checks).toEqual(['typecheck', 'build']);
    expect(plan.agent_guidance.next_actions.some((a) => a.includes('(tier: fast)') && a.includes('(tier: full only)'))).toBe(true);
  });

  test('septumAdapter filters self-consumers and strataAdapter deduplicates identical impact consumers', async () => {
    const dir = createGitProject();
    mkdirSync(join(dir, '.septum'), { recursive: true });
    mkdirSync(join(dir, '.strata'), { recursive: true });
    writeFileSync(join(dir, '.septum/septum.db'), '');
    writeFileSync(join(dir, '.strata/graph.db'), '');
    writeFileSync(join(dir, 'src/a.ts'), 'export const a = 2;\n');
    const diff = await collectGitDiff(dir, 'HEAD', 'working-tree');

    const septumSession: McpSession = {
      async callTool(name, args) {
        if (name === 'septum_boundary') {
          return { text: JSON.stringify({ status: 'approved', new_violations: [] }) };
        }
        if (name === 'septum_symbol' && (args as { action?: string }).action === 'locate') {
          return { text: JSON.stringify({ candidates: [{ name: 'a', kind: 'function' }] }) };
        }
        if (name === 'septum_symbol' && (args as { action?: string }).action === 'impact') {
          return {
            text: JSON.stringify({
              call_sites: [
                { file: 'src/a.ts', kind: 'call', caller: 'selfFn' },
                { file: 'src/b.ts', kind: 'call', caller: 'callerFn' },
              ],
              import_dependents: ['src/a.ts', 'src/b.ts'],
            }),
          };
        }
        return { text: '{}' };
      },
    };

    const strataSession: McpSession = {
      async callTool(name, args) {
        const view = (args as { view?: string }).view;
        const query = (args as { query?: string }).query;
        if (name === 'map_workspace' && view === 'overview') return { text: JSON.stringify({ data: { revision: '1' } }) };
        if (name === 'map_workspace' && view === 'health') return { text: JSON.stringify({ data: {} }) };
        if (name === 'map_workspace' && view === 'flows') return { text: JSON.stringify({ data: { items: [] } }) };
        if (name === 'map_workspace' && view === 'routes') return { text: JSON.stringify({ data: { items: [] } }) };
        if (name === 'query_graph' && query === 'impact') {
          return {
            text: JSON.stringify({
              data: {
                nodes: [
                  { relPath: 'src/b.ts', edgeKind: 'impact' },
                  { relPath: 'src/b.ts', edgeKind: 'impact' },
                ],
              },
            }),
          };
        }
        return { text: JSON.stringify({ data: {} }) };
      },
    };

    const makeRuntime = (session: McpSession): AdapterRuntime => ({
      resolveBinary: () => '/usr/local/bin/mock',
      runCommand: async () => ({ exit_code: 0, stdout: '', stderr: '' }),
      withMcpSession: async (_cmd, _args, _opts, fn) => fn(session),
    });

    const septumLayer = await septumAdapter.execute({
      diff,
      mode: 'plan',
      runtime: makeRuntime(septumSession),
      config: { engines: { septum: { command: 'septum' } } },
    });
    const septumConsumers = (septumLayer.metadata?.consumers ?? []) as Array<{ source_file: string; consumer_file: string }>;
    expect(septumConsumers.some((c) => c.consumer_file === c.source_file)).toBe(false);
    expect(septumConsumers.some((c) => c.consumer_file === 'src/b.ts')).toBe(true);

    const strataLayer = await strataAdapter.execute({
      diff,
      mode: 'plan',
      runtime: makeRuntime(strataSession),
      config: { engines: { strata: { command: 'strata' } } },
    });
    const strataConsumers = (strataLayer.metadata?.consumers ?? []) as Array<{ source_file: string; consumer_file: string }>;
    expect(strataConsumers).toHaveLength(1);
    expect(strataConsumers[0]?.consumer_file).toBe('src/b.ts');
  });
});
