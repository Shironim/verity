import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { TEST_FILE_RE } from '../foundation/git-diff';

const MAX_SCANNED_FILES = 1_000;
const MAX_FILE_BYTES = 128 * 1024;
const MAX_HOPS = 3;
const MAX_AFFECTED_TESTS = 30;
const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  '.verity',
  '.septum',
  '.strata',
  '.venv',
  '__pycache__',
  'vendor',
  'target',
]);
const SOURCE_EXT_RE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|py|go|php|rs|rb)$/i;
const RESOLVE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte', '.py'];

const JS_IMPORT_RE = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)|import\(\s*['"]([^'"]+)['"]\s*\)/g;
const PY_RELATIVE_IMPORT_RE = /^\s*from\s+(\.+[A-Za-z0-9_.]*)\s+import\b/gm;
const GO_MODULE_RE = /^\s*module\s+(\S+)\s*$/m;
const GO_SINGLE_IMPORT_RE = /^\s*import\s+(?:[A-Za-z0-9_.]+\s+)?"([^"]+)"/gm;
const GO_BLOCK_IMPORT_RE = /^\s*import\s*\(([\s\S]*?)\)/gm;
const GO_IMPORT_SPEC_RE = /"([^"]+)"/g;
const PHP_USE_RE = /^\s*use\s+(?:(?:function|const)\s+)?\\?([A-Za-z_][A-Za-z0-9_\\]*)/gm;
const RUBY_REQUIRE_REL_RE = /^\s*require_relative\s*\(?\s*['"]([^'"]+)['"]\s*\)?/gm;
const RUST_MOD_RE = /^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*;/gm;
const RUST_USE_CRATE_RE = /^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+crate::([a-zA-Z_][a-zA-Z0-9_:]*)/gm;

function normalizePosix(p: string): string {
  return p.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
}

function collectSourceFiles(rootDir: string, maxFiles: number): { files: string[]; truncated: boolean } {
  const files: string[] = [];
  const stack: string[] = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) {
          stack.push(join(current, entry.name));
        }
        continue;
      }
      if (!entry.isFile() || !SOURCE_EXT_RE.test(entry.name)) continue;
      if (files.length >= maxFiles) {
        return { files, truncated: true };
      }
      files.push(join(current, entry.name));
    }
  }
  return { files, truncated: false };
}

interface PathAliasRule {
  prefix: string;
  suffix: string;
  exact: boolean;
  targets: string[];
}

interface TsPathConfig {
  baseDir: string;
  rules: PathAliasRule[];
}

