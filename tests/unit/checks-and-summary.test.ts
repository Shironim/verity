import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveDiffScopedTestCheck, runChecksLayer, shouldRunCheckForChangedFiles } from '../../src/core/verification/checks';
import type { VerityRunRecord } from '../../src/core/verification/evidence-store';
import { formatSummaryRunResult } from '../../src/core/verification/formatters';
import type { CommandCheckConfig, VerificationConfig } from '../../src/core/foundation/types';

function makeCheck(overrides: Partial<CommandCheckConfig> & { id: string }): CommandCheckConfig {
  return {
    id: overrides.id,
    kind: overrides.kind ?? 'test',
    command: overrides.command ?? ['bun', '-e', 'process.exit(0)'],
    cwd: overrides.cwd ?? process.cwd(),
    required: overrides.required ?? true,
    timeout_ms: overrides.timeout_ms ?? 5_000,
    inputs: overrides.inputs ?? ['.'],
    env: overrides.env ?? {},
  };
}

function makeConfig(checks: CommandCheckConfig[]): VerificationConfig {
  return {
    config_path: 'verity.yaml',
    checks,
  };
}

describe('checks input scoping', () => {
  test('monorepo: changing only backend/main.go runs backend check and skips frontend check', async () => {
    const backendCheck = makeCheck({
      id: 'backend-test',
      inputs: ['backend'],
      command: ['bun', '-e', 'process.exit(0)'],
    });
    // If frontend-test were executed, it would fail the layer with exit code 1.
    const frontendCheck = makeCheck({
      id: 'frontend-test',
      inputs: ['frontend'],
      command: ['bun', '-e', 'process.exit(1)'],
    });

    const layer = await runChecksLayer(
      process.cwd(),
      makeConfig([backendCheck, frontendCheck]),
      undefined,
      ['backend/main.go'],
    );

    expect(layer.status).toBe('PASS');
    expect(layer.findings).toEqual([]);
    expect(layer.limitations).toContain('some_checks_skipped_unchanged_inputs');
    expect(layer.metadata?.skipped_checks).toEqual(['frontend-test']);
    expect(layer.metadata?.skipped_checks_count).toBe(1);
    expect(layer.metadata?.checks).toEqual([
      { id: 'backend-test', status: 'PASS', required: true },
      { id: 'frontend-test', status: 'SKIPPED', required: true },
    ]);
  });

  test('check with inputs: ["."] always runs regardless of changed_files', async () => {
    const rootCheck = makeCheck({
      id: 'root-lint',
      inputs: ['.'],
      command: ['bun', '-e', 'process.exit(0)'],
    });

    expect(shouldRunCheckForChangedFiles(rootCheck, ['backend/main.go'])).toBe(true);
    expect(shouldRunCheckForChangedFiles(makeCheck({ id: 'dot-slash', inputs: ['./'] }), ['backend/main.go'])).toBe(true);

    const layer = await runChecksLayer(
      process.cwd(),
      makeConfig([rootCheck]),
      undefined,
      ['backend/main.go'],
    );

    expect(layer.status).toBe('PASS');
    expect(layer.metadata?.skipped_checks).toBeUndefined();
    expect(layer.metadata?.checks).toEqual([
      { id: 'root-lint', status: 'PASS', required: true },
    ]);
  });

  test('returns SKIPPED when all configured checks are skipped due to unchanged inputs', async () => {
    const frontendCheck = makeCheck({
      id: 'frontend-test',
      inputs: ['frontend'],
      command: ['bun', '-e', 'process.exit(1)'],
    });
    const mobileCheck = makeCheck({
      id: 'mobile-test',
      inputs: ['mobile'],
      command: ['bun', '-e', 'process.exit(1)'],
    });

    const layer = await runChecksLayer(
      process.cwd(),
      makeConfig([frontendCheck, mobileCheck]),
      undefined,
      ['docs/README.md'],
    );

    expect(layer.status).toBe('SKIPPED');
    expect(layer.findings).toEqual([]);
    expect(layer.limitations).toContain('all_checks_skipped_unchanged_inputs');
    expect(layer.metadata?.skipped_checks).toEqual(['frontend-test', 'mobile-test']);
    expect(layer.metadata?.skipped_checks_count).toBe(2);
  });

  test('does not match partial directory prefix (e.g. backend-v2 does not match backend)', () => {
    const backendCheck = makeCheck({ id: 'backend-test', inputs: ['backend'] });
    expect(shouldRunCheckForChangedFiles(backendCheck, ['backend-v2/main.go'])).toBe(false);
    expect(shouldRunCheckForChangedFiles(backendCheck, ['backend/main.go'])).toBe(true);
    expect(shouldRunCheckForChangedFiles(backendCheck, ['backend'])).toBe(true);
  });
});

