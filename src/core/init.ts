import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { AdapterInputError } from './adapter-error';

export const SUPPORTED_AGENTS = ['agents', 'claude-code', 'codex', 'opencode', 'antigravity'] as const;
export type AgentTarget = typeof SUPPORTED_AGENTS[number];

export interface InitOptions {
  cwd?: string;
  agent?: AgentTarget;
}

export interface InitResult {
  agent: AgentTarget;
  skillDirectory: string;
  mcpConfigPath?: string;
  contractsDirectoryCreated: boolean;
  featureTemplateCreated: boolean;
  domainTemplateCreated: boolean;
  instructionsInstalled: boolean;
  skillsInstalled: boolean;
  mcpConfigUpdated?: boolean;
  gitignoreUpdated: boolean;
  recommendedPrompt?: string;
}

interface HarnessLayout {
  baseDir: string;
  instructionsFile: 'AGENTS.md' | 'CLAUDE.md';
  mcpConfigFile: string;
}

const HARNESS_LAYOUTS: Record<AgentTarget, HarnessLayout> = {
  agents: { baseDir: '.agents', instructionsFile: 'AGENTS.md', mcpConfigFile: '.agents/mcp.json' },
  'claude-code': { baseDir: '.claude', instructionsFile: 'CLAUDE.md', mcpConfigFile: '.mcp.json' },
  codex: { baseDir: '.codex', instructionsFile: 'AGENTS.md', mcpConfigFile: '.codex/config.toml' },
  opencode: { baseDir: 'opencode', instructionsFile: 'AGENTS.md', mcpConfigFile: 'opencode.json' },
  antigravity: { baseDir: '.gemini', instructionsFile: 'AGENTS.md', mcpConfigFile: '.gemini/mcp_config.json' },
};

const FIRST_RUN_RECOMMENDED_PROMPT =
  'Use the use-verity and feature-contract skills to inspect this project with verity_discover, draft .verity/config.json (test runner with JUnit XML output, checks, and contract roots) and initial domain records in .verity/domains/, and present the proposed configuration to me for confirmation before running verity_verify.';

