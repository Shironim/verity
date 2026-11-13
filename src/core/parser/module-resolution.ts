import { hasSymlinkSegment, isWithin, readBoundedWorkspaceFile } from '../workspace-files';
import { lstat } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const CANDIDATE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

export function moduleCandidates(target: string): string[] {
  const extension = extname(target).toLowerCase();
  if (!extension) {
    return [
      target,
      ...CANDIDATE_EXTENSIONS.map((ext) => `${target}${ext}`),
      ...CANDIDATE_EXTENSIONS.map((ext) => join(target, `index${ext}`)),
    ];
  }
  const substitutions: Record<string, string[]> = {
    '.js': ['.ts', '.tsx', '.js', '.jsx'],
    '.jsx': ['.tsx', '.jsx'],
    '.mjs': ['.mts', '.mjs'],
    '.cjs': ['.cts', '.cjs'],
  };
  const stem = target.slice(0, -extension.length);
  return (substitutions[extension] ?? [extension]).map((ext) => `${stem}${ext}`);
}

interface WorkspaceAliasConfig {
  config_paths: string[];
  baseDir?: string;
  paths: Array<{ prefix: string; suffix: string; targets: string[] }>;
  subpathImports: Array<{ prefix: string; suffix: string; targets: string[] }>;
}

function stripJsonc(text: string): string {
  let out = '';
  let inString = false;
  let escape = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += ch;
  }
  let cleaned = '';
  inString = false;
  escape = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (!inString && ch === ',' && /^\s*[}\]]/.test(out.slice(i + 1))) continue;
    cleaned += ch;
    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
  }
  return cleaned;
}

function parsePatternRule(pattern: string, targets: string[]): { prefix: string; suffix: string; targets: string[] } | null {
  if (!pattern || targets.length === 0) return null;
  const star = pattern.indexOf('*');
  if (star === -1) return { prefix: pattern, suffix: '', targets };
  if (pattern.indexOf('*', star + 1) !== -1) return null;
  return { prefix: pattern.slice(0, star), suffix: pattern.slice(star + 1), targets };
}

function extractTargetStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(extractTargetStrings);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.entries(record)
      .filter(([key]) => ['bun', 'typescript', 'import', 'default', 'node', 'require'].includes(key))
      .flatMap(([, nested]) => extractTargetStrings(nested));
  }
  return [];
}

