import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { AdapterInputError } from './adapter-error';
import { inspectEngineReadiness, type EngineReadinessEntry } from './engine-readiness';
import { scaffoldVerityHooks, type GitHookStatus } from './hooks/scaffold';

export const SUPPORTED_AGENTS = ['antigravity', 'claude-code', 'codex', 'opencode'] as const;
export type AgentTarget = typeof SUPPORTED_AGENTS[number];

export interface InitOptions {
  cwd?: string;
  agent?: AgentTarget;
  agents?: AgentTarget[];
  force?: boolean;
}

export interface InitResult {
  agent: AgentTarget;
  agents: AgentTarget[];
  skillDirectory: string;
  skillDirectories: string[];
  mcpConfigPath?: string;
  mcpConfigPaths: string[];
  mcpRegistrationNote?: string;
  verityDirCreated: boolean;
  invariantsStarterCreated: boolean;
  configStarterCreated?: boolean;
  instructionsInstalled: boolean;
  skillsInstalled: boolean;
  mcpConfigUpdated?: boolean;
  hookPaths?: string[];
  gitHookStatus?: GitHookStatus;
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
  'claude-code': { baseDir: '.claude', instructionsFile: 'CLAUDE.md', mcpConfigFile: '.mcp.json' },
  codex: { baseDir: '.codex', instructionsFile: 'AGENTS.md', mcpConfigFile: '.codex/config.toml' },
  opencode: { baseDir: '.opencode', instructionsFile: 'AGENTS.md', mcpConfigFile: 'opencode.json' },
  antigravity: {
    baseDir: '.agents',
    instructionsFile: 'AGENTS.md',
    mcpRegistrationNote:
      "Antigravity has no workspace MCP config: register 'verity mcp' in ~/.gemini/antigravity/mcp_config.json (IDE) or ~/.gemini/antigravity-cli/mcp_config.json (CLI).",
  },
};