function stripJsonCommentsAndTrailingCommas(raw: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < raw.length && raw[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function loadTsPathConfig(rootDir: string): TsPathConfig | null {
  const tsconfigPath = join(rootDir, 'tsconfig.json');
  if (!existsSync(tsconfigPath)) return null;
  try {
    const size = statSync(tsconfigPath).size;
    if (size > MAX_FILE_BYTES) return null;
    const raw = readFileSync(tsconfigPath, 'utf8');
    const parsed = JSON.parse(stripJsonCommentsAndTrailingCommas(raw)) as {
      compilerOptions?: {
        baseUrl?: unknown;
        paths?: unknown;
      };
    };
    const co = parsed?.compilerOptions;
    if (!co || typeof co !== 'object') return null;

    const baseUrl = typeof co.baseUrl === 'string' && co.baseUrl.trim() ? co.baseUrl.trim() : '.';
    const baseDir = resolve(rootDir, baseUrl);
    const rules: PathAliasRule[] = [];
    if (co.paths && typeof co.paths === 'object' && !Array.isArray(co.paths)) {
      for (const [pattern, rawTargets] of Object.entries(co.paths as Record<string, unknown>)) {
        if (!Array.isArray(rawTargets)) continue;
        const targets = rawTargets.filter((t): t is string => typeof t === 'string' && t.trim().length > 0);
        if (targets.length === 0) continue;
        const starIdx = pattern.indexOf('*');
        if (starIdx === -1) {
          rules.push({ prefix: pattern, suffix: '', exact: true, targets });
        } else {
          rules.push({
            prefix: pattern.slice(0, starIdx),
            suffix: pattern.slice(starIdx + 1),
            exact: false,
            targets,
          });
        }
      }
      // Match longest/most-specific alias prefix first.
      rules.sort((a, b) => b.prefix.length - a.prefix.length);
    }
    if (rules.length === 0 && baseUrl === '.') return null;
    return { baseDir, rules };
  } catch {
    return null;
  }
}

function resolveCandidateAbsPath(absBase: string, rootDir: string, fileSet?: ReadonlySet<string>): string | null {
  const candidates: string[] = [absBase];
  if (!extname(absBase)) {
    for (const ext of RESOLVE_EXTENSIONS) {
      candidates.push(`${absBase}${ext}`);
    }
    for (const ext of RESOLVE_EXTENSIONS) {
      candidates.push(join(absBase, `index${ext}`));
    }
  } else if (/\.[cm]?js$/i.test(absBase)) {
    // Handle TS ESM specifiers written with .js pointing at .ts source files.
    const stem = absBase.slice(0, -extname(absBase).length);
    for (const ext of ['.ts', '.tsx', '.mts', '.cts']) {
      candidates.push(`${stem}${ext}`);
    }
  }
  for (const cand of candidates) {
    if (fileSet) {
      if (fileSet.has(cand)) {
        const rel = normalizePosix(relative(rootDir, cand));
        if (!rel.startsWith('..')) return rel;
      }
      continue;
    }
    try {
      if (existsSync(cand) && statSync(cand).isFile()) {
        const rel = normalizePosix(relative(rootDir, cand));
        if (!rel.startsWith('..')) return rel;
      }
    } catch {
      // Ignore unreadable candidate path.
    }
  }
  return null;
}

function resolveRelativeTarget(fromFile: string, specifier: string, rootDir: string, fileSet?: ReadonlySet<string>): string | null {
  if (!specifier.startsWith('.')) return null;
  return resolveCandidateAbsPath(resolve(dirname(fromFile), specifier), rootDir, fileSet);
}

function resolveAliasTarget(specifier: string, rootDir: string, tsPaths: TsPathConfig | null, fileSet?: ReadonlySet<string>): string | null {
  if (!tsPaths) return null;
  for (const rule of tsPaths.rules) {
    if (rule.exact) {
      if (specifier !== rule.prefix) continue;
      for (const target of rule.targets) {
        const resolved = resolveCandidateAbsPath(resolve(tsPaths.baseDir, target), rootDir, fileSet);
        if (resolved) return resolved;
      }
      continue;
    }
    if (!specifier.startsWith(rule.prefix) || !specifier.endsWith(rule.suffix)) continue;
    const wildcardMatch = specifier.slice(rule.prefix.length, specifier.length - rule.suffix.length);
    for (const target of rule.targets) {
      const substituted = target.replace('*', wildcardMatch);
      const resolved = resolveCandidateAbsPath(resolve(tsPaths.baseDir, substituted), rootDir, fileSet);
      if (resolved) return resolved;
    }
  }
  // Fallback: baseUrl-relative non-scoped module resolution when baseUrl is configured.
  if (tsPaths.baseDir !== resolve(rootDir)) {
    return resolveCandidateAbsPath(resolve(tsPaths.baseDir, specifier), rootDir, fileSet);
  }
  return null;
}

function resolvePythonRelativeTarget(fromFile: string, moduleSpec: string, rootDir: string): string | null {
  const dots = moduleSpec.match(/^\.+/)?.[0].length ?? 0;
  if (dots === 0) return null;
  const rest = moduleSpec.slice(dots).replace(/\./g, '/');
  let baseDir = dirname(fromFile);
  for (let i = 1; i < dots; i++) {
    baseDir = dirname(baseDir);
  }
  const target = rest ? join(baseDir, rest) : baseDir;
  for (const cand of [`${target}.py`, join(target, '__init__.py')]) {
    try {
      if (existsSync(cand) && statSync(cand).isFile()) {
        const rel = normalizePosix(relative(rootDir, cand));
        if (!rel.startsWith('..')) return rel;
      }
    } catch {
      // Ignore unreadable candidate path.
    }
  }
  return null;
}

function loadGoModulePath(rootDir: string): string | null {
  const goModPath = join(rootDir, 'go.mod');
  if (!existsSync(goModPath)) return null;
  try {
    if (statSync(goModPath).size > MAX_FILE_BYTES) return null;
    const raw = readFileSync(goModPath, 'utf8');
    const match = GO_MODULE_RE.exec(raw);
    return match?.[1]?.replace(/\/+$/, '') ?? null;
  } catch {
    return null;
  }
}

function extractGoLocalPackageImports(content: string, modulePath: string): string[] {
  const pkgs = new Set<string>();
  const prefix = `${modulePath}/`;
  const collectSpec = (spec: string): void => {
    if (spec === modulePath) {
      pkgs.add('.');
    } else if (spec.startsWith(prefix)) {
      pkgs.add(normalizePosix(spec.slice(prefix.length)));
    }
  };

  GO_SINGLE_IMPORT_RE.lastIndex = 0;
  let single: RegExpExecArray | null;
  while ((single = GO_SINGLE_IMPORT_RE.exec(content)) !== null) {
    if (single[1]) collectSpec(single[1]);
  }
  GO_BLOCK_IMPORT_RE.lastIndex = 0;
  let block: RegExpExecArray | null;
  while ((block = GO_BLOCK_IMPORT_RE.exec(content)) !== null) {
    const body = block[1] ?? '';
    GO_IMPORT_SPEC_RE.lastIndex = 0;
    let specMatch: RegExpExecArray | null;
    while ((specMatch = GO_IMPORT_SPEC_RE.exec(body)) !== null) {
      if (specMatch[1]) collectSpec(specMatch[1]);
    }
  }
  return [...pkgs];
}

function loadPhpPsr4Mappings(rootDir: string): Array<{ prefix: string; dirs: string[] }> {
  const composerPath = join(rootDir, 'composer.json');
  if (!existsSync(composerPath)) return [];
  try {
    if (statSync(composerPath).size > MAX_FILE_BYTES) return [];
    const parsed = JSON.parse(readFileSync(composerPath, 'utf8')) as {
      autoload?: { 'psr-4'?: Record<string, unknown> };
      'autoload-dev'?: { 'psr-4'?: Record<string, unknown> };
    };
    const out: Array<{ prefix: string; dirs: string[] }> = [];
    for (const section of [parsed?.autoload?.['psr-4'], parsed?.['autoload-dev']?.['psr-4']]) {
      if (!section || typeof section !== 'object') continue;
      for (const [prefix, rawDir] of Object.entries(section)) {
        const dirs = Array.isArray(rawDir)
          ? rawDir.filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
          : typeof rawDir === 'string' && rawDir.trim().length > 0
            ? [rawDir]
            : [];
        if (dirs.length > 0) out.push({ prefix, dirs });
      }
    }
    out.sort((a, b) => b.prefix.length - a.prefix.length);
    return out;
  } catch {
    return [];
  }
}

function resolvePhpUseTarget(
  fqcn: string,
  rootDir: string,
  mappings: Array<{ prefix: string; dirs: string[] }>,
): string | null {
  for (const mapping of mappings) {
    if (!fqcn.startsWith(mapping.prefix)) continue;
    const relClass = fqcn.slice(mapping.prefix.length).replace(/\\/g, '/');
    if (!relClass) continue;
    for (const dir of mapping.dirs) {
      const cand = resolve(rootDir, dir, `${relClass}.php`);
      try {
        if (existsSync(cand) && statSync(cand).isFile()) {
          const rel = normalizePosix(relative(rootDir, cand));
          if (!rel.startsWith('..')) return rel;
        }
      } catch {
        // Ignore unreadable candidate path.
      }
    }
  }
  return null;
}

function resolveRubyRelativeTarget(fromFile: string, specifier: string, rootDir: string): string | null {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = extname(base) ? [base] : [`${base}.rb`, base];
  for (const cand of candidates) {
    try {
      if (existsSync(cand) && statSync(cand).isFile()) {
        const rel = normalizePosix(relative(rootDir, cand));
        if (!rel.startsWith('..')) return rel;
      }
    } catch {
      // Ignore unreadable candidate path.
    }
  }
  return null;
}

function resolveRustCandidates(basePaths: string[], rootDir: string): string[] {
  const found: string[] = [];
  for (const base of basePaths) {
    for (const cand of [`${base}.rs`, join(base, 'mod.rs')]) {
      try {
        if (existsSync(cand) && statSync(cand).isFile()) {
          const rel = normalizePosix(relative(rootDir, cand));
          if (!rel.startsWith('..')) found.push(rel);
        }
      } catch {
        // Ignore unreadable candidate path.
      }
    }
  }
  return found;
}

function extractImports(
  absFile: string,
  content: string,
  rootDir: string,
  tsPaths: TsPathConfig | null,
  phpPsr4: Array<{ prefix: string; dirs: string[] }>,
  fileSet?: ReadonlySet<string>,
): string[] {
  const deps = new Set<string>();
  if (absFile.endsWith('.py')) {
    PY_RELATIVE_IMPORT_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = PY_RELATIVE_IMPORT_RE.exec(content)) !== null) {
      const target = resolvePythonRelativeTarget(absFile, match[1]!, rootDir);
      if (target) deps.add(target);
    }
    return [...deps];
  }
  if (absFile.endsWith('.php')) {
    if (phpPsr4.length > 0) {
      PHP_USE_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = PHP_USE_RE.exec(content)) !== null) {
        const target = resolvePhpUseTarget(match[1]!, rootDir, phpPsr4);
        if (target) deps.add(target);
      }
    }
    return [...deps];
  }
  if (absFile.endsWith('.rb')) {
    RUBY_REQUIRE_REL_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = RUBY_REQUIRE_REL_RE.exec(content)) !== null) {
      const target = resolveRubyRelativeTarget(absFile, match[1]!, rootDir);
      if (target) deps.add(target);
    }
    return [...deps];
  }
  if (absFile.endsWith('.rs')) {
    const fileDir = dirname(absFile);
    const stem = absFile.replace(/\.rs$/i, '');
    RUST_MOD_RE.lastIndex = 0;
    let modMatch: RegExpExecArray | null;
    while ((modMatch = RUST_MOD_RE.exec(content)) !== null) {
      const modName = modMatch[1]!;
      for (const rel of resolveRustCandidates([join(fileDir, modName), join(stem, modName)], rootDir)) {
        deps.add(rel);
      }
    }
    RUST_USE_CRATE_RE.lastIndex = 0;
    let useMatch: RegExpExecArray | null;
    while ((useMatch = RUST_USE_CRATE_RE.exec(content)) !== null) {
      const segments = useMatch[1]!.split('::').filter(Boolean);
      const bases: string[] = [];
      for (let i = segments.length; i >= 1; i--) {
        bases.push(join(rootDir, 'src', ...segments.slice(0, i)));
      }
      for (const rel of resolveRustCandidates(bases, rootDir)) {
        deps.add(rel);
      }
    }
    return [...deps];
  }
  JS_IMPORT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = JS_IMPORT_RE.exec(content)) !== null) {
    const spec = match[1] ?? match[2] ?? match[3];
    if (!spec) continue;
    const target = spec.startsWith('.')
      ? resolveRelativeTarget(absFile, spec, rootDir, fileSet)
      : resolveAliasTarget(spec, rootDir, tsPaths, fileSet);
    if (target) deps.add(target);
  }
  return [...deps];
}

