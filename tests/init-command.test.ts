import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { runInitCommand } from '../src/cli/commands/init';
import { findTool } from '../src/mcp/tools';

const cliEntry = resolve(import.meta.dir, '../src/cli/index.ts');

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('contract initialization', () => {
  it('initializes outside Git with usable feature/domain templates and skill assets', async () => {
    const root = mkdtempSync(join(tmpdir(), 'verity-init-'));
    roots.push(root);
    const result = await runInitCommand({ cwd: root });
    expect(result.featureTemplateCreated).toBe(true);
    expect(existsSync(join(root, '.verity/contracts/feature-template.md'))).toBe(true);
    expect(existsSync(join(root, '.agents/skills/feature-contract/SKILL.md'))).toBe(true);
    expect(result.domainTemplateCreated).toBe(true);
    const skillPath = join(root, '.agents/skills/feature-contract/SKILL.md');
    const link = readFileSync(skillPath, 'utf8').match(/\[domain template\]\(([^)]+)\)/)?.[1];
    expect(link).toBeDefined();
    expect(readFileSync(resolve(dirname(skillPath), link!), 'utf8')).toBe(readFileSync(join(root, '.verity/domains/domain-template.md'), 'utf8'));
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
    await runInitCommand({ cwd: root });
    const contract = join(root, '.verity/contracts/feature-template.md');
    const skill = join(root, '.agents/skills/feature-contract/SKILL.md');
    const domain = join(root, '.verity/domains/domain-template.md');
    const asset = join(root, '.agents/skills/feature-contract/assets/domain-template.md');
    writeFileSync(domain, '# User domain\n');
    writeFileSync(asset, '# User domain asset\n');
    writeFileSync(contract, '# User contract\n');
    writeFileSync(skill, '# User skill\n');
    const instructions = readFileSync(join(root, 'AGENTS.md'), 'utf8');
    const ignores = readFileSync(join(root, '.gitignore'), 'utf8');
    const repeated = await runInitCommand({ cwd: root });
    expect(repeated.contractsDirectoryCreated).toBe(false);
    expect(repeated.featureTemplateCreated).toBe(false);
    expect(repeated.domainTemplateCreated).toBe(false);
    expect(repeated.instructionsInstalled).toBe(false);
    expect(repeated.gitignoreUpdated).toBe(false);
    expect(readFileSync(contract, 'utf8')).toBe('# User contract\n');
    expect(readFileSync(skill, 'utf8')).toBe('# User skill\n');
    expect(readFileSync(domain, 'utf8')).toBe('# User domain\n');
    expect(readFileSync(asset, 'utf8')).toBe('# User domain asset\n');
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toBe(instructions);
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe(ignores);
    expect(ignores).toContain('private/');
  });

  it('installs the skill by default and rejects an unusable target', async () => {
    const root = mkdtempSync(join(tmpdir(), 'verity-init-'));
    roots.push(root);
    await runInitCommand({ cwd: root });
    expect(existsSync(join(root, '.agents/skills/feature-contract/SKILL.md'))).toBe(true);
    const file = join(root, 'file');
    writeFileSync(file, 'not a directory');
    await expect(runInitCommand({ cwd: file })).rejects.toThrow();
  });

  it('installs instructions despite an incidental Verity mention and does not duplicate them on retry', async () => {
    const root = mkdtempSync(join(tmpdir(), 'verity-init-mention-'));
    roots.push(root);
    writeFileSync(join(root, 'AGENTS.md'), '# Rules\nVerity has not been configured yet.\n');
    expect((await runInitCommand({ cwd: root })).instructionsInstalled).toBe(true);
    const installed = readFileSync(join(root, 'AGENTS.md'), 'utf8');
    expect(installed).toContain('Verity has not been configured yet.');
    expect(installed).toContain('# Verity Verification Workflow');
    expect((await runInitCommand({ cwd: root })).instructionsInstalled).toBe(false);
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toBe(installed);
  });

  it('installs the skill through plain CLI init and default MCP init', async () => {
    for (const surface of ['cli', 'mcp']) {
      const root = mkdtempSync(join(tmpdir(), 'verity-init-surface-'));
      roots.push(root);
      if (surface === 'cli') {
        const result = Bun.spawnSync([process.execPath, cliEntry, 'init'], { cwd: root });
        expect(result.exitCode).toBe(0);
        expect(JSON.parse(result.stdout.toString()).skillsInstalled).toBe(true);
      } else {
        const result = await findTool('verity_init')!.handler({ cwd: root });
        expect(result.isError).toBeUndefined();
        expect(JSON.parse(result.content[0].text).result.skillsInstalled).toBe(true);
      }
      expect(existsSync(join(root, '.agents/skills/feature-contract/assets/domain-template.md'))).toBe(true);
    }
  });

  it('rejects symlinked initialization directories before writing through them', async () => {
    const root = mkdtempSync(join(tmpdir(), 'verity-init-link-'));
    const outside = mkdtempSync(join(tmpdir(), 'verity-init-outside-'));
    roots.push(root, outside);
    symlinkSync(outside, join(root, '.verity'));
    await expect(runInitCommand({ cwd: root })).rejects.toThrow('must not be a symlink');
    expect(existsSync(join(outside, 'contracts'))).toBe(false);
  });

  it('installs only the selected target using shared skill content and preserves reruns', async () => {
    for (const agent of ['agents', 'claude-code', 'codex', 'opencode', 'antigravity'] as const) {
      const root = mkdtempSync(join(tmpdir(), 'verity-init-agent-'));
      roots.push(root);
      const cli = Bun.spawnSync([process.execPath, cliEntry, 'init', '--agent', agent], { cwd: root });
      expect(cli.exitCode).toBe(0);
      const result = JSON.parse(cli.stdout.toString());
      const skillDir = agent === 'claude-code' ? '.claude/skills/feature-contract' : '.agents/skills/feature-contract';
      const instructions = agent === 'claude-code' ? 'CLAUDE.md' : 'AGENTS.md';
      expect(result.agent).toBe(agent);
      expect(result.skillDirectory).toBe(skillDir);
      expect(readFileSync(join(root, skillDir, 'SKILL.md'), 'utf8')).toBe(readFileSync(resolve(import.meta.dir, '../templates/skills/feature-contract/SKILL.md'), 'utf8'));
      expect(existsSync(join(root, skillDir, 'assets/domain-template.md'))).toBe(true);
      expect(existsSync(join(root, instructions))).toBe(true);
      expect(existsSync(join(root, agent === 'claude-code' ? '.agents' : '.claude'))).toBe(false);
      expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe('.verity/runs/\n');
      const repeated = await findTool('verity_init')!.handler({ cwd: root, agent });
      expect(repeated.isError).toBeUndefined();
      expect(JSON.parse(repeated.content[0].text).result.skillsInstalled).toBe(false);
      expect(JSON.parse(repeated.content[0].text).result.instructionsInstalled).toBe(false);
    }
  });

  it('rejects unsupported targets and removed options before any initialization writes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'verity-init-invalid-'));
    roots.push(root);
    for (const args of [['--agent', 'cursor'], ['--agent'], ['--yes'], ['--skills'], ['--agent', 'codex', '--agent', 'agents']]) {
      expect(Bun.spawnSync([process.execPath, cliEntry, 'init', ...args], { cwd: root }).exitCode).toBe(1);
      expect(existsSync(join(root, '.verity'))).toBe(false);
    }
    for (const args of [{ agent: 'cursor' }, { skills: false }, { yes: true }]) {
      expect((await findTool('verity_init')!.handler({ cwd: root, ...args })).isError).toBe(true);
      expect(existsSync(join(root, '.verity'))).toBe(false);
    }
  });
});
