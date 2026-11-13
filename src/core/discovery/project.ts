import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { readContractCatalog, type ContractCatalog } from '../contracts/catalog';
import { analyzeSource } from '../parser/tree-sitter';
import {
  isExcludedRelativePath,
  isIgnoredByScopes,
  loadDirectoryIgnoreScope,
  type GitIgnoreScope,
} from './ignore';
import type {
  DiscoveredDocument,
  DiscoveredPackage,
  DocumentationComparison,
  DiscoveryDiagnostic,
  EnvironmentRequirement,
  ProjectCandidate,
  ProjectDiscoveryOptions,
  ProjectDiscoveryReport,
} from './types';

interface FileRecord { absolute: string; path: string; size: number; }

const MANIFESTS = ['package.json', 'pyproject.toml', 'requirements.txt', 'go.mod', 'Cargo.toml', 'composer.json', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'Gemfile', 'Package.swift'];
const SOURCE_LANGUAGES: Record<string, string> = {
  '.ts': 'TypeScript', '.tsx': 'TypeScript', '.mts': 'TypeScript', '.cts': 'TypeScript',
  '.js': 'JavaScript', '.jsx': 'JavaScript', '.mjs': 'JavaScript', '.cjs': 'JavaScript',
  '.py': 'Python', '.go': 'Go', '.rs': 'Rust', '.php': 'PHP', '.java': 'Java', '.cs': 'C#',
  '.rb': 'Ruby', '.kt': 'Kotlin', '.swift': 'Swift',
};
const PARTIAL_SOURCE_EXTENSIONS = new Set(['.vue', '.svelte', '.astro', '.scala', '.dart', '.ex', '.exs', '.clj', '.cljs', '.m', '.mm']);
const DOCUMENT_TECH: Record<string, RegExp> = {
  PostgreSQL: /\b(postgres(?:ql)?|pg)\b/i,
  MySQL: /\bmysql\b/i,
  SQLite: /\bsqlite\b/i,
  Redis: /\bredis\b/i,
  MongoDB: /\bmongodb\b/i,
  Docker: /\bdocker(?:\s+compose)?\b/i,
};

function within(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function relativePath(root: string, absolute: string): string {
  return relative(root, absolute).split(sep).join('/') || '.';
}

function matchesGlob(targetPath: string, pattern: string): boolean {
  const p = targetPath.split(sep).join('/');
  const pat = pattern.split(sep).join('/');
  const regexStr = pat
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '§§GLOBSTAR§§')
    .replace(/\*/g, '[^/]*')
    .replace(/§§GLOBSTAR§§/g, '.*')
    .replace(/\?/g, '[^/]');
  return new RegExp(`^${regexStr}(?:/.*)?$|^${regexStr}$`).test(p);
}

function isPatternMatch(targetPath: string, patterns: string[], isDirectory: boolean): boolean {
  for (const pattern of patterns) {
    if (matchesGlob(targetPath, pattern)) return true;
    if (isDirectory) {
      const stripped = pattern.replace(/\/\*\*?$/, '');
      if (stripped === targetPath || matchesGlob(targetPath, stripped)) return true;
    }
  }
  return false;
}

function positiveOption(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(`Discovery limit must be a positive integer no greater than ${max}.`);
  return value;
}

