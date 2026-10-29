import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInitCommand } from '../src/cli/commands/init';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('contract initialization', () => {
  it('initializes outside Git and installs only the requested skill', async () => {
    const root = mkdtempSync(join(tmpdir(), 'verity-init-'));
    roots.push(root);
    const result = await runInitCommand({ cwd: root, skills: true });
    expect(result.featureTemplateCreated).toBe(true);
    expect(existsSync(join(root, '.verity/contracts/feature-template.md'))).toBe(true);
    expect(existsSync(join(root, '.agents/skills/feature-contract/SKILL.md'))).toBe(true);
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toContain('feature contract');
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toContain('.verity/runs/');
    for (const path of ['docs/brief', 'handover', '.agents/hooks.json', '.agents/hooks', '.agents/skills/session-handover', '.git']) {
      expect(existsSync(join(root, path))).toBe(false);
    }
  });

  it('preserves contracts, instructions, skills, and ignore rules across repeated init', async () => {
    const root = mkdtempSync(join(tmpdir(), 'verity-init-'));
    roots.push(root);
    writeFileSync(join(root, 'AGENTS.md'), '# Project rules\n');
    writeFileSync(join(root, '.gitignore'), 'private/\n');
    await runInitCommand({ cwd: root, yes: true });
    const contract = join(root, '.verity/contracts/feature-template.md');
    const skill = join(root, '.agents/skills/feature-contract/SKILL.md');
    writeFileSync(contract, '# User contract\n');
    writeFileSync(skill, '# User skill\n');
    const instructions = readFileSync(join(root, 'AGENTS.md'), 'utf8');
    const ignores = readFileSync(join(root, '.gitignore'), 'utf8');
    const repeated = await runInitCommand({ cwd: root, yes: true });
    expect(repeated.contractsDirectoryCreated).toBe(false);
    expect(repeated.featureTemplateCreated).toBe(false);
    expect(repeated.instructionsInstalled).toBe(false);
    expect(repeated.gitignoreUpdated).toBe(false);
    expect(readFileSync(contract, 'utf8')).toBe('# User contract\n');
    expect(readFileSync(skill, 'utf8')).toBe('# User skill\n');
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toBe(instructions);
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe(ignores);
    expect(ignores).toContain('private/');
  });

  it('does not install skills by default and rejects an unusable target', async () => {
    const root = mkdtempSync(join(tmpdir(), 'verity-init-'));
    roots.push(root);
    await runInitCommand({ cwd: root });
    expect(existsSync(join(root, '.agents/skills'))).toBe(false);
    const file = join(root, 'file');
    writeFileSync(file, 'not a directory');
    await expect(runInitCommand({ cwd: file })).rejects.toThrow();
  });
});