export interface AffectedTestsResult {
  tests: string[];
  overflow: boolean;
  truncated_scan: boolean;
}

/**
 * Finds test files affected by `changedFiles` via a bounded static reverse-import graph
 * so `--tier fast` works accurately even without external MCP enhancers.
 */
export function findAffectedTestsByImportGraph(
  checkCwd: string,
  changedCwdRelFiles: string[],
  options: { maxScannedFiles?: number; maxHops?: number; maxAffectedTests?: number } = {},
): AffectedTestsResult {
  const maxScannedFiles = options.maxScannedFiles ?? MAX_SCANNED_FILES;
  const maxHops = options.maxHops ?? MAX_HOPS;
  const maxAffectedTests = options.maxAffectedTests ?? MAX_AFFECTED_TESTS;

  if (changedCwdRelFiles.length === 0) {
    return { tests: [], overflow: false, truncated_scan: false };
  }

  const { files, truncated } = collectSourceFiles(checkCwd, maxScannedFiles);
  const fileSet = truncated ? undefined : new Set(files);
  const tsPaths = loadTsPathConfig(checkCwd);
  const goModulePath = loadGoModulePath(checkCwd);
  const phpPsr4 = loadPhpPsr4Mappings(checkCwd);
  const reverseDeps = new Map<string, Set<string>>();
  const goPkgToTests = new Map<string, Set<string>>();
  const goReversePkgs = new Map<string, Set<string>>();

  for (const absFile of files) {
    let size = 0;
    try {
      size = statSync(absFile).size;
    } catch {
      continue;
    }
    if (size > MAX_FILE_BYTES) continue;
    let content = '';
    try {
      content = readFileSync(absFile, 'utf8');
    } catch {
      continue;
    }
    const importerRel = normalizePosix(relative(checkCwd, absFile));
    if (absFile.endsWith('.go')) {
      const pkgDir = normalizePosix(dirname(importerRel));
      if (importerRel.endsWith('_test.go')) {
        const tests = goPkgToTests.get(pkgDir) ?? new Set<string>();
        tests.add(importerRel);
        goPkgToTests.set(pkgDir, tests);
      }
      if (goModulePath) {
        for (const targetPkg of extractGoLocalPackageImports(content, goModulePath)) {
          if (targetPkg === pkgDir) continue;
          const rev = goReversePkgs.get(targetPkg) ?? new Set<string>();
          rev.add(pkgDir);
          goReversePkgs.set(targetPkg, rev);
        }
      }
      continue;
    }
    const targets = extractImports(absFile, content, checkCwd, tsPaths, phpPsr4, fileSet);
    for (const target of targets) {
      const importers = reverseDeps.get(target) ?? new Set<string>();
      importers.add(importerRel);
      reverseDeps.set(target, importers);
    }
  }

  const visited = new Set<string>();
  const affectedTests = new Set<string>();
  const queue: Array<{ file: string; depth: number }> = [];
  const goVisitedPkgs = new Set<string>();
  const goQueue: Array<{ pkg: string; depth: number }> = [];

  for (const rawFile of changedCwdRelFiles) {
    const file = normalizePosix(rawFile);
    if (!file || visited.has(file)) continue;
    visited.add(file);
    if (file.endsWith('.go')) {
      const pkgDir = normalizePosix(dirname(file));
      if (!goVisitedPkgs.has(pkgDir)) {
        goVisitedPkgs.add(pkgDir);
        goQueue.push({ pkg: pkgDir, depth: 0 });
      }
    } else {
      queue.push({ file, depth: 0 });
    }
    if (TEST_FILE_RE.test(file) && existsSync(resolve(checkCwd, file))) {
      affectedTests.add(file);
    }
  }

  let goHead = 0;
  while (goHead < goQueue.length) {
    const current = goQueue[goHead++]!;
    const pkgTests = goPkgToTests.get(current.pkg);
    if (pkgTests) {
      for (const t of pkgTests) {
        affectedTests.add(t);
        if (affectedTests.size > maxAffectedTests) {
          return { tests: [], overflow: true, truncated_scan: truncated };
        }
      }
    }
    if (current.depth >= maxHops) continue;
    const revPkgs = goReversePkgs.get(current.pkg);
    if (!revPkgs) continue;
    for (const revPkg of revPkgs) {
      if (goVisitedPkgs.has(revPkg)) continue;
      goVisitedPkgs.add(revPkg);
      goQueue.push({ pkg: revPkg, depth: current.depth + 1 });
    }
  }

  let head = 0;
  while (head < queue.length) {
    const current = queue[head++]!;
    if (current.depth >= maxHops) continue;
    const importers = reverseDeps.get(current.file);
    if (!importers) continue;
    for (const importer of importers) {
      if (visited.has(importer)) continue;
      visited.add(importer);
      if (TEST_FILE_RE.test(importer)) {
        affectedTests.add(importer);
        if (affectedTests.size > maxAffectedTests) {
          return { tests: [], overflow: true, truncated_scan: truncated };
        }
      } else {
        queue.push({ file: importer, depth: current.depth + 1 });
      }
    }
  }

  return {
    tests: [...affectedTests].sort(),
    overflow: false,
    truncated_scan: truncated,
  };
}
