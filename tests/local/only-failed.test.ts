import { afterEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDiffVerification } from '../../src/core/verification/orchestrator';

const tempDirs: string[] = [];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'verity-only-failed-'));
  tempDirs.push(dir);
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('runDiffVerification onlyFailed', () => {
  it('falls back to full verification when no previous run exists', async () => {
    const repo = makeTempRepo();
    writeFileSync(join(repo, 'openapi.json'), JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Shop', version: '1.0.0' },
      paths: { '/health': { get: { responses: { '200': { description: 'ok' } } } } },
    }, null, 2));
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);

    writeFileSync(join(repo, 'openapi.json'), JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Shop', version: '1.1.0' },
      paths: {
        '/health': { get: { responses: { '200': { description: 'ok' } } } },
        '/orders': { post: { summary: 'Create order', responses: { '201': { description: 'created' } } } },
      },
    }, null, 2));
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'add orders']);

    const run1 = await runDiffVerification({ rootDir: repo, base: 'HEAD~1', candidate: 'HEAD', tier: 'fast', onlyFailed: true });
    expect(run1.gate.limitations).toContain('only_failed_fallback_full');
    expect(run1.correlated_findings.some((f) => f.code === 'COVERAGE_GAP')).toBe(true);
  });

  it('re-runs only failed layers when latest run matches base_sha and candidate', async () => {
    const repo = makeTempRepo();
    writeFileSync(join(repo, 'openapi.json'), JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Shop', version: '1.0.0' },
      paths: {
        '/items/{id}': {
          get: {
            operationId: 'getItem',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { '200': { description: 'ok' }, '400': { description: 'bad', content: { 'application/json': { schema: { type: 'object' } } } } },
          },
        },
      },
    }, null, 2));
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);

    // Remove /items/{id} -> breaking change makes ONLY openapi layer FAIL
    writeFileSync(join(repo, 'openapi.json'), JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Shop', version: '2.0.0' },
      paths: {},
    }, null, 2));
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'breaking remove']);

    const fullRun = await runDiffVerification({ rootDir: repo, base: 'HEAD~1', candidate: 'HEAD', tier: 'fast' });
    expect(fullRun.layers.find((l) => l.engine === 'openapi')?.status).toBe('FAIL');

    const rerun = await runDiffVerification({ rootDir: repo, base: 'HEAD~1', candidate: 'HEAD', tier: 'fast', onlyFailed: true });
    expect(rerun.gate.limitations.some((l) => l === `only_failed_from_run:${fullRun.run_id}`)).toBe(true);
    expect(rerun.layers.find((l) => l.engine === 'openapi')?.status).toBe('FAIL');
    expect(rerun.layers.find((l) => l.engine === 'strata')?.limitations).toContain('skipped_by_engine_filter');
  });
});