const STARTER_INVARIANTS = `# Optional repo-wide critical invariants (promoted from real incidents or reviews).
# Zero invariants are required to run \`verity verify\`.
exempt_paths:
  - "**/*.md"
  - "docs/**"

invariants: []
# Example:
#   - id: INV-API-SYNC
#     paths:
#       - "src/routes/**"
#     co_change_paths:
#       - "openapi.yml"
#     rule: "API route changes must update openapi.yml or include a justified waiver."
#     severity: blocking
#     required_engines: ["septum", "openapi"]
#     require_checks: ["typecheck"]
#     require_spector: false

auto_waivers: []
# Example (rule-based auto-waiver for known-safe framework patterns):
#   - id: WAIVE-NUXT-KNOWN-SAFE
#     finding_id: "septum:unknown:resolution"
#     engine: "septum"
#     detail_pattern: "tsconfig_paths"
#     paths: ["web/**"]
#     reason: "Nuxt generated aliases are verified by nuxt typecheck."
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

declare const VERITY_EMBEDDED_INSTRUCTIONS_MD: string | undefined;
declare const VERITY_EMBEDDED_SKILL_MD: string | undefined;

function tryTemplatesDirectory(): string | null {
  const candidates = [
    resolve(import.meta.dir, '../../templates'),
    resolve(import.meta.dir, '../templates'),
    resolve(import.meta.dir, '../../../templates'),
  ];
  return (
    candidates.find(
      (candidate) =>
        existsSync(join(candidate, 'instructions.md')) &&
        existsSync(join(candidate, 'skills/use-verity/SKILL.md')),
    ) ?? null
  );
}

function loadInitTemplates(): { instructions: string; skill: string } {
  const diskDir = tryTemplatesDirectory();
  if (diskDir) {
    return {
      instructions: readFileSync(join(diskDir, 'instructions.md'), 'utf8'),
      skill: readFileSync(join(diskDir, 'skills/use-verity/SKILL.md'), 'utf8'),
    };
  }
  if (
    typeof VERITY_EMBEDDED_INSTRUCTIONS_MD === 'string' &&
    typeof VERITY_EMBEDDED_SKILL_MD === 'string'
  ) {
    return {
      instructions: VERITY_EMBEDDED_INSTRUCTIONS_MD,
      skill: VERITY_EMBEDDED_SKILL_MD,
    };
  }
  throw new Error('Verity templates are missing from the package.');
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
interface StarterCheckEntry {
  id: string;
  kind: 'typecheck' | 'test' | 'build';
  required: boolean;
  command: string[];
  cwd?: string;
}

const STARTER_CHECK_SUBDIRS = ['web', 'app', 'frontend', 'backend', 'api', 'server', 'client'] as const;
const MAX_STARTER_CHECKS = 16;

function detectPackageRunner(dir: string, rootDir: string): 'bun' | 'pnpm' | 'yarn' | 'npm' {
  for (const base of [dir, rootDir]) {
    if (existsSync(join(base, 'bun.lock')) || existsSync(join(base, 'bun.lockb'))) return 'bun';
    if (existsSync(join(base, 'pnpm-lock.yaml'))) return 'pnpm';
    if (existsSync(join(base, 'yarn.lock'))) return 'yarn';
  }
  return 'npm';
}

function readScriptsFromPackageJson(dir: string): Record<string, unknown> | null {
  const pkgPath = join(dir, 'package.json');
  try {
    if (!existsSync(pkgPath) || lstatSync(pkgPath).isSymbolicLink() || !lstatSync(pkgPath).isFile()) {
      return null;
    }
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: unknown };
    if (!parsed || typeof parsed !== 'object' || !parsed.scripts || typeof parsed.scripts !== 'object' || Array.isArray(parsed.scripts)) {
      return null;
    }
    return parsed.scripts as Record<string, unknown>;
  } catch {
    return null;
  }
}

function detectStarterChecks(rootDir: string): StarterCheckEntry[] {
  const candidates: Array<{ script: string; kind: StarterCheckEntry['kind']; required: boolean }> = [
    { script: 'typecheck', kind: 'typecheck', required: true },
    { script: 'test', kind: 'test', required: true },
    { script: 'build', kind: 'build', required: false },
  ];
  const detected: StarterCheckEntry[] = [];
  const seenIds = new Set<string>();

  const collectFromDir = (dir: string, relSubdir?: string): void => {
    const scripts = readScriptsFromPackageJson(dir);
    if (!scripts) return;
    const runner = detectPackageRunner(dir, rootDir);
    for (const c of candidates) {
      if (detected.length >= MAX_STARTER_CHECKS) break;
      if (typeof scripts[c.script] === 'string' && (scripts[c.script] as string).trim()) {
        const id = relSubdir ? `${relSubdir}-${c.script}` : c.script;
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        detected.push({
          id,
          kind: c.kind,
          required: c.required,
          command: [runner, 'run', c.script],
          ...(relSubdir ? { cwd: relSubdir } : {}),
        });
      }
    }
  };

  collectFromDir(rootDir);

  for (const subdir of STARTER_CHECK_SUBDIRS) {
    if (detected.length >= MAX_STARTER_CHECKS) break;
    const subPath = join(rootDir, subdir);
    try {
      if (!existsSync(subPath) || lstatSync(subPath).isSymbolicLink() || !lstatSync(subPath).isDirectory()) {
        continue;
      }
    } catch {
      continue;
    }
    collectFromDir(subPath, subdir);
  }

  return detected;
}

function writeManagedSkillFile(targetPath: string, content: string, force: boolean): boolean {
  if (!existsSync(targetPath)) {
    return writeFileIfAbsent(targetPath, content);
  }
  const existing = readFileSync(targetPath, 'utf8');
  if (existing === content) return false;
  const isManaged =
    existing.includes('<!-- managed-marker: verity-skill') ||
    existing.includes('# Using Verity (Diff-First Verification Loop)');
  if (!isManaged && !force) return false;
  writeFileSync(targetPath, content, 'utf8');
  return true;
}

export async function initializeWorkspace(options: InitOptions = {}): Promise<InitResult> {
  const force = Boolean(options.force);
  const requestedAgents = options.agents && options.agents.length > 0
    ? options.agents
    : [options.agent ?? 'antigravity'];
  const selectedAgents: AgentTarget[] = [];
  for (const candidate of requestedAgents) {
    if (!SUPPORTED_AGENTS.includes(candidate)) {
      throw new AdapterInputError(`Unsupported agent '${candidate}'. Choose: ${SUPPORTED_AGENTS.join(', ')}.`);
    }
    if (!selectedAgents.includes(candidate)) selectedAgents.push(candidate);
  }
  const primaryAgent = selectedAgents[0]!;
  const rootDir = resolve(options.cwd || process.cwd());
  assertNoSymlink(rootDir);
  if (!lstatSync(rootDir).isDirectory()) throw new Error(`Initialization target is not a directory: ${rootDir}`);
  const loadedTemplates = loadInitTemplates();

  const verityDir = join(rootDir, '.verity');
  const verityDirCreated = ensureDirectory(verityDir);
  const invariantsTarget = join(verityDir, 'invariants.yml');
  assertNoSymlink(invariantsTarget);
  const invariantsStarterCreated = writeFileIfAbsent(invariantsTarget, STARTER_INVARIANTS);

  let configStarterCreated = false;
  const configTarget = join(verityDir, 'config.json');
  assertNoSymlink(configTarget);
  if (!existsSync(configTarget)) {
    const detectedChecks = detectStarterChecks(rootDir);
    if (detectedChecks.length > 0) {
      configStarterCreated = writeFileIfAbsent(
        configTarget,
        `${JSON.stringify({ checks: detectedChecks }, null, 2)}\n`,
      );
    }
  }

  const templateInstructions = loadedTemplates.instructions;
  const skillTemplateContent = loadedTemplates.skill;
  const touchedInstructionFiles = new Set<string>();
  const skillDirectories: string[] = [];
  const mcpConfigPaths: string[] = [];
  let instructionsInstalled = false;
  let skillsInstalled = false;
  let mcpConfigUpdated = false;
  let hasAnyMcpConfigFile = false;
  let mcpRegistrationNote: string | undefined;

  for (const agent of selectedAgents) {
    const layout = HARNESS_LAYOUTS[agent];
    const skillDir = `${layout.baseDir}/skills/use-verity`;
    if (!skillDirectories.includes(skillDir)) {
      skillDirectories.push(skillDir);
    }

    if (!touchedInstructionFiles.has(layout.instructionsFile)) {
      touchedInstructionFiles.add(layout.instructionsFile);
      const instructionsTarget = join(rootDir, layout.instructionsFile);
      assertNoSymlink(instructionsTarget);
      if (!existsSync(instructionsTarget)) {
        if (writeFileIfAbsent(instructionsTarget, templateInstructions)) {
          instructionsInstalled = true;
        }
      } else {
        const existing = readFileSync(instructionsTarget, 'utf8');
        if (!existing.includes('# Verity Verification Workflow')) {
          appendFileSync(instructionsTarget, `${existing.endsWith('\n') ? '' : '\n'}\n---\n\n${templateInstructions}`, 'utf8');
          instructionsInstalled = true;
        }
      }
    }

    if (agent === 'opencode') {
      const legacySkillFile = join(rootDir, 'opencode', 'skills', 'use-verity', 'SKILL.md');
      if (existsSync(legacySkillFile) && !lstatSync(legacySkillFile).isSymbolicLink()) {
        try {
          const legacyText = readFileSync(legacySkillFile, 'utf8');
          if (legacyText.includes('use-verity')) {
            const { rmSync } = await import('node:fs');
            rmSync(join(rootDir, 'opencode', 'skills', 'use-verity'), { recursive: true, force: true });
          }
        } catch {
          // Best-effort cleanup
        }
      }
    }

    const useVerityDir = join(rootDir, skillDir);
    ensureDirectory(useVerityDir);
    const useVerityTarget = join(useVerityDir, 'SKILL.md');
    assertNoSymlink(useVerityTarget);
    if (writeManagedSkillFile(useVerityTarget, skillTemplateContent, force)) {
      skillsInstalled = true;
    }

    if (layout.mcpConfigFile) {
      hasAnyMcpConfigFile = true;
      if (!mcpConfigPaths.includes(layout.mcpConfigFile)) {
        mcpConfigPaths.push(layout.mcpConfigFile);
      }
      if (ensureVerityMcpConfig(rootDir, agent, layout.mcpConfigFile)) {
        mcpConfigUpdated = true;
      }
    }
    if (layout.mcpRegistrationNote) {
      mcpRegistrationNote = layout.mcpRegistrationNote;
    }
  }

  const skillDirectory = skillDirectories[0]!;
  const mcpConfigPath = mcpConfigPaths[0];

  let gitignoreUpdated = false;
  const gitignorePath = join(rootDir, '.gitignore');
  assertNoSymlink(gitignorePath);
  const requiredIgnores = ['.verity/runs/', '.verity/locks/', '.verity/verity.log*'];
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

  const hooksResult = scaffoldVerityHooks(rootDir, selectedAgents);
  const engineReadiness = inspectEngineReadiness({ workspaceRoot: rootDir });

  return {
    agent: primaryAgent,
    agents: selectedAgents,
    skillDirectory,
    skillDirectories,
    ...(mcpConfigPath ? { mcpConfigPath } : {}),
    mcpConfigPaths,
    ...(mcpRegistrationNote ? { mcpRegistrationNote } : {}),
    verityDirCreated,
    invariantsStarterCreated,
    configStarterCreated,
    instructionsInstalled,
    skillsInstalled,
    ...(hasAnyMcpConfigFile ? { mcpConfigUpdated } : {}),
    ...(hooksResult.configuredPaths.length > 0 ? { hookPaths: hooksResult.configuredPaths } : {}),
    gitHookStatus: hooksResult.gitHookStatus,
    gitignoreUpdated,
    engineReadiness,
    recommendedPrompt: FIRST_RUN_RECOMMENDED_PROMPT,
  };
}
