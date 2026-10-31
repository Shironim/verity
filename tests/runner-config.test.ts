import { describe, expect, it } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { materializeRunnerCommand, readRunnerConfig } from '../src/core/verification';

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'verity-runner-config-'));
  await mkdir(join(root, '.verity'));
  await mkdir(join(root, 'packages/api'), { recursive: true });
  return root;
}

async function config(root: string, runner: Record<string, unknown>): Promise<void> {
  await writeFile(join(root, '.verity/config.json'), JSON.stringify({ runner }));
}

describe('runner configuration', () => {
  it('loads a bounded argv config with a single report token and root-contained cwd', async () => {
    const root = await fixture();
    try {
      await config(root, {
        command: ['bun', 'test', '--reporter-outfile={junit_report}'],
        cwd: 'packages/api',
        timeout_ms: 5_000,
        env: { CI: '1' },
        version: 'Bun 1.4.3',
      });
      const runner = await readRunnerConfig(root);
      expect(runner).toMatchObject({ command: ['bun', 'test', '--reporter-outfile={junit_report}'], timeout_ms: 5_000, cwd: join(root, 'packages/api'), env: { CI: '1' }, version: 'Bun 1.4.3' });
      expect(materializeRunnerCommand(runner.command, '.verity/runs/run.junit.xml')).toEqual(['bun', 'test', '--reporter-outfile=.verity/runs/run.junit.xml']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects shell strings, missing or repeated tokens, control characters, invalid timeout and escaping cwd', async () => {
    const root = await fixture();
    try {
      const invalid = [
        { command: 'bun test --reporter-outfile={junit_report}' },
        { command: ['bun', 'test'] },
        { command: ['bun', '{junit_report}', '{junit_report}'] },
        { command: ['bun\0test', '{junit_report}'] },
        { command: ['bun', '{junit_report}'], timeout_ms: 0 },
        { command: ['bun', '{junit_report}'], cwd: '../outside' },
        { command: ['bun', '{junit_report}'], cwd: 'missing' },
        { command: ['bun', '{junit_report}'], env: { 'INVALID-KEY': 'x' } },
        { command: ['bun', '{junit_report}'], version: '' },
      ];
      for (const runner of invalid) {
        await config(root, runner);
        await expect(readRunnerConfig(root)).rejects.toThrow();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects symlinked runner config and symlinked .verity directories', async () => {
    const root = await fixture();
    const outside = await mkdtemp(join(tmpdir(), 'verity-outside-config-'));
    try {
      const target = join(outside, 'config.json');
      await writeFile(target, JSON.stringify({ runner: { command: ['bun', '{junit_report}'] } }));
      await rm(join(root, '.verity/config.json'), { force: true });
      await symlink(target, join(root, '.verity/config.json'));
      await expect(readRunnerConfig(root)).rejects.toThrow('non-symlink');
      await rm(join(root, '.verity'), { recursive: true, force: true });
      await symlink(outside, join(root, '.verity'));
      await expect(readRunnerConfig(root)).rejects.toThrow('regular directory');
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });
});
