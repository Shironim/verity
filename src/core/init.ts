import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { AdapterInputError } from './adapter-error';
import { inspectEngineReadiness, type EngineReadinessEntry } from './engine-readiness';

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
  mcpRegistrationNote?: string;
  verityDirCreated: boolean;
  invariantsStarterCreated: boolean;
  instructionsInstalled: boolean;
  skillsInstalled: boolean;
  mcpConfigUpdated?: boolean;
  gitignoreUpdated: boolean;
  engineReadiness: EngineReadinessEntry[];
  recommendedPrompt: string;
}

interface HarnessLayout {
  baseDir: string;
  instructionsFile: 'AGENTS.md' | 'CLAUDE.md';
  mcpConfigFile?: string;
  mcpRegistrationNote?: string;
}

const HARNESS_LAYOUTS: Record<AgentTarget, HarnessLayout> = {
  agents: { baseDir: '.agents', instructionsFile: 'AGENTS.md', mcpConfigFile: '.agents/mcp.json' },
  'claude-code': { baseDir: '.claude', instructionsFile: 'CLAUDE.md', mcpConfigFile: '.mcp.json' },
  codex: { baseDir: '.codex', instructionsFile: 'AGENTS.md', mcpConfigFile: '.codex/config.toml' },
  opencode: { baseDir: 'opencode', instructionsFile: 'AGENTS.md', mcpConfigFile: 'opencode.json' },
  antigravity: {
    baseDir: '.agents',
    instructionsFile: 'AGENTS.md',
    mcpRegistrationNote:
      "Antigravity has no workspace MCP config: register 'verity mcp' in ~/.gemini/antigravity/mcp_config.json (IDE) or ~/.gemini/antigravity-cli/mcp_config.json (CLI).",
  },
};

const STARTER_INVARIANTS = `# Optional repo-wide critical invariants (promoted from real incidents or reviews).
# Zero invariants are required to run \`verity verify\`.
invariants: []
# Example:
#   - id: INV-PRICE-SSOT
#     paths:
#       - "src/checkout/**"
#       - "frontend/src/pages/checkout/**"
#     rule: "Pricing and discount rules must remain single-source in backend PricingService."
#     severity: blocking
#     required_engines: ["septum", "strata"]
`;

const FIRST_RUN_RECOMMENDED_PROMPT =
  'Use the use-verity skill to run verity_verify on the current diff, inspect any cross-engine drift or clone warnings, verify affected UI routes with spector if listed in ui_plan, and summarize with verity_dossier.';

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
  const found = candidates.find(
    (candidate) =>
      existsSync(join(candidate, 'instructions.md')) &&
      existsSync(join(candidate, 'skills/use-verity/SKILL.md')),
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

/** Non-destructive zero-ceremony workspace initialization shared by CLI and library callers. */
export async function initializeWorkspace(options: InitOptions = {}): Promise<InitResult> {
  const agent = options.agent ?? 'agents';
  if (!SUPPORTED_AGENTS.includes(agent)) {
    throw new AdapterInputError(`Unsupported agent '${agent}'. Choose: ${SUPPORTED_AGENTS.join(', ')}.`);
  }
  const layout = HARNESS_LAYOUTS[agent];
  const skillDirectory = `${layout.baseDir}/skills/use-verity`;
  const rootDir = resolve(options.cwd || process.cwd());
  assertNoSymlink(rootDir);
  if (!lstatSync(rootDir).isDirectory()) throw new Error(`Initialization target is not a directory: ${rootDir}`);
  const templatesDir = templatesDirectory();

  const verityDir = join(rootDir, '.verity');
  const verityDirCreated = ensureDirectory(verityDir);
  const invariantsTarget = join(verityDir, 'invariants.yml');
  assertNoSymlink(invariantsTarget);
  const invariantsStarterCreated = writeFileIfAbsent(invariantsTarget, STARTER_INVARIANTS);

  let instructionsInstalled = false;
  const instructionsTarget = join(rootDir, layout.instructionsFile);
  assertNoSymlink(instructionsTarget);
  const templateInstructions = readFileSync(join(templatesDir, 'instructions.md'), 'utf8');
  if (!existsSync(instructionsTarget)) {
    instructionsInstalled = writeFileIfAbsent(instructionsTarget, templateInstructions);
  } else {
    const existing = readFileSync(instructionsTarget, 'utf8');
    if (!existing.includes('# Verity Verification Workflow')) {
      appendFileSync(instructionsTarget, `${existing.endsWith('\n') ? '' : '\n'}\n---\n\n${templateInstructions}`, 'utf8');
      instructionsInstalled = true;
    }
  }

  const useVerityDir = join(rootDir, skillDirectory);
  ensureDirectory(useVerityDir);
  const useVerityTarget = join(useVerityDir, 'SKILL.md');
  assertNoSymlink(useVerityTarget);
  const skillsInstalled = writeFileIfAbsent(useVerityTarget, readFileSync(join(templatesDir, 'skills/use-verity/SKILL.md'), 'utf8'));

  const mcpConfigUpdated = layout.mcpConfigFile
    ? ensureVerityMcpConfig(rootDir, agent, layout.mcpConfigFile)
    : undefined;

  let gitignoreUpdated = false;
  const gitignorePath = join(rootDir, '.gitignore');
  assertNoSymlink(gitignorePath);
  const requiredIgnores = ['.verity/runs/', '.verity/locks/'];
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
      gitignoreUpdated = true;
    }
  } else {
    gitignoreUpdated = writeFileIfAbsent(gitignorePath, `${requiredIgnores.join('\n')}\n`);
  }

  const engineReadiness = inspectEngineReadiness({ workspaceRoot: rootDir });

  return {
    agent,
    skillDirectory,
    ...(layout.mcpConfigFile ? { mcpConfigPath: layout.mcpConfigFile, mcpConfigUpdated } : {}),
    ...(layout.mcpRegistrationNote ? { mcpRegistrationNote: layout.mcpRegistrationNote } : {}),
    verityDirCreated,
    invariantsStarterCreated,
    instructionsInstalled,
    skillsInstalled,
    gitignoreUpdated,
    engineReadiness,
    recommendedPrompt: FIRST_RUN_RECOMMENDED_PROMPT,
  };
}
