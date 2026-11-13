import { readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';

/**
 * Default non-project directories excluded across languages and frameworks.
 * Note: Test directories (tests, test, __tests__, spec, e2e) are intentionally NOT
 * included here because Verity discovers and inspects test files.
 */
export const DEFAULT_EXCLUDED_DIRS: ReadonlySet<string> = new Set([
  // Version control & repository metadata
  '.git',
  '.hg',
  '.svn',
  '.bzr',

  // AI agent harnesses, MCP caches, & Verity runtime state
  '.agents',
  '.antigravity',
  '.claude',
  '.cline',
  '.codegraph',
  '.codex',
  '.codex-evidence',
  '.continue',
  '.copilot',
  '.cursor',
  '.gemini',
  '.opencode',
  '.roo',
  '.septum',
  '.strata',
  '.system_generated',
  '.toolbench',
  '.verity',
  '.windsurf',

  // IDEs & editors
  '.eclipse',
  '.fleet',
  '.idea',
  '.settings',
  '.vs',
  '.vscode',

  // JavaScript / TypeScript / Node / Frontend frameworks
  'node_modules',
  'bower_components',
  'jspm_packages',
  '.bun',
  '.npm',
  '.pnpm-store',
  '.pnp',
  '.yarn',
  'dist',
  'build',
  'out',
  'coverage',
  '.nyc_output',
  '.next',
  '.nuxt',
  '.output',
  '.svelte-kit',
  '.astro',
  '.docusaurus',
  '.open-next',
  '.turbo',
  '.parcel-cache',
  '.vite',
  '.cache',
  '.vercel',
  '.netlify',
  'storybook-static',
  '.playwright',
  'playwright-report',
  'test-results',

  // Python
  '__pycache__',
  '.venv',
  'venv',
  'env',
  '.env',
  'virtualenv',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.nox',
  '.eggs',
  '.hypothesis',
  'htmlcov',
  'site-packages',

  // Rust
  'target',
  '.cargo',

  // Go & PHP
  'vendor',

  // Java / Kotlin / JVM
  '.gradle',
  '.m2',
  '.mvn',

  // C# / .NET
  'bin',
  'obj',
  'testresults',

  // Ruby
  '.bundle',

  // Dart / Flutter / Elixir / Zig / Swift
  '.dart_tool',
  '.pub-cache',
  '.pub',
  '_build',
  'deps',
  'zig-out',
  '.zig-cache',
  '.build',
  '.swiftpm',

  // General temp, logs & caches
  'tmp',
  'temp',
  'log',
  'logs',
  '.sass-cache',
]);

const DEFAULT_EXCLUDED_DIR_SUFFIXES = ['.egg-info'];

const DEFAULT_EXCLUDED_PATH_PREFIXES = [
  'bootstrap/cache',
  'storage/framework',
  'storage/logs',
  'vendor/bundle',
  'public/storage',
];

export function isExcludedDirectoryName(dirName: string): boolean {
  if (!dirName || dirName === '.' || dirName === '..') return false;
  // Dot-directories (.agents, .codex, .venv, etc.) are non-project metadata/tooling folders.
  if (dirName.startsWith('.')) return true;
  const lower = dirName.toLowerCase();
  if (DEFAULT_EXCLUDED_DIRS.has(dirName) || DEFAULT_EXCLUDED_DIRS.has(lower)) return true;
  return DEFAULT_EXCLUDED_DIR_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

export function isExcludedRelativePath(relPath: string, isDirectory: boolean): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!normalized || normalized === '.') return false;
  const segments = normalized.split('/');
  const dirSegments = isDirectory ? segments : segments.slice(0, -1);
  if (dirSegments.some((segment) => isExcludedDirectoryName(segment))) {
    return true;
  }
  const lower = normalized.toLowerCase();
  return DEFAULT_EXCLUDED_PATH_PREFIXES.some(
    (prefix) => lower === prefix || lower.startsWith(`${prefix}/`),
  );
}

interface ParsedIgnoreRule {
  negated: boolean;
  dirOnly: boolean;
  anchored: boolean;
  regex: RegExp;
}

function globToRegexSource(glob: string): string {
  let out = '';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i]!;
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function parseIgnoreLine(rawLine: string): ParsedIgnoreRule | null {
  const line = rawLine.replace(/\r$/, '').trimEnd();
  if (!line || line.trim().length === 0) return null;
  if (line.startsWith('#')) return null;

  let body = line;
  let negated = false;
  if (body.startsWith('!')) {
    negated = true;
    body = body.slice(1);
  } else if (body.startsWith('\\#') || body.startsWith('\\!')) {
    body = body.slice(1);
  }

  body = body.trim();
  if (!body) return null;

  let dirOnly = false;
  if (body.endsWith('/')) {
    dirOnly = true;
    body = body.replace(/\/+$/, '');
  }
  if (!body) return null;

  const hasLeadingSlash = body.startsWith('/');
  if (hasLeadingSlash) {
    body = body.replace(/^\/+/, '');
  }
  const anchored = hasLeadingSlash || body.includes('/');
  const source = globToRegexSource(body);
  const regex = anchored
    ? new RegExp(`^${source}(?:/.*)?$`)
    : new RegExp(`(?:^|/)${source}(?:/.*)?$`);

  return { negated, dirOnly, anchored, regex };
}

export class GitIgnoreScope {
  private readonly rules: ParsedIgnoreRule[];

  constructor(
    public readonly baseRelPath: string,
    lines: string[],
  ) {
    this.rules = lines
      .map(parseIgnoreLine)
      .filter((rule): rule is ParsedIgnoreRule => rule !== null);
  }

  evaluate(relPath: string, isDirectory: boolean, currentIgnored: boolean): boolean {
    let target = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
    if (this.baseRelPath && this.baseRelPath !== '.') {
      const prefix = `${this.baseRelPath}/`;
      if (!target.startsWith(prefix)) return currentIgnored;
      target = target.slice(prefix.length);
    }
    if (!target) return currentIgnored;

    let ignored = currentIgnored;
    for (const rule of this.rules) {
      if (rule.dirOnly && !isDirectory) {
        // A directory-only rule still ignores files inside that directory because
        // the regex includes `(?:/.*)?$`, unless we check segment-level match:
        // for a file, a dirOnly rule matches only if a parent directory matched.
        const parentDir = posix.dirname(target);
        if (parentDir === '.' || !rule.regex.test(parentDir)) continue;
      } else if (!rule.regex.test(target)) {
        continue;
      }
      ignored = !rule.negated;
    }
    return ignored;
  }
}

export async function loadDirectoryIgnoreScope(
  dirAbsolute: string,
  baseRelPath: string,
): Promise<GitIgnoreScope | null> {
  const lines: string[] = [];
  for (const filename of ['.gitignore', '.verityignore']) {
    try {
      const content = await readFile(join(dirAbsolute, filename), 'utf8');
      lines.push(...content.split('\n'));
    } catch {
      // Ignore missing or unreadable ignore files in individual subdirectories
    }
  }
  if (lines.length === 0) return null;
  return new GitIgnoreScope(baseRelPath, lines);
}

export function isIgnoredByScopes(
  relPath: string,
  isDirectory: boolean,
  scopes: readonly GitIgnoreScope[],
): boolean {
  let ignored = false;
  for (const scope of scopes) {
    ignored = scope.evaluate(relPath, isDirectory, ignored);
  }
  return ignored;
}
