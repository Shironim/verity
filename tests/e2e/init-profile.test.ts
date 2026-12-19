import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const CLI_ENTRY = resolve(import.meta.dir, '../../src/cli/index.ts');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('verity init --profile CLI E2E', () => {
  test('scaffolds backend-prod profile via CLI and outputs JSON summary', () => {
    const dir = makeTempDir('verity-cli-profile-');
    writeFileSync(join(dir, 'go.mod'), 'module example.com/svc\n\ngo 1.22\n');

    const proc = spawnSync(
      process.execPath,
      ['run', CLI_ENTRY, 'init', '--agent', 'antigravity', '--profile', 'backend-prod', '--path', dir, '--json'],
      { encoding: 'utf8' },
    );

    expect(proc.status).toBe(0);
    const parsed = JSON.parse(proc.stdout) as {
      profile?: string;
      configStarterCreated?: boolean;
      invariantsStarterCreated?: boolean;
    };
    expect(parsed.profile).toBe('backend-prod');
    expect(parsed.configStarterCreated).toBe(true);
    expect(parsed.invariantsStarterCreated).toBe(true);

    const cfg = JSON.parse(readFileSync(join(dir, '.verity/config.json'), 'utf8')) as {
      integrity?: { strict?: boolean };
      checks: Array<{ id: string }>;
    };
    expect(cfg.integrity?.strict).toBe(true);
    expect(cfg.checks.map((c) => c.id)).toContain('go-vet');

    const inv = readFileSync(join(dir, '.verity/invariants.yml'), 'utf8');
    expect(inv).toContain('INV-BACKEND-OBSERVABILITY');
    expect(inv).toContain('INV-BACKEND-SECURITY-AUTH');
  });

  test('fails with exit code 1 for unsupported --profile value', () => {
    const dir = makeTempDir('verity-cli-profile-bad-');
    const proc = spawnSync(
      process.execPath,
      ['run', CLI_ENTRY, 'init', '--agent', 'antigravity', '--profile', 'unknown-profile', '--path', dir, '--json'],
      { encoding: 'utf8' },
    );

    expect(proc.status).toBe(1);
    expect(proc.stderr).toContain('--profile must be one of');
  });
});
