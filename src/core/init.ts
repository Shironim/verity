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
  contractsDirectoryCreated: boolean;
  featureTemplateCreated: boolean;
  domainTemplateCreated: boolean;
  instructionsInstalled: boolean;
  skillsInstalled: boolean;
  gitignoreUpdated: boolean;
}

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
    existsSync(join(candidate, 'skills/feature-contract/assets/domain-template.md'))
  );
  if (!found) throw new Error('Verity templates are missing from the package.');
  return found;
}

/** Core-owned, non-destructive workspace initialization shared by CLI and MCP adapters. */
export async function initializeWorkspace(options: InitOptions = {}): Promise<InitResult> {
  const agent = options.agent ?? 'agents';
  if (!SUPPORTED_AGENTS.includes(agent)) throw new AdapterInputError(`Unsupported agent '${agent}'. Choose: ${SUPPORTED_AGENTS.join(', ')}.`);
  const skillDirectory = agent === 'claude-code' ? '.claude/skills/feature-contract' : '.agents/skills/feature-contract';
  const rootDir = resolve(options.cwd || process.cwd());
  assertNoSymlink(rootDir);
  if (!lstatSync(rootDir).isDirectory()) throw new Error(`Initialization target is not a directory: ${rootDir}`);
  const templatesDir = templatesDirectory();
  const result: InitResult = {
    agent,
    skillDirectory,
    contractsDirectoryCreated: false,
    featureTemplateCreated: false,
    domainTemplateCreated: false,
    instructionsInstalled: false,
    skillsInstalled: false,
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

  const instructionsTarget = join(rootDir, agent === 'claude-code' ? 'CLAUDE.md' : 'AGENTS.md');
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
  }

  const gitignorePath = join(rootDir, '.gitignore');
  assertNoSymlink(gitignorePath);
  const requiredIgnores = ['.verity/runs/'];
  if (existsSync(gitignorePath)) {
    const content = readFileSync(gitignorePath, 'utf8');
    const lines = content.split('\n');
    const missing = requiredIgnores.filter((rule) => !lines.some((line) => line.trim() === rule || line.trim() === rule.replace(/\/$/, '')));
    if (missing.length > 0) {
      const separator = content.endsWith('\n') || content.length === 0 ? '' : '\n';
      writeFileSync(gitignorePath, `${content}${separator}${missing.join('\n')}\n`, 'utf8');
      result.gitignoreUpdated = true;
    }
  } else {
    result.gitignoreUpdated = writeFileIfAbsent(gitignorePath, `${requiredIgnores.join('\n')}\n`);
  }
  return result;
}