async function readSafeWorkspaceJson(rootDir: string, relPath: string): Promise<Record<string, unknown> | null> {
  try {
    const abs = resolve(rootDir, relPath);
    if (!isWithin(rootDir, abs)) return null;
    if (await hasSymlinkSegment(rootDir, abs)) return null;
    const info = await lstat(abs);
    if (info.isSymbolicLink() || !info.isFile() || info.size > 512_000) return null;
    const raw = (await readBoundedWorkspaceFile(abs, rootDir, 512_000)).toString('utf8');
    const parsed = JSON.parse(stripJsonc(raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export async function loadWorkspaceAliases(rootDir: string): Promise<WorkspaceAliasConfig> {
  const config: WorkspaceAliasConfig = { paths: [], subpathImports: [], config_paths: [] };
  const tsconfig = await readSafeWorkspaceJson(rootDir, 'tsconfig.json');
  let compilerOptions: Record<string, unknown> | undefined;
  let configDir = rootDir;
  let pathsDir = rootDir;

  if (tsconfig) {
    config.config_paths.push('tsconfig.json');
    if (typeof tsconfig.extends === 'string' && tsconfig.extends.startsWith('.')) {
      const parentPath = extname(tsconfig.extends) ? tsconfig.extends : `${tsconfig.extends}.json`;
      const parent = await readSafeWorkspaceJson(rootDir, parentPath);
      if (parent) config.config_paths.push(parentPath);
      if (parent?.compilerOptions && typeof parent.compilerOptions === 'object') {
        compilerOptions = { ...(parent.compilerOptions as Record<string, unknown>) };
        configDir = dirname(resolve(rootDir, parentPath));
        pathsDir = configDir;
      }
    }
    if (tsconfig.compilerOptions && typeof tsconfig.compilerOptions === 'object') {
      compilerOptions = { ...(compilerOptions ?? {}), ...(tsconfig.compilerOptions as Record<string, unknown>) };
      const child = tsconfig.compilerOptions as Record<string, unknown>;
      if (typeof child.baseUrl === 'string') configDir = rootDir;
      if (child.paths !== undefined) pathsDir = rootDir;
    }
  }

  if (compilerOptions) {
    const rawBaseUrl = typeof compilerOptions.baseUrl === 'string' ? compilerOptions.baseUrl : '.';
    const baseAbs = resolve(typeof compilerOptions.baseUrl === 'string' ? configDir : pathsDir, rawBaseUrl);
    if (isWithin(rootDir, baseAbs)) {
      if (typeof compilerOptions.baseUrl === 'string') config.baseDir = baseAbs;
      if (compilerOptions.paths && typeof compilerOptions.paths === 'object' && !Array.isArray(compilerOptions.paths)) {
        for (const [pattern, rawTargets] of Object.entries(compilerOptions.paths as Record<string, unknown>)) {
          if (!Array.isArray(rawTargets)) continue;
          const targets = rawTargets
            .filter((item): item is string => typeof item === 'string')
            .map((target) => resolve(baseAbs, target))
            .filter((resolvedTarget) => isWithin(rootDir, resolvedTarget));
          const rule = parsePatternRule(pattern, targets);
          if (rule) config.paths.push(rule);
        }
      }
    }
  }

  const pkg = await readSafeWorkspaceJson(rootDir, 'package.json');
  if (pkg) config.config_paths.push('package.json');
  if (pkg?.imports && typeof pkg.imports === 'object' && !Array.isArray(pkg.imports)) {
    for (const [pattern, rawTargets] of Object.entries(pkg.imports as Record<string, unknown>)) {
      const targets = extractTargetStrings(rawTargets)
        .filter((item) => item.startsWith('.'))
        .map((target) => resolve(rootDir, target))
        .filter((resolvedTarget) => isWithin(rootDir, resolvedTarget));
      const rule = parsePatternRule(pattern, targets);
      if (rule) config.subpathImports.push(rule);
    }
  }

  return config;
}

function matchAliasTargets(specifier: string, rules: WorkspaceAliasConfig['paths']): string[] {
  const results: string[] = [];
  for (const rule of rules) {
    if (rule.suffix === '' && !rule.targets.some((target) => target.includes('*'))) {
      if (specifier === rule.prefix) results.push(...rule.targets);
      continue;
    }
    if (specifier.startsWith(rule.prefix) && specifier.endsWith(rule.suffix) && specifier.length >= rule.prefix.length + rule.suffix.length) {
      const capture = specifier.slice(rule.prefix.length, specifier.length - rule.suffix.length);
      for (const target of rule.targets) {
        results.push(target.replace('*', capture));
      }
    }
  }
  return results;
}

export function importTargetBases(rootDir: string, currentAbs: string, specifier: string, aliases: WorkspaceAliasConfig): string[] {
  if (specifier.startsWith('.')) {
    return [resolve(dirname(currentAbs), specifier)];
  }
  const bases: string[] = [];
  if (specifier.startsWith('#')) {
    bases.push(...matchAliasTargets(specifier, aliases.subpathImports));
  }
  bases.push(...matchAliasTargets(specifier, aliases.paths));
  if (aliases.baseDir && !specifier.startsWith('#')) {
    bases.push(resolve(aliases.baseDir, specifier));
  }
  return bases.filter((base) => {
    if (!isWithin(rootDir, base)) return false;
    const rel = relative(rootDir, base).split(sep);
    return !rel.includes('node_modules');
  });
}