describe('formatSummaryRunResult', () => {
  test('includes deduplicated sorted failing_files from blocking findings and related_files fallback', () => {
    const record = {
      schema: 'verity.run.v1',
      run_id: 'run-123',
      verity_version: '0.4.3',
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
      workspace_root: '/tmp/repo',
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
      evidence_path: '.verity/runs/run-123.json',
      gate: {
        gate: 'FAIL',
        verification: 'FAIL',
        enforcement: 'BLOCK',
        diff_fingerprint: 'b'.repeat(64),
        unwaived_blocking: [
          {
            id: 'f1',
            engine: 'strata',
            severity: 'blocking',
            code: 'ERR_1',
            title: 'Error 1',
            file: 'src/z.ts',
          },
          {
            id: 'f2',
            engine: 'strata',
            severity: 'blocking',
            code: 'ERR_2',
            title: 'Error 2',
            file: 'src/a.ts',
            related_files: ['src/ignored-when-primary-present.ts'],
          },
          {
            id: 'f3',
            engine: 'septum',
            severity: 'blocking',
            code: 'ERR_3',
            title: 'Duplicate primary',
            file: 'src/a.ts',
          },
          {
            id: 'f4',
            engine: 'openapi',
            severity: 'blocking',
            code: 'ERR_4',
            title: 'No primary file, uses related_files',
            related_files: ['src/m.ts', 'src/a.ts', '   '],
          },
          {
            id: 'f5',
            engine: 'checks',
            severity: 'blocking',
            code: 'ERR_5',
            title: 'No files at all',
          },
        ],
        warnings: [],
        waived_findings: [],
        failed_engines: ['strata', 'septum', 'openapi', 'checks'],
        unknown_engines: [],
        skipped_engines: [],
        limitations: [],
      },
    } as unknown as VerityRunRecord;

    const summary = formatSummaryRunResult(record);
    expect(summary.failing_files).toEqual(['src/a.ts', 'src/m.ts', 'src/z.ts']);
  });

  test('fast tier skips build/full checks while running fast checks', async () => {
    const fastCheck = makeCheck({
      id: 'typecheck',
      kind: 'typecheck',
      required: true,
      command: ['bun', '-e', 'process.exit(0)'],
    });
    const buildCheck = makeCheck({
      id: 'build',
      kind: 'build',
      required: false,
      command: ['bun', '-e', 'process.exit(1)'],
    });

    const fastLayer = await runChecksLayer(
      process.cwd(),
      makeConfig([fastCheck, buildCheck]),
      undefined,
      ['src/index.ts'],
      'fast',
    );

    expect(fastLayer.status).toBe('PASS');
    expect(fastLayer.limitations).toContain('some_checks_skipped_by_fast_tier');
    expect(fastLayer.metadata?.checks).toEqual([
      { id: 'typecheck', status: 'PASS', required: true },
      { id: 'build', status: 'SKIPPED', required: false },
    ]);
  });
});

describe('resolveDiffScopedTestCheck', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  test('scopes bun run test in fast tier to matching co-located and mirrored test files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'verity-diff-scope-'));
    tempDirs.push(dir);
    mkdirSync(join(dir, 'src/core'), { recursive: true });
    mkdirSync(join(dir, 'tests/unit'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'bun test' } }));
    writeFileSync(join(dir, 'src/core/alpha.ts'), 'export const a = 1;\n');
    writeFileSync(join(dir, 'tests/unit/alpha.test.ts'), 'export {};\n');

    const check = makeCheck({
      id: 'test',
      kind: 'test',
      cwd: dir,
      command: ['bun', 'run', 'test'],
    });

    const fastScoped = resolveDiffScopedTestCheck(dir, check, ['src/core/alpha.ts'], 'fast');
    expect(fastScoped.scopedFiles).toEqual(['tests/unit/alpha.test.ts']);
    expect(fastScoped.check.command).toEqual(['bun', 'test', 'tests/unit/alpha.test.ts']);

    const fullRun = resolveDiffScopedTestCheck(dir, check, ['src/core/alpha.ts'], 'full');
    expect(fullRun.scopedFiles).toBeUndefined();
    expect(fullRun.check.command).toEqual(['bun', 'run', 'test']);
  });

  test('falls back to full test suite when package.json changes or no test file matches', () => {
    const dir = mkdtempSync(join(tmpdir(), 'verity-diff-scope-fallback-'));
    tempDirs.push(dir);
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'bun test' } }));
    writeFileSync(join(dir, 'src/untested.ts'), 'export const x = 1;\n');

    const check = makeCheck({
      id: 'test',
      kind: 'test',
      cwd: dir,
      command: ['bun', 'test'],
    });

    const noMatch = resolveDiffScopedTestCheck(dir, check, ['src/untested.ts'], 'fast');
    expect(noMatch.scopedFiles).toBeUndefined();
    expect(noMatch.check.command).toEqual(['bun', 'test']);

    const pkgChanged = resolveDiffScopedTestCheck(dir, check, ['package.json', 'src/untested.ts'], 'fast');
    expect(pkgChanged.scopedFiles).toBeUndefined();
    expect(pkgChanged.check.command).toEqual(['bun', 'test']);
  });
});
