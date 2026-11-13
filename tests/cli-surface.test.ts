import { describe, expect, it } from 'bun:test';
import { fileURLToPath } from 'node:url';
import packageMetadata from '../package.json';

const entry = fileURLToPath(new URL('../src/cli/index.ts', import.meta.url));

describe('verification CLI surface', () => {
  it('advertises current commands and reports the package version', () => {
    const help = Bun.spawnSync([process.execPath, entry, '--help']);
    expect(help.exitCode).toBe(0);
    const output = help.stdout.toString();
    for (const command of ['contract check', 'discover', 'gate evaluate', 'source inspect', 'verify', 'mcp', 'init']) {
      expect(output).toContain(command);
    }
    for (const command of ['link', 'check', 'status', 'diff', 'find', 'index', 'project', 'tests']) {
      expect(output).not.toContain(`verity ${command} `);
    }
    const version = Bun.spawnSync([process.execPath, entry, '--version']);
    expect(version.exitCode).toBe(0);
    expect(version.stdout.toString().trim()).toBe(`verity v${packageMetadata.version}`);
  });

  it('rejects removed commands and hook options before initialization', () => {
    for (const command of ['link', 'check', 'status', 'diff', 'find', 'index', 'project', 'tests']) {
      const result = Bun.spawnSync([process.execPath, entry, command]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain('tidak dikenali');
    }
    for (const option of ['--hook', '--agent-hooks', '--yes', '-y', '--skills']) {
      const result = Bun.spawnSync([process.execPath, entry, 'init', option]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain('Unknown init options');
    }
  });

  it('supports per-command help and flexible flag ordering', () => {
    for (const args of [
      ['discover', '--help'],
      ['help', 'contract'],
      ['init', '-h'],
    ]) {
      const result = Bun.spawnSync([process.execPath, entry, ...args]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toContain('Usage:');
    }

    const badDiscoverFlag = Bun.spawnSync([process.execPath, entry, 'discover', '--unknown-flag']);
    expect(badDiscoverFlag.exitCode).toBe(1);

    const verifyHelp = Bun.spawnSync([process.execPath, entry, 'verify', '--help']);
    expect(verifyHelp.exitCode).toBe(0);
    expect(verifyHelp.stdout.toString()).toContain('--all');

    const conflictVerify = Bun.spawnSync([process.execPath, entry, 'verify', '--all', 'docs/feature/contract-check.md']);
    expect(conflictVerify.exitCode).toBe(1);

    const summaryDiscover = Bun.spawnSync([process.execPath, entry, 'discover', 'tests/fixtures/verification-project', '--summary']);
    expect(summaryDiscover.exitCode).toBe(0);
    const summaryJson = JSON.parse(summaryDiscover.stdout.toString());
    const summaryCases = summaryJson.tests.packages.flatMap((p: { files: Array<{ cases: Array<{ source_slice?: string }> }> }) =>
      p.files.flatMap((f) => f.cases),
    );
    expect(summaryCases.length).toBeGreaterThan(0);
    expect(summaryCases.every((t: { source_slice?: string }) => t.source_slice === undefined)).toBe(true);
  });
});