async function inventory(
  root: string,
  maxFiles: number,
  diagnostics: DiscoveryDiagnostic[],
  ignorePatterns: string[] = [],
  respectGitignore = true,
) {
  const files: FileRecord[] = [];
  const excludedDirectories: string[] = [];
  let truncated = false;
  const visit = async (directory: string, scopes: GitIgnoreScope[]): Promise<void> => {
    const dirRel = relativePath(root, directory);
    let nextScopes = scopes;
    if (respectGitignore) {
      const localScope = await loadDirectoryIgnoreScope(directory, dirRel);
      if (localScope) nextScopes = [...scopes, localScope];
    }
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      diagnostics.push({ code: 'UNREADABLE', path: dirRel, message: error instanceof Error ? error.message : String(error) });
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const entryRelPath = relativePath(root, resolve(directory, entry.name));
      if (entry.isSymbolicLink()) {
        diagnostics.push({ code: 'SYMLINK_EXCLUDED', path: entryRelPath, message: 'Symbolic links are excluded from project discovery.' });
        continue;
      }
      if (entry.isDirectory()) {
        if (
          isExcludedRelativePath(entryRelPath, true)
          || isPatternMatch(entryRelPath, ignorePatterns, true)
          || (respectGitignore && isIgnoredByScopes(entryRelPath, true, nextScopes))
        ) {
          excludedDirectories.push(entryRelPath);
          continue;
        }
        await visit(resolve(directory, entry.name), nextScopes);
        if (truncated) return;
        continue;
      }
      if (!entry.isFile()) continue;
      if (
        isExcludedRelativePath(entryRelPath, false)
        || isPatternMatch(entryRelPath, ignorePatterns, false)
        || (respectGitignore && isIgnoredByScopes(entryRelPath, false, nextScopes))
      ) {
        continue;
      }
      if (files.length >= maxFiles) {
        truncated = true;
        diagnostics.push({ code: 'FILE_LIMIT_REACHED', path: dirRel, message: `Inventory stopped at the configured ${maxFiles}-file limit.` });
        return;
      }
      const absolute = resolve(directory, entry.name);
      try {
        const info = await stat(absolute);
        files.push({ absolute, path: entryRelPath, size: info.size });
      } catch (error) {
        diagnostics.push({ code: 'UNREADABLE', path: entryRelPath, message: error instanceof Error ? error.message : String(error) });
      }
    }
  };
  await visit(root, []);
  return { files, excludedDirectories, truncated };
}

async function readBounded(file: FileRecord, maxBytes: number, diagnostics: DiscoveryDiagnostic[]): Promise<string | null> {
  if (file.size > maxBytes) {
    diagnostics.push({ code: 'FILE_TOO_LARGE', path: file.path, message: `File exceeds the ${maxBytes}-byte discovery read limit.` });
    return null;
  }
  try {
    const actual = await realpath(file.absolute);
    if (!within(resolve(file.absolute, '..'), actual)) {
      diagnostics.push({ code: 'SYMLINK_EXCLUDED', path: file.path, message: 'Resolved file escapes its containing directory and was excluded.' });
      return null;
    }
    return await readFile(actual, 'utf8');
  } catch (error) {
    diagnostics.push({ code: 'UNREADABLE', path: file.path, message: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

function packageDependencies(manifest: Record<string, unknown>): Set<string> {
  const result = new Set<string>();
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    const value = manifest[field];
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const key of Object.keys(value)) result.add(key.toLowerCase());
    }
  }
  return result;
}

function packageScripts(manifest: Record<string, unknown>): Record<string, string> {
  const scripts = manifest.scripts;
  if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) return {};
  return Object.fromEntries(Object.entries(scripts)
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    .map(([name, script]) => [name, redactSensitive(script)]));
}

function redactSensitive(value: string): string {
  return value
    .replace(/\b((?:[A-Z0-9_]*(?:PASSWORD|SECRET|TOKEN|API_KEY|PRIVATE_KEY|DATABASE_URL|REDIS_URL)[A-Z0-9_]*)\s*[:=]\s*)[^\s,;]+/gi, '$1<redacted>')
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1<redacted>@');
}

function detectRunners(scripts: Record<string, string>, text: string): string[] {
  const all = `${Object.values(scripts).join('\n')}\n${text}`.toLowerCase();
  const runners = new Set<string>();
  if (/\bbun\s+(test|run test)|bun\.test/.test(all)) runners.add('Bun');
  if (/\bvitest\b/.test(all)) runners.add('Vitest');
  if (/\bjest\b/.test(all)) runners.add('Jest');
  if (/\bplaywright\b/.test(all)) runners.add('Playwright');
  if (/\bcypress\b/.test(all)) runners.add('Cypress');
  if (/\bpytest\b/.test(all)) runners.add('pytest');
  if (/\bgo test\b/.test(all)) runners.add('Go test');
  if (/\bcargo test\b/.test(all)) runners.add('Cargo test');
  if (/\bmvnw?\s+(test|verify)\b/.test(all)) runners.add('Maven');
  if (/\bgradle(w)?\s+(test|check)\b/.test(all)) runners.add('Gradle');
  return [...runners].sort();
}