function assertNoSymlink(path: string): void {
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error(`Initialization target must not be a symlink: ${path}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function ensureDirectory(path: string): boolean {
  assertNoSymlink(path);
  if (existsSync(path)) {
    if (!lstatSync(path).isDirectory()) throw new Error(`Initialization directory is not a directory: ${path}`);
    return false;
  }
  ensureDirectory(dirname(path));
  try {
    mkdirSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    assertNoSymlink(path);
    if (!lstatSync(path).isDirectory()) throw new Error(`Initialization path is not a directory: ${path}`);
    return false;
  }
}

function writeFileIfAbsent(path: string, content: string): boolean {
  try {
    writeFileSync(path, content, { encoding: 'utf8', flag: 'wx' });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

function templatesDirectory(): string {
  const candidates = [
    resolve(import.meta.dir, '../../templates'),
    resolve(import.meta.dir, '../templates'),
    resolve(import.meta.dir, '../../../templates'),
  ];
  const found = candidates.find((candidate) =>
    existsSync(join(candidate, 'instructions.md')) &&
    existsSync(join(candidate, 'contracts/feature-template.md')) &&
    existsSync(join(candidate, 'skills/feature-contract/SKILL.md')) &&
    existsSync(join(candidate, 'skills/feature-contract/assets/domain-template.md')) &&
    existsSync(join(candidate, 'skills/use-verity/SKILL.md'))
  );
  if (!found) throw new Error('Verity templates are missing from the package.');
  return found;
}

function isGitIgnored(rootDir: string, targetPath: string): boolean {
  try {
    execFileSync('git', ['check-ignore', '-q', '--no-index', targetPath], {
      cwd: rootDir,
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

function ensureVerityMcpConfig(rootDir: string, agent: AgentTarget, mcpConfigFile: string): boolean {
  const targetPath = join(rootDir, mcpConfigFile);
  assertNoSymlink(targetPath);
  ensureDirectory(dirname(targetPath));

  if (agent === 'codex') {
    const existing = existsSync(targetPath) ? readFileSync(targetPath, 'utf8') : '';
    const activeHeader = /^[ \t]*\[[ \t]*(?:mcp_servers|"mcp_servers"|'mcp_servers')[ \t]*\.[ \t]*(?:verity|"verity"|'verity')[ \t]*\][ \t]*(?:#.*)?$/m;
    if (activeHeader.test(existing)) return false;
    const block = `\n[mcp_servers.verity]\ncommand = "verity"\nargs = ["mcp"]\n`;
    const next = (existing.trim() ? `${existing.trim()}\n` : '') + block;
    writeFileSync(targetPath, next, 'utf8');
    return true;
  }

  let data: Record<string, unknown> = {};
  if (existsSync(targetPath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(targetPath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
      data = parsed as Record<string, unknown>;
    } catch {
      // Preserve malformed user JSON config without overwriting.
      return false;
    }
  }

  if (agent === 'opencode') {
    const base = Object.keys(data).length > 0 ? data : { $schema: 'https://opencode.ai/config.json' };
    const mcp = (base.mcp && typeof base.mcp === 'object' && !Array.isArray(base.mcp))
      ? (base.mcp as Record<string, unknown>)
      : {};
    const servers = (mcp.servers && typeof mcp.servers === 'object' && !Array.isArray(mcp.servers))
      ? (mcp.servers as Record<string, unknown>)
      : {};
    if (mcp.verity || servers.verity) return false;
    const entry = { type: 'local', command: ['verity', 'mcp'], enabled: true };
    mcp.verity = entry;
    servers.verity = entry;
    mcp.servers = servers;
    base.mcp = mcp;
    writeFileSync(targetPath, `${JSON.stringify(base, null, 2)}\n`, 'utf8');
    return true;
  }

  const servers = (data.mcpServers && typeof data.mcpServers === 'object' && !Array.isArray(data.mcpServers))
    ? (data.mcpServers as Record<string, unknown>)
    : {};
  if (servers.verity) return false;
  servers.verity = { command: 'verity', args: ['mcp'] };
  data.mcpServers = servers;
  writeFileSync(targetPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return true;
}

/** Core-owned, non-destructive workspace initialization shared by CLI and MCP adapters. */
export async function initializeWorkspace(options: InitOptions = {}): Promise<InitResult> {
  const agent = options.agent ?? 'agents';
  if (!SUPPORTED_AGENTS.includes(agent)) throw new AdapterInputError(`Unsupported agent '${agent}'. Choose: ${SUPPORTED_AGENTS.join(', ')}.`);
  const layout = HARNESS_LAYOUTS[agent];
  const skillDirectory = `${layout.baseDir}/skills/feature-contract`;
  const rootDir = resolve(options.cwd || process.cwd());
  assertNoSymlink(rootDir);
  if (!lstatSync(rootDir).isDirectory()) throw new Error(`Initialization target is not a directory: ${rootDir}`);
  const templatesDir = templatesDirectory();
  const result: InitResult = {
    agent,
    skillDirectory,
    mcpConfigPath: layout.mcpConfigFile,
    contractsDirectoryCreated: false,
    featureTemplateCreated: false,
    domainTemplateCreated: false,
    instructionsInstalled: false,
    skillsInstalled: false,
    mcpConfigUpdated: false,
    gitignoreUpdated: false,
  };

  const contractsDir = join(rootDir, '.verity/contracts');
  result.contractsDirectoryCreated = ensureDirectory(contractsDir);
  const contractTarget = join(contractsDir, 'feature-template.md');
  assertNoSymlink(contractTarget);
  if (!existsSync(contractTarget)) {
    result.featureTemplateCreated = writeFileIfAbsent(contractTarget, readFileSync(join(templatesDir, 'contracts/feature-template.md'), 'utf8'));
  }

  const domainTemplate = readFileSync(join(templatesDir, 'skills/feature-contract/assets/domain-template.md'), 'utf8');
  const domainsDir = join(rootDir, '.verity/domains');
  ensureDirectory(domainsDir);
  const domainTarget = join(domainsDir, 'domain-template.md');
  assertNoSymlink(domainTarget);
  result.domainTemplateCreated = writeFileIfAbsent(domainTarget, domainTemplate);

  const instructionsTarget = join(rootDir, layout.instructionsFile);
  assertNoSymlink(instructionsTarget);
  const templateInstructions = readFileSync(join(templatesDir, 'instructions.md'), 'utf8');
  if (!existsSync(instructionsTarget)) {
    result.instructionsInstalled = writeFileIfAbsent(instructionsTarget, templateInstructions);
  } else {
    const existing = readFileSync(instructionsTarget, 'utf8');
    if (!existing.includes('# Verity Verification Workflow')) {
      const latest = readFileSync(instructionsTarget, 'utf8');
      if (!latest.includes('# Verity Verification Workflow')) {
        appendFileSync(instructionsTarget, `${latest.endsWith('\n') ? '' : '\n'}\n---\n\n${templateInstructions}`, 'utf8');
        result.instructionsInstalled = true;
      }
    }
  }

  {
    const skillDir = join(rootDir, skillDirectory);
    ensureDirectory(skillDir);
    const skillTarget = join(skillDir, 'SKILL.md');
    assertNoSymlink(skillTarget);
    if (!existsSync(skillTarget)) {
      result.skillsInstalled = writeFileIfAbsent(skillTarget, readFileSync(join(templatesDir, 'skills/feature-contract/SKILL.md'), 'utf8'));
    }
    const assetsDir = join(skillDir, 'assets');
    ensureDirectory(assetsDir);
    const assetTarget = join(assetsDir, 'domain-template.md');
    assertNoSymlink(assetTarget);
    writeFileIfAbsent(assetTarget, domainTemplate);

    const useVerityDir = join(rootDir, `${layout.baseDir}/skills/use-verity`);
    ensureDirectory(useVerityDir);
    const useVerityTarget = join(useVerityDir, 'SKILL.md');
    assertNoSymlink(useVerityTarget);
    if (!existsSync(useVerityTarget)) {
      result.skillsInstalled = writeFileIfAbsent(useVerityTarget, readFileSync(join(templatesDir, 'skills/use-verity/SKILL.md'), 'utf8')) || result.skillsInstalled;
    }
  }

  result.mcpConfigUpdated = ensureVerityMcpConfig(rootDir, agent, layout.mcpConfigFile);

  const gitignorePath = join(rootDir, '.gitignore');
  assertNoSymlink(gitignorePath);
  const requiredIgnores = [
    '.verity/runs/',
    '.verity/verity.db',
    '.verity/verity.db-wal',
    '.verity/verity.db-shm',
  ];
  if (existsSync(gitignorePath)) {
    const content = readFileSync(gitignorePath, 'utf8');
    const lines = content.split('\n');
    const missing = requiredIgnores.filter((rule) => {
      const bare = rule.replace(/\/$/, '');
      if (lines.some((line) => line.trim() === rule || line.trim() === bare)) return false;
      return !isGitIgnored(rootDir, rule);
    });
    if (missing.length > 0) {
      const separator = content.endsWith('\n') || content.length === 0 ? '' : '\n';
      writeFileSync(gitignorePath, `${content}${separator}${missing.join('\n')}\n`, 'utf8');
      result.gitignoreUpdated = true;
    }
  } else {
    result.gitignoreUpdated = writeFileIfAbsent(gitignorePath, `${requiredIgnores.join('\n')}\n`);
  }
  if (!existsSync(join(rootDir, '.verity/config.json'))) {
    result.recommendedPrompt = FIRST_RUN_RECOMMENDED_PROMPT;
  }
  return result;
}
