import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  detectExistingHarnesses,
  formatInitSummary,
  parseHarnessChoice,
  runInitCommand,
} from '../src/cli/commands/init';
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

  it('installs the skill through plain CLI init and core API', async () => {
    for (const surface of ['cli', 'core'] as const) {
      const root = mkdtempSync(join(tmpdir(), 'verity-init-surface-'));
      roots.push(root);
      if (surface === 'cli') {
        const result = Bun.spawnSync([process.execPath, cliEntry, 'init'], { cwd: root });
        expect(result.exitCode).toBe(0);
        const parsed = JSON.parse(result.stdout.toString());
        expect(parsed.skillsInstalled).toBe(true);
        expect(parsed.recommendedPrompt).toContain('verity_discover');
        expect(parsed.recommendedPrompt).toContain('.verity/config.json');
      } else {
        const result = await runInitCommand({ cwd: root });
        expect(result.skillsInstalled).toBe(true);
        expect(result.recommendedPrompt).toContain('verity_discover');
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
    const expectedLayout: Record<string, { baseDir: string; instructions: string; mcpConfig: string }> = {
      agents: { baseDir: '.agents', instructions: 'AGENTS.md', mcpConfig: '.agents/mcp.json' },
      'claude-code': { baseDir: '.claude', instructions: 'CLAUDE.md', mcpConfig: '.mcp.json' },
      codex: { baseDir: '.codex', instructions: 'AGENTS.md', mcpConfig: '.codex/config.toml' },
      opencode: { baseDir: 'opencode', instructions: 'AGENTS.md', mcpConfig: 'opencode.json' },
      antigravity: { baseDir: '.gemini', instructions: 'AGENTS.md', mcpConfig: '.gemini/mcp_config.json' },
    };
    for (const agent of ['agents', 'claude-code', 'codex', 'opencode', 'antigravity'] as const) {
      const root = mkdtempSync(join(tmpdir(), 'verity-init-agent-'));
      roots.push(root);
      const cli = Bun.spawnSync([process.execPath, cliEntry, 'init', '--agent', agent], { cwd: root });
      expect(cli.exitCode).toBe(0);
      const result = JSON.parse(cli.stdout.toString());
      const layout = expectedLayout[agent]!;
      const skillDir = `${layout.baseDir}/skills/feature-contract`;
      const useVerityDir = `${layout.baseDir}/skills/use-verity`;
      const instructions = layout.instructions;
      expect(result.agent).toBe(agent);
      expect(result.skillDirectory).toBe(skillDir);
      expect(result.mcpConfigPath).toBe(layout.mcpConfig);
      expect(result.mcpConfigUpdated).toBe(true);
      expect(existsSync(join(root, layout.mcpConfig))).toBe(true);
      expect(readFileSync(join(root, skillDir, 'SKILL.md'), 'utf8')).toBe(readFileSync(resolve(import.meta.dir, '../templates/skills/feature-contract/SKILL.md'), 'utf8'));
      expect(readFileSync(join(root, useVerityDir, 'SKILL.md'), 'utf8')).toBe(readFileSync(resolve(import.meta.dir, '../templates/skills/use-verity/SKILL.md'), 'utf8'));
      expect(existsSync(join(root, skillDir, 'assets/domain-template.md'))).toBe(true);
      expect(existsSync(join(root, instructions))).toBe(true);
      expect(existsSync(join(root, agent === 'claude-code' ? '.agents' : '.claude'))).toBe(false);
      expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe('.verity/runs/\n.verity/verity.db\n.verity/verity.db-wal\n.verity/verity.db-shm\n');
      const repeated = await runInitCommand({ cwd: root, agent });
      expect(repeated.skillsInstalled).toBe(false);
      expect(repeated.instructionsInstalled).toBe(false);
      expect(repeated.mcpConfigUpdated).toBe(false);
    }
  });

  it('rejects unsupported targets and removed options before any initialization writes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'verity-init-invalid-'));
    roots.push(root);
    for (const args of [['--agent', 'cursor'], ['--agent'], ['--yes'], ['--skills'], ['--agent', 'codex', '--agent', 'agents']]) {
      expect(Bun.spawnSync([process.execPath, cliEntry, 'init', ...args], { cwd: root }).exitCode).toBe(1);
      expect(existsSync(join(root, '.verity'))).toBe(false);
    }
  });

  it('skips appending .gitignore entries when git check-ignore already covers them', async () => {
    const root = mkdtempSync(join(tmpdir(), 'verity-init-gitignore-'));
    roots.push(root);
    Bun.spawnSync(['git', 'init'], { cwd: root, stdout: 'ignore', stderr: 'ignore' });
    writeFileSync(join(root, '.gitignore'), '.verity/\n');
    const result = await runInitCommand({ cwd: root });
    expect(result.gitignoreUpdated).toBe(false);
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe('.verity/\n');
  });

  it('supports interactive harness choice parsing, detection, and formatted init summary', async () => {
    expect(parseHarnessChoice('1')).toBe('agents');
    expect(parseHarnessChoice('2')).toBe('claude-code');
    expect(parseHarnessChoice('claude')).toBe('claude-code');
    expect(parseHarnessChoice('5')).toBe('antigravity');
    expect(() => parseHarnessChoice('99')).toThrow('Unsupported agent');

    const root = mkdtempSync(join(tmpdir(), 'verity-init-summary-'));
    roots.push(root);
    writeFileSync(join(root, 'CLAUDE.md'), '# Claude\n');
    expect(detectExistingHarnesses(root)).toContain('claude-code');

    const result = await runInitCommand({ cwd: root, agent: 'claude-code' });
    const summary = formatInitSummary(root, result);
    expect(summary).toContain('verity init v');
    expect(summary).toContain('AI Harness:');
    expect(summary).toContain('claude-code');
    expect(summary).toContain('Tip — Paste this prompt to Claude Code');
    expect(summary).toContain('verity_discover');

    const rerunSummary = formatInitSummary(root, { ...result, recommendedPrompt: undefined });
    expect(rerunSummary).toContain('Tip — Paste this prompt to Claude Code');
    expect(rerunSummary).toContain('verity_discover');
    expect(rerunSummary).toContain('.verity/config.json');

    const generalSummary = formatInitSummary(root, { ...result, agent: 'agents' });
    expect(generalSummary).toContain('Tip — Paste this prompt to your AI Agent Harness:');
    expect(generalSummary).not.toContain('to .agents (General)');
  });
});
