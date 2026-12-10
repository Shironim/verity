import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { evaluateVerifyGateHook } from '../../src/core/hooks/verify-gate';
import { runDiffVerification } from '../../src/core/verification/orchestrator';

const OPENAPI_CLI = resolve(import.meta.dir, '../fixtures/fake-openapi-cli.ts');
const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'verity-staged-snapshot-'));
  tempDirs.push(dir);
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function writeSpec(dir: string, includeInStockRequired: boolean, includeSubtitle = false): void {
  const props = [
    '                    id:',
    '                      type: string',
    ...(includeInStockRequired ? ['                    inStock:', '                      type: boolean'] : []),
    ...(includeSubtitle ? ['                    subtitle:', '                      type: string'] : []),
  ];
  const required = includeInStockRequired ? ['                  - id', '                  - inStock'] : ['                  - id'];
  const yaml = [
    'openapi: 3.0.3',
    'info:',
    '  title: Catalog',
    '  version: 1.0.0',
    'servers:',
    '  - url: https://api.internal.test',
    'paths:',
    '  /products:',
    '    get:',
    '      responses:',
    '        "200":',
    '          description: OK',
    '          content:',
    '            application/json:',
    '              schema:',
    '                type: object',
    '                required:',
    ...required,
    '                properties:',
    ...props,
    '        "400":',
    '          description: Bad Request',
    '          content:',
    '            application/json:',
    '              schema:',
    '                type: object',
    '                properties:',
    '                  error:',
    '                    type: string',
    '',
  ].join('\n');
  writeFileSync(join(dir, 'openapi.yml'), yaml);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Staged snapshot integrity & fail-closed drift guard', () => {
  test('verifies Git index OpenAPI bytes and blocks staged vs working-tree drift fail-closed', async () => {
    const dir = createTempRepo();
    writeSpec(dir, true);
    writeFileSync(join(dir, 'check-input.txt'), 'ok\n');
    mkdirSync(join(dir, '.verity'), { recursive: true });
    writeFileSync(
      join(dir, '.verity/config.json'),
      JSON.stringify({
        checks: [
          {
            id: 'input-guard',
            kind: 'test',
            required: true,
            command: [
              process.execPath,
              '-e',
              "const fs=require('node:fs'); if (fs.readFileSync('check-input.txt','utf8').trim()!=='ok') process.exit(1);",
            ],
          },
        ],
        engines: {
          openapi: { enabled: true, command: [process.execPath, OPENAPI_CLI] },
        },
      }),
    );

    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'baseline'], { cwd: dir, stdio: 'ignore' });

    // Stage breaking OpenAPI removal of required `inStock` AND failing check input.
    writeSpec(dir, false);
    writeFileSync(join(dir, 'check-input.txt'), 'fail\n');
    execFileSync('git', ['add', 'openapi.yml', 'check-input.txt'], { cwd: dir, stdio: 'ignore' });

    // Revert working tree back to passing state without staging (creates staged vs unstaged drift).
    writeSpec(dir, true);
    writeFileSync(join(dir, 'check-input.txt'), 'ok\n');

    const record = await runDiffVerification({ rootDir: dir, base: 'HEAD', candidate: 'staged' });
    const openapiLayer = record.layers.find((l) => l.engine === 'openapi');
    const checksLayer = record.layers.find((l) => l.engine === 'checks');

    expect(openapiLayer?.status).toBe('FAIL');
    expect(openapiLayer?.findings.some((f) => f.code === 'API_BREAKING_CHANGE')).toBe(true);
    expect(checksLayer?.status).toBe('UNKNOWN');
    expect(checksLayer?.findings.some((f) => f.code === 'STAGED_WORKING_TREE_DRIFT')).toBe(true);
    expect(record.gate.gate).toBe('BLOCK');

    const hookRes = await evaluateVerifyGateHook({ rootDir: dir, stagedOnly: true });
    expect(hookRes.decision).toBe('block');
    expect(hookRes.code).toBe('GATE_BLOCKED');

    // Also verify CLI `verity hook verify-gate --git` exits non-zero (1).
    const cliPath = resolve(import.meta.dir, '../../src/cli/index.ts');
    const hookProc = Bun.spawnSync([process.execPath, cliPath, 'hook', 'verify-gate', '--git', '--root', dir], { cwd: dir });
    expect(hookProc.exitCode).toBe(1);
  });

  test('allows clean non-breaking staged commit when working tree matches Git index', async () => {
    const dir = createTempRepo();
    writeSpec(dir, true, false);
    writeFileSync(join(dir, 'check-input.txt'), 'ok\n');
    mkdirSync(join(dir, '.verity'), { recursive: true });
    writeFileSync(
      join(dir, '.verity/config.json'),
      JSON.stringify({
        checks: [
          {
            id: 'input-guard',
            kind: 'test',
            required: true,
            command: [
              process.execPath,
              '-e',
              "const fs=require('node:fs'); if (fs.readFileSync('check-input.txt','utf8').trim()!=='ok') process.exit(1);",
            ],
          },
        ],
        engines: {
          openapi: { enabled: true, command: [process.execPath, OPENAPI_CLI] },
        },
      }),
    );

    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'baseline'], { cwd: dir, stdio: 'ignore' });

    // Non-breaking addition: optional `subtitle` field, matching working tree and index.
    writeSpec(dir, true, true);
    execFileSync('git', ['add', 'openapi.yml'], { cwd: dir, stdio: 'ignore' });

    const record = await runDiffVerification({ rootDir: dir, base: 'HEAD', candidate: 'staged' });
    expect(record.layers.find((l) => l.engine === 'openapi')?.status).toBe('PASS');
    expect(record.layers.find((l) => l.engine === 'checks')?.status).toBe('PASS');
    expect(record.gate.gate).toBe('ALLOW');

    const hookRes = await evaluateVerifyGateHook({ rootDir: dir, stagedOnly: true });
    expect(hookRes.decision).toBe('allow');
    expect(hookRes.code).toBe('VERIFIED_ALLOW');
  });
});
