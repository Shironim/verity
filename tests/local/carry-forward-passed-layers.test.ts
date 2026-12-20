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
  const dir = mkdtempSync(join(tmpdir(), 'verity-carry-forward-'));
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

describe('runDiffVerification carryForwardPassed', () => {
  it('carries forward previously PASS layers marked with carried_forward_from_run when onlyFailed and carryForwardPassed are true', async () => {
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

    writeFileSync(join(repo, 'openapi.json'), JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Shop', version: '2.0.0' },
      paths: {},
    }, null, 2));
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'breaking remove']);

    const fullRun = await runDiffVerification({ rootDir: repo, base: 'HEAD~1', candidate: 'HEAD', tier: 'fast' });
    expect(fullRun.layers.find((l) => l.engine === 'openapi')?.status).toBe('FAIL');
    expect(fullRun.layers.find((l) => l.engine === 'integrity')?.status).toBe('PASS');

    const rerun = await runDiffVerification({
      rootDir: repo,
      base: 'HEAD~1',
      candidate: 'HEAD',
      tier: 'fast',
      onlyFailed: true,
      carryForwardPassed: true,
    });
    const integrity = rerun.layers.find((l) => l.engine === 'integrity');
    expect(integrity?.status).toBe('PASS');
    expect(integrity?.limitations).toContain(`carried_forward_from_run:${fullRun.run_id}`);
    expect(rerun.layers.find((l) => l.engine === 'openapi')?.status).toBe('FAIL');
  });
});