function detectFrameworks(dependencies: Set<string>, manifestText: string): string[] {
  const frameworks = new Set<string>();
  const has = (...names: string[]) => names.some((name) => dependencies.has(name));
  if (has('react', 'react-dom', 'next')) frameworks.add(has('next') ? 'Next.js' : 'React');
  if (has('vue', 'nuxt')) frameworks.add(has('nuxt') ? 'Nuxt' : 'Vue');
  if (has('@angular/core')) frameworks.add('Angular');
  if (has('@nestjs/core')) frameworks.add('NestJS');
  if (has('express')) frameworks.add('Express');
  if (has('fastify')) frameworks.add('Fastify');
  if (has('svelte', '@sveltejs/kit')) frameworks.add(has('@sveltejs/kit') ? 'SvelteKit' : 'Svelte');
  if (/\b(laravel|symfony)\b/i.test(manifestText)) frameworks.add(/\blaravel\b/i.test(manifestText) ? 'Laravel' : 'Symfony');
  if (/\bdjango\b/i.test(manifestText)) frameworks.add('Django');
  if (/\bfastapi\b/i.test(manifestText)) frameworks.add('FastAPI');
  return [...frameworks].sort();
}

function manifestEntryPaths(manifest: Record<string, unknown>, manifestDir: string, files: FileRecord[]): Array<{ path: string; evidence: string }> {
  const candidates: Array<{ raw: string; evidence: string }> = [];
  for (const key of ['main', 'module', 'types']) if (typeof manifest[key] === 'string') candidates.push({ raw: manifest[key] as string, evidence: `package.json ${key}` });
  if (typeof manifest.bin === 'string') candidates.push({ raw: manifest.bin, evidence: 'package.json bin' });
  if (manifest.bin && typeof manifest.bin === 'object' && !Array.isArray(manifest.bin)) {
    for (const value of Object.values(manifest.bin)) if (typeof value === 'string') candidates.push({ raw: value, evidence: 'package.json bin' });
  }
  if (manifest.exports && typeof manifest.exports === 'object') {
    const inspectExport = (value: unknown): void => {
      if (typeof value === 'string' && /\.(?:[cm]?[jt]sx?)$/.test(value)) candidates.push({ raw: value, evidence: 'package.json exports' });
      else if (value && typeof value === 'object') Object.values(value).forEach(inspectExport);
    };
    inspectExport(manifest.exports);
  }
  for (const file of files) {
    if (/^(?:src\/)?(?:main|index|app)\.[cm]?[jt]sx?$/.test(file.path.slice(manifestDir.length ? manifestDir.length + 1 : 0))) {
      candidates.push({ raw: file.path.slice(manifestDir.length ? manifestDir.length + 1 : 0), evidence: 'conventional source entry point' });
    }
  }
  const unique = new Map<string, { path: string; evidence: string }>();
  for (const candidate of candidates) {
    const normalized = resolve('/', manifestDir, candidate.raw).slice(1).replaceAll('\\', '/');
    if (files.some((file) => file.path === normalized)) unique.set(normalized, { path: normalized, evidence: candidate.evidence });
  }
  return [...unique.values()].sort((a, b) => a.path.localeCompare(b.path));
}

function inferredStack(manifestKind: string | null, dependencies: Set<string>, text: string): { languages: string[]; frameworks: string[]; runners: string[] } {
  const languages = new Set<string>();
  const frameworks = new Set(detectFrameworks(dependencies, text));
  const lower = text.toLowerCase();
  if (manifestKind === 'package.json') { languages.add('JavaScript'); if (dependencies.has('typescript') || /\.tsx?\b/.test(text)) languages.add('TypeScript'); }
  if (['pyproject.toml', 'requirements.txt'].includes(manifestKind ?? '')) languages.add('Python');
  if (manifestKind === 'go.mod') languages.add('Go');
  if (manifestKind === 'Cargo.toml') languages.add('Rust');
  if (manifestKind === 'composer.json') languages.add('PHP');
  if (manifestKind === 'pom.xml' || manifestKind === 'build.gradle') languages.add('Java');
  if (manifestKind === 'csproj') languages.add('C#');
  if (manifestKind === 'Gemfile') languages.add('Ruby');
  if (manifestKind === 'Package.swift') languages.add('Swift');
  if (/\b(laravel|symfony)\b/.test(lower)) frameworks.add(/\blaravel\b/.test(lower) ? 'Laravel' : 'Symfony');
  if (/\bdjango\b/.test(lower)) frameworks.add('Django');
  if (/\bfastapi\b/.test(lower)) frameworks.add('FastAPI');
  if (/microsoft\.aspnetcore|<frameworkreference[^>]+aspnetcore/i.test(text)) frameworks.add('ASP.NET Core');
  if (/\brails\b/.test(lower)) frameworks.add('Ruby on Rails');
  const scripts = manifestKind === 'package.json' ? packageScripts(JSON.parse(text) as Record<string, unknown>) : {};
  return { languages: [...languages].sort(), frameworks: [...frameworks].sort(), runners: detectRunners(scripts, text) };
}

function documentKind(path: string): DiscoveredDocument['kind'] {
  const name = path.split('/').at(-1)?.toLowerCase() ?? '';
  if (/^readme(?:\.|$)/.test(name)) return 'readme';
  if (/(architecture|arch|topology|design)/.test(name)) return 'architecture';
  if (/(deploy|hosting|infrastructure|operations|runbook)/.test(name)) return 'deployment';
  return 'other';
}

function requirementMatches(text: string): Array<{ kind: string; evidence: string }> {
  const requirements: Array<{ kind: string; pattern: RegExp }> = [
    { kind: 'database', pattern: /\b(database|postgres(?:ql)?|mysql|mariadb|sqlite|mongodb)\b/i },
    { kind: 'cache_or_queue', pattern: /\b(redis|rabbitmq|kafka|queue|cache)\b/i },
    { kind: 'container_or_service', pattern: /\b(docker(?:\s+compose)?|service container|testcontainer)\b/i },
    { kind: 'test_fixture', pattern: /\b(fixture|fixtures|seed data|test data|test database)\b/i },
    { kind: 'environment_variable', pattern: /\b(?:DATABASE_URL|DB_HOST|REDIS_URL|AWS_[A-Z0-9_]+|STRIPE_[A-Z0-9_]+)\b/ },
  ];
  const found = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    let normalized = redactSensitive(line.trim().replace(/^\s*(?:#|\*|[-*]\s*)/, ''));
    if (!normalized) continue;
    const envAssignment = normalized.match(/^([A-Z][A-Z0-9_]{1,80})\s*=/);
    if (envAssignment) normalized = `${envAssignment[1]}=<value omitted>`;
    for (const requirement of requirements) if (!found.has(requirement.kind) && requirement.pattern.test(normalized)) {
      found.set(requirement.kind, normalized.slice(0, 200));
    }
  }
  return [...found].map(([kind, evidence]) => ({ kind, evidence }));
}

function packageManifestKind(path: string): DiscoveredPackage['manifest_kind'] | undefined {
  const name = path.split('/').at(-1);
  if (/\.csproj$/i.test(name ?? '')) return 'csproj';
  if (name === 'build.gradle.kts') return 'build.gradle';
  return MANIFESTS.includes(name ?? '') ? name as DiscoveredPackage['manifest_kind'] : undefined;
}

export async function discoverProject(rootDir: string, options: ProjectDiscoveryOptions = {}, catalogContext?: ContractCatalog): Promise<ProjectDiscoveryReport> {
  let root: string;
  try { root = await realpath(rootDir); }
  catch (error) { throw new Error(`Project discovery root cannot be resolved: ${error instanceof Error ? error.message : String(error)}`); }
  const maxFiles = positiveOption(options.max_files, 10_000, 100_000);
  const maxFileBytes = positiveOption(options.max_file_bytes, 1_000_000, 10_000_000);
  const maxDocumentBytes = positiveOption(options.max_document_bytes, 64_000, 1_000_000);
  const diagnostics: DiscoveryDiagnostic[] = [];

  const configPath = resolve(root, '.verity/config.json');
  let configuredIgnorePatterns: string[] = [];
  try {
    const configRaw = await readFile(configPath, 'utf8');
    try {
      const configJson = JSON.parse(configRaw);
      if (configJson && typeof configJson === 'object' && !Array.isArray(configJson)) {
        const discoveryConf = (configJson as Record<string, unknown>).discovery;
        if (discoveryConf && typeof discoveryConf === 'object' && !Array.isArray(discoveryConf)) {
          const patterns = (discoveryConf as Record<string, unknown>).ignore_patterns;
          if (Array.isArray(patterns)) {
            configuredIgnorePatterns = patterns.filter((p): p is string => typeof p === 'string' && !!p.trim());
          }
        }
      }
    } catch {
      diagnostics.push({
        code: 'CONFIG_INVALID',
        path: '.verity/config.json',
        message: 'Project configuration must contain valid JSON.',
      });
    }
  } catch (error: unknown) {
    if (error && typeof error === 'object' && 'code' in error && (error as { code?: string }).code !== 'ENOENT') {
      diagnostics.push({
        code: 'CONFIG_INVALID',
        path: '.verity/config.json',
        message: error instanceof Error ? error.message : 'Project configuration cannot be read.',
      });
    }
  }

  const ignorePatterns = options.ignore_patterns ? [...options.ignore_patterns] : configuredIgnorePatterns;
  const respectGitignore = options.respect_gitignore ?? true;
  const index = await inventory(root, maxFiles, diagnostics, ignorePatterns, respectGitignore);
  for (const file of index.files) {
    const extension = extname(file.path).toLowerCase();
    if (PARTIAL_SOURCE_EXTENSIONS.has(extension)) diagnostics.push({
      code: 'UNSUPPORTED_ECOSYSTEM',
      path: file.path,
      message: `Source file type '${extension}' was inventoried but its full framework/source adapter is not implemented.`,
    });
  }
  const filesByPath = new Map(index.files.map((file) => [file.path, file]));
  const manifestRecords = index.files.filter((file) => packageManifestKind(file.path));
  const packageRoots = new Set<string>(['.']);
  const manifests: Array<{ record: FileRecord; kind: NonNullable<DiscoveredPackage['manifest_kind']>; text: string; json?: Record<string, unknown> }> = [];
  for (const record of manifestRecords) {
    const kind = packageManifestKind(record.path)!;
    const text = await readBounded(record, maxFileBytes, diagnostics);
    if (text === null) continue;
    let json: Record<string, unknown> | undefined;
    if (kind === 'package.json' || kind === 'composer.json') {
      try {
        const parsed: unknown = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Manifest root must be an object.');
        json = parsed as Record<string, unknown>;
      } catch (error) {
        diagnostics.push({ code: 'INVALID_MANIFEST', path: record.path, message: error instanceof Error ? error.message : String(error) });
        continue;
      }
    }
    const dir = record.path.includes('/') ? record.path.slice(0, record.path.lastIndexOf('/')) : '.';
    packageRoots.add(dir);
    manifests.push({ record, kind, text, ...(json ? { json } : {}) });
  }

  const packagePaths = [...packageRoots].sort((a, b) => a === '.' ? -1 : b === '.' ? 1 : a.length - b.length || a.localeCompare(b));
  const packagePathSet = new Set(packagePaths);
  const packageOwners = (path: string): string => {
    let directory = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.';
    while (directory !== '.' && !packagePathSet.has(directory)) {
      const separator = directory.lastIndexOf('/');
      directory = separator < 0 ? '.' : directory.slice(0, separator);
    }
    return packagePathSet.has(directory) ? directory : '.';
  };
  const filesByPackage = new Map(packagePaths.map((packagePath) => [packagePath, [] as FileRecord[]]));
  for (const file of index.files) filesByPackage.get(packageOwners(file.path))?.push(file);
  const manifestsByPackage = new Map(packagePaths.map((packagePath) => [packagePath, [] as typeof manifests]));
  for (const manifest of manifests) {
    const packagePath = manifest.record.path.includes('/') ? manifest.record.path.slice(0, manifest.record.path.lastIndexOf('/')) : '.';
    manifestsByPackage.get(packagePath)?.push(manifest);
  }
  const packages: DiscoveredPackage[] = packagePaths.map((packagePath) => {
    const localManifests = manifestsByPackage.get(packagePath) ?? [];
    const own = localManifests.find((item) => item.kind === 'package.json') ?? localManifests[0];
    const scopedFiles = filesByPackage.get(packagePath) ?? [];
    const sourceLanguages = new Set(scopedFiles.map((file) => SOURCE_LANGUAGES[extname(file.path).toLowerCase()]).filter((item): item is string => !!item));
    const scripts = own?.kind === 'package.json' && own.json ? packageScripts(own.json) : {};
    const frameworks = new Set<string>();
    const runners = new Set<string>();
    for (const manifest of localManifests) {
      const stack = inferredStack(manifest.kind, packageDependencies(manifest.json ?? {}), manifest.text);
      for (const language of stack.languages) sourceLanguages.add(language);
      stack.frameworks.forEach((item) => frameworks.add(item));
      stack.runners.forEach((item) => runners.add(item));
    }
    const combinedText = scopedFiles.filter((file) => /(?:requirements\.txt|pyproject\.toml|go\.mod|Cargo\.toml|pom\.xml|build\.gradle)$/.test(file.path))
      .map((file) => manifests.find((manifest) => manifest.record.path === file.path)?.text ?? '').join('\n');
    for (const runner of detectRunners(scripts, `${combinedText}\n${localManifests.map((manifest) => manifest.text).join('\n')}`)) runners.add(runner);
    const entries = own?.json ? manifestEntryPaths(own.json, packagePath, scopedFiles) : [];
    for (const file of scopedFiles) {
      const rel = packagePath === '.' ? file.path : file.path.slice(packagePath.length + 1);
      if (/^(?:src\/)?(?:main|index|app)\.[cm]?[jt]sx?$/.test(rel) && !entries.some((entry) => entry.path === file.path)) {
        entries.push({ path: file.path, evidence: 'conventional source entry point' });
      }
    }
    return {
      root_path: packagePath,
      name: own?.json && typeof own.json.name === 'string' ? own.json.name : null,
      manifest_path: own?.record.path ?? null,
      manifest_kind: own?.kind ?? null,
      languages: [...sourceLanguages].sort(),
      frameworks: [...frameworks].sort(),
      runners: [...runners].sort(),
      scripts,
      entry_points: entries.sort((a, b) => a.path.localeCompare(b.path)),
    };
  });

  const documents: DiscoveredDocument[] = [];
  const documentTexts = new Map<string, string>();
  for (const file of index.files.filter((item) => item.path.toLowerCase().endsWith('.md'))) {
    const text = await readBounded(file, maxDocumentBytes, diagnostics);
    const truncated = file.size > maxDocumentBytes;
    let category: 'active' | 'historical' = 'active';
    let docStatus: 'active' | 'deprecated' | 'archived' = 'active';
    if (text !== null) {
      const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
      if (fmMatch) {
        const statusMatch = fmMatch[1].match(/^status:\s*['"]?(deprecated|archived)['"]?\b/m);
        if (statusMatch) {
          docStatus = statusMatch[1] as 'deprecated' | 'archived';
          category = 'historical';
        }
      }
    }
    documents.push({
      path: file.path,
      kind: documentKind(file.path),
      readable: text !== null,
      truncated,
      category,
      status: docStatus,
    });
    if (text !== null && category === 'active') documentTexts.set(file.path, text);
  }

  const environmentRequirements: EnvironmentRequirement[] = [];
  const sampleEnvNames = new Set(['.env.example', '.env.sample', '.env.template', '.env.defaults']);
  for (const file of index.files) {
    const basename = file.path.split('/').at(-1)?.toLowerCase() ?? '';
    const isSampleEnv = sampleEnvNames.has(basename);
    const isRelevantDoc = documentTexts.has(file.path) && documentKind(file.path) !== 'other';
    const isSetupFile = /(?:docker-compose|compose)\.(?:ya?ml)$/.test(basename)
      || /(?:^|\/)(?:\.github\/workflows\/|\.circleci\/|\.gitlab-ci)/.test(file.path)
      || manifests.some((manifest) => manifest.record.path === file.path);
    if (!isSampleEnv && !isRelevantDoc && !isSetupFile) continue;
    const text = isRelevantDoc ? documentTexts.get(file.path)! : await readBounded(file, maxDocumentBytes, diagnostics);
    if (!text) continue;
    for (const match of requirementMatches(text)) {
      environmentRequirements.push({ kind: match.kind, source_path: file.path, evidence: match.evidence });
    }
  }

  const docsTechnologies = new Map<string, Set<string>>();
  for (const [path, text] of documentTexts) {
    if (documentKind(path) !== 'architecture' && documentKind(path) !== 'deployment') continue;
    for (const [technology, pattern] of Object.entries(DOCUMENT_TECH)) if (pattern.test(text)) {
      const paths = docsTechnologies.get(technology) ?? new Set<string>(); paths.add(path); docsTechnologies.set(technology, paths);
    }
  }
  const manifestTechnologies = new Map<string, Set<string>>();
  for (const manifest of manifests) {
    const text = `${manifest.text}\n${Object.keys(packageDependencies(manifest.json ?? {})).join('\n')}`;
    for (const [technology, pattern] of Object.entries(DOCUMENT_TECH)) if (pattern.test(text)) {
      const paths = manifestTechnologies.get(technology) ?? new Set<string>(); paths.add(manifest.record.path); manifestTechnologies.set(technology, paths);
    }
  }
  const topics = new Set([...docsTechnologies.keys(), ...manifestTechnologies.keys()]);
  const documentationComparisons: DocumentationComparison[] = [...topics].sort().map((topic) => {
    const docs = [...(docsTechnologies.get(topic) ?? [])];
    const manifestsForTopic = [...(manifestTechnologies.get(topic) ?? [])];
    return {
      topic,
      documentation_paths: docs,
      manifest_paths: manifestsForTopic,
      documentation_claims: docs.length ? [topic] : [],
      manifest_evidence: manifestsForTopic.length ? [topic] : [],
      status: docs.length && manifestsForTopic.length ? 'corroborated' : docs.length ? 'documentation_only' : 'manifest_only',
    };
  });
  const databaseNames = ['PostgreSQL', 'MySQL', 'SQLite', 'MongoDB'];
  const documentedDatabases = databaseNames.filter((name) => docsTechnologies.has(name));
  const manifestDatabases = databaseNames.filter((name) => manifestTechnologies.has(name));
  if (documentedDatabases.length && manifestDatabases.length && !documentedDatabases.some((name) => manifestDatabases.includes(name))) {
    documentationComparisons.push({
      topic: 'database choice',
      documentation_paths: [...new Set(documentedDatabases.flatMap((name) => [...(docsTechnologies.get(name) ?? [])]))].sort(),
      manifest_paths: [...new Set(manifestDatabases.flatMap((name) => [...(manifestTechnologies.get(name) ?? [])]))].sort(),
      documentation_claims: documentedDatabases,
      manifest_evidence: manifestDatabases,
      status: 'possible_drift',
    });
  }

  const configuredSast: ProjectDiscoveryReport['configured_sast'] = [];
  for (const file of index.files) {
    const base = file.path.split('/').at(-1)?.toLowerCase() ?? '';
    const lower = file.path.toLowerCase();
    if (/^\.semgrep\.(?:ya?ml)$/.test(base)) configuredSast.push({ path: file.path, kind: 'Semgrep configuration' });
    else if (lower.includes('codeql') && (lower.includes('workflow') || lower.endsWith('.yml') || lower.endsWith('.yaml'))) configuredSast.push({ path: file.path, kind: 'CodeQL workflow/configuration' });
    else if (/security-testing\.md$/.test(lower)) configuredSast.push({ path: file.path, kind: 'documented SAST procedure' });
    else if (base === 'package.json' && manifests.some((manifest) => {
      const scripts = manifest.json?.scripts;
      return manifest.record.path === file.path && !!scripts && typeof scripts === 'object' && !Array.isArray(scripts)
        && Object.keys(scripts).some((name) => /^(sast|security:scan|semgrep)$/.test(name));
    })) configuredSast.push({ path: file.path, kind: 'package SAST script' });
  }

  const candidates = new Map<string, ProjectCandidate>();
  const routeLike = /(?:^|\/)(?:routes?|controllers?|handlers?|commands?|pages?|api)(?:\/|$)/i;
  for (const file of index.files) {
    if (!SOURCE_LANGUAGES[extname(file.path).toLowerCase()] || !routeLike.test(file.path)) continue;
    const owner = packageOwners(file.path);
    const featurePath = file.path.split('/').slice(0, -1).join('/') || file.path;
    const key = `${owner}:${featurePath}`;
    const existing = candidates.get(key);
    if (existing) existing.source_paths.push(file.path);
    else candidates.set(key, { package_path: owner, label: featurePath.split('/').at(-1) ?? featurePath, source_paths: [file.path], evidence: 'Source path uses a route/controller/handler/command/page/API convention.', review_required: true });
  }

  let contractSummary: ProjectDiscoveryReport['contract_catalog'] = null;
  try {
    const catalog = catalogContext ?? await readContractCatalog(root, options.contract_roots, options.domain_roots);
    contractSummary = { active_contracts: catalog.contracts.filter((entry) => entry.active).length, diagnostics: catalog.diagnostics.length };
    for (const entry of catalog.contracts.filter((item) => item.active)) {
      const sourcePaths = [...entry.contract.implementation.key_files, ...entry.contract.implementation.test_files];
      const featureCandidate: ProjectCandidate = {
        package_path: packageOwners(sourcePaths.find((path) => filesByPath.has(path)) ?? '.'),
        label: entry.contract.feature_id,
        source_paths: sourcePaths,
        evidence: `Active feature contract '${entry.contract.feature_id}' is a candidate source; its scope and grouping require human review.`,
        review_required: true,
      };
      candidates.set(`contract:${entry.contract.feature_id}`, featureCandidate);
    }
  } catch (error) {
    diagnostics.push({ code: 'CONTRACT_CATALOG_FAILED', path: '.verity', message: error instanceof Error ? error.message : String(error) });
  }

  let parsedCandidateFiles = 0;
  for (const candidate of candidates.values()) {
    const symbols = new Set<string>();
    for (const path of candidate.source_paths) {
      if (parsedCandidateFiles >= 100) break;
      const file = filesByPath.get(path);
      if (!file || !SOURCE_LANGUAGES[extname(path).toLowerCase()]) continue;
      const content = await readBounded(file, maxFileBytes, diagnostics);
      if (content === null) continue;
      parsedCandidateFiles++;
      const analysis = await analyzeSource(path, content);
      for (const symbol of analysis.symbols) symbols.add(symbol.qualified_name);
      if (analysis.status === 'unsupported') diagnostics.push({
        code: 'UNSUPPORTED_ECOSYSTEM',
        path,
        message: analysis.diagnostics[0]?.message ?? 'Source parser coverage is unavailable for this file.',
      });
    }
    if (symbols.size) candidate.source_symbols = [...symbols].sort();
  }

  const partial = index.truncated || diagnostics.length > 0 || documents.some((document) => !document.readable || document.truncated);
  return {
    root_dir: root,
    status: partial ? 'partial' : 'complete',
    scope: {
      files_seen: index.files.length,
      files_limit: maxFiles,
      truncated: index.truncated,
      excluded_directories: index.excludedDirectories,
      ...(ignorePatterns.length > 0 ? { ignored_patterns: ignorePatterns } : {}),
    },
    packages,
    documents,
    environment_requirements: environmentRequirements,
    candidates: [...candidates.values()].map((candidate) => ({ ...candidate, source_paths: [...new Set(candidate.source_paths)].sort() })),
    documentation_comparisons: documentationComparisons,
    configured_sast: configuredSast,
    contract_catalog: contractSummary,
    open_questions: [
      ...(documents.length ? [] : [{ id: 'DOCS_NOT_FOUND', question: 'Where are the authoritative architecture and deployment notes for this project?', reason: 'No Markdown documents were found inside the discovery scope.' }]),
      ...(packages.every((item) => item.runners.length === 0) ? [{ id: 'RUNNER_UNCONFIRMED', question: 'Which project test or verification command is authoritative for each package?', reason: 'No test runner was identified from manifests or scripts.' }] : []),
      ...(!contractSummary || contractSummary.active_contracts === 0 ? [{ id: 'FEATURE_CONTRACTS_NOT_FOUND', question: 'Which feature behavior should be treated as the candidate contract scope?', reason: 'No active feature contract was discovered.' }] : []),
    ],
    diagnostics,
  };
}
