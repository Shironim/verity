import { extractMultiLanguageTestFile } from './polyglot-tests';
import { uniqueMatches } from './test-signals';
import { moduleCandidates } from '../parser/module-resolution';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { analyzeSource, analyzeSourceWithSyntax } from '../parser/tree-sitter';
import type { SourceAnalysis } from '../parser/tree-sitter';
import {
  isExcludedRelativePath,
  isIgnoredByScopes,
  loadDirectoryIgnoreScope,
  type GitIgnoreScope,
} from './ignore';
import { javascriptTestDeclarations, type TestCallSite as CallSite } from './javascript-tests';
import type {
  DiscoveredTestCase,
  DiscoveredTestFile,
  DiscoveredTestHelper,
  DiscoveredTestSuite,
  ProjectDiscoveryReport,
  TestDiscoveryDiagnostic,
  TestDiscoveryReport,
  TestDiscoveryScope,
  TestPackageInventory,
} from './types';

interface CandidateFile { absolute: string; path: string; size: number; }

const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.php', '.java', '.cs', '.rb', '.kt', '.swift']);
const BUN_SUPPORTED_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const JS_TS_SUPPORTED_RUNNERS = new Set(['Bun', 'Vitest', 'Jest', 'Playwright']);
const NON_BUN_TEST_RUNNERS = new Set(['Cypress', 'pytest', 'Go test', 'Cargo test', 'Maven', 'Gradle']);
const NON_CALL_IDENTIFIERS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'function', 'new', 'return', 'typeof', 'await', 'throw',
  'describe', 'suite', 'test', 'it', 'expect', 'assert', 'assertEquals', 'assertThrows', 'beforeEach',
  'beforeAll', 'afterEach', 'afterAll', 'mock', 'spyOn', 'toBe', 'toEqual', 'toMatch', 'toThrow',
]);

function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function relativePath(root: string, path: string): string { return relative(root, path).split(sep).join('/') || '.'; }

function positiveLimit(value: number | undefined, fallback: number, maximum: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new Error(`Test discovery limit must be a positive integer no greater than ${maximum}.`);
  return value;
}

function inTestsDirectory(path: string): boolean { return /(?:^|\/)(?:tests?|__tests__)(?:\/|$)/i.test(path); }

function testFileConvention(path: string): boolean {
  const name = path.split('/').at(-1) ?? '';
  const ext = extname(name).toLowerCase();
  if (['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)) return /(?:\.test|\.spec)\.[cm]?[jt]sx?$/i.test(name);
  if (ext === '.py') return /^test_.*\.py$/.test(name) || /_test\.py$/.test(name);
  if (ext === '.go') return /_test\.go$/.test(name);
  if (ext === '.rs') return inTestsDirectory(path) || /_test\.rs$/.test(name);
  if (ext === '.php') return /(?:Test|Tests)\.php$/.test(name);
  if (ext === '.java') return /(?:Test|Tests)\.java$/.test(name);
  if (ext === '.cs') return /(?:Test|Tests)\.cs$/.test(name);
  if (ext === '.rb') return /_test\.rb$/.test(name) || /^test_.*\.rb$/.test(name);
  return inTestsDirectory(path) && CODE_EXTENSIONS.has(ext);
}

async function collectCandidates(
  workspaceRoot: string,
  packageRoot: string,
  packagePath: string,
  packageRoots: Set<string>,
  maxFiles: number,
  diagnostics: TestDiscoveryDiagnostic[],
): Promise<{ files: CandidateFile[]; truncated: boolean }> {
  const files: CandidateFile[] = [];
  let truncated = false;
  const rootScope = await loadDirectoryIgnoreScope(workspaceRoot, '.');
  const initialScopes: GitIgnoreScope[] = rootScope && packageRoot !== workspaceRoot ? [rootScope] : [];
  const visit = async (directory: string, scopes: GitIgnoreScope[]): Promise<void> => {
    const dirRel = relativePath(workspaceRoot, directory);
    const localScope = await loadDirectoryIgnoreScope(directory, dirRel);
    const nextScopes = localScope ? [...scopes, localScope] : scopes;
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch (error) {
      diagnostics.push({ code: 'UNREADABLE', path: dirRel, message: error instanceof Error ? error.message : String(error) });
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const absolute = resolve(directory, entry.name);
      const rel = relativePath(workspaceRoot, absolute);
      if (entry.isSymbolicLink()) {
        diagnostics.push({ code: 'SYMLINK_EXCLUDED', path: rel, message: 'Symbolic link was excluded from test discovery.' });
        continue;
      }
      if (entry.isDirectory()) {
        if (isExcludedRelativePath(rel, true) || isIgnoredByScopes(rel, true, nextScopes)) continue;
        if (rel !== packagePath && packageRoots.has(rel)) continue;
        await visit(absolute, nextScopes);
        if (truncated) return;
        continue;
      }
      if (!entry.isFile() || !CODE_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue;
      if (isExcludedRelativePath(rel, false) || isIgnoredByScopes(rel, false, nextScopes)) continue;
      if (!testFileConvention(rel) && !inTestsDirectory(rel)) continue;
      if (files.length >= maxFiles) {
        truncated = true;
        diagnostics.push({ code: 'FILE_LIMIT_REACHED', path: packagePath, message: `Test-file inventory reached its ${maxFiles}-file limit.` });
        return;
      }
      try {
        const info = await stat(absolute);
        files.push({ absolute, path: rel, size: info.size });
      } catch (error) {
        diagnostics.push({ code: 'UNREADABLE', path: rel, message: error instanceof Error ? error.message : String(error) });
      }
    }
  };
  await visit(packageRoot, initialScopes);
  return { files, truncated };
}

function lineColumn(source: string, offset: number): { line: number; column: number } {
  let line = 1; let lineStart = 0;
  for (let index = 0; index < offset; index++) if (source[index] === '\n') { line++; lineStart = index + 1; }
  return { line, column: offset - lineStart + 1 };
}

function locationFor(source: string, start: number, end: number) {
  const first = lineColumn(source, start); const last = lineColumn(source, Math.max(start, end - 1));
  return { start_line: first.line, start_column: first.column, end_line: last.line, end_column: last.column };
}

function disposition(call: CallSite): 'enabled' | 'skipped' | 'todo' | 'conditional' | 'focused' {
  if (call.conditional) return 'conditional';
  if (call.modifiers.includes('skip')) return 'skipped';
  if (call.modifiers.includes('todo')) return 'todo';
  if (call.modifiers.includes('only')) return 'focused';
  return 'enabled';
}

function frameworkFor(packageRunners: string[], source: string): 'Bun' | 'Vitest' | 'Jest' | 'Playwright' | 'unknown' | 'unsupported' {
  const hasBunImport = /from\s*["']bun:test["']/.test(source) || /require\s*\(\s*["']bun:test["']\s*\)/.test(source);
  if (hasBunImport) return 'Bun';
  const hasVitestImport = /from\s*["']vitest["']/.test(source) || /require\s*\(\s*["']vitest["']\s*\)/.test(source);
  if (hasVitestImport) return 'Vitest';
  const hasPlaywrightImport = /from\s*["']@playwright\/test["']/.test(source) || /require\s*\(\s*["']@playwright\/test["']\s*\)/.test(source);
  if (hasPlaywrightImport) return 'Playwright';
  const hasJestImport = /from\s*["']@jest\/globals["']/.test(source) || /require\s*\(\s*["']@jest\/globals["']\s*\)/.test(source);
  if (hasJestImport) return 'Jest';

  const supported = packageRunners.filter((runner): runner is 'Bun' | 'Vitest' | 'Jest' | 'Playwright' => JS_TS_SUPPORTED_RUNNERS.has(runner));
  const otherRunners = packageRunners.filter((runner) => NON_BUN_TEST_RUNNERS.has(runner));
  if (supported.length === 1 && otherRunners.length === 0) return supported[0];
  if (supported.length > 0 && otherRunners.length > 0) return 'unsupported';
  return otherRunners.length ? 'unsupported' : 'unknown';
}

async function testFileStatus(path: string, source: string): Promise<{ candidate: boolean; supportedLanguage: boolean }> {
  const extension = extname(path).toLowerCase();
  const nameConvention = testFileConvention(path);
  if (!CODE_EXTENSIONS.has(extension)) return { candidate: false, supportedLanguage: false };
  if (nameConvention) return { candidate: true, supportedLanguage: BUN_SUPPORTED_EXTENSIONS.has(extension) };
  if (!inTestsDirectory(path)) return { candidate: false, supportedLanguage: BUN_SUPPORTED_EXTENSIONS.has(extension) };
  let hasDsl = false;
  await analyzeSourceWithSyntax(path, source, (root) => { hasDsl = javascriptTestDeclarations(root).calls.length > 0; });
  return { candidate: hasDsl, supportedLanguage: BUN_SUPPORTED_EXTENSIONS.has(extension) };
}


async function resolveHelpers(
  names: string[],
  sourcePath: string,
  sourceAnalysis: SourceAnalysis,
  workspaceRoot: string,
  packageRoot: string,
  maxBytes: number,
  helperCache: Map<string, SourceAnalysis | null>,
  diagnostics: TestDiscoveryDiagnostic[],
): Promise<DiscoveredTestHelper[]> {
  const resolved: DiscoveredTestHelper[] = [];
  for (const name of names) {
    const local = sourceAnalysis.symbols.filter((symbol) => symbol.name === name && symbol.kind === 'function' && symbol.qualified_name === name);
    if (local.length === 1) {
      resolved.push({ name, resolution: 'resolved', source_path: sourcePath, source_slice: local[0].source_slice });
      continue;
    }
    const bindings = sourceAnalysis.imports.filter((item) => item.local_name === name && !item.shadowed && item.source.startsWith('.'));
    if (bindings.length === 0 && local.length === 0) continue;
    const targets: DiscoveredTestHelper[] = [];
    const gaps: string[] = [];
    for (const binding of bindings) {
      const targetBase = resolve(workspaceRoot, sourcePath, '..', binding.source);
      if (!isWithin(packageRoot, targetBase)) {
        gaps.push(`Import '${binding.source}' is outside the package boundary.`);
        continue;
      }
      const candidates = moduleCandidates(targetBase);
      const actuals: string[] = [];
      for (const candidate of candidates) {
        try {
          const candidateRelative = relative(packageRoot, candidate);
          let cursor = packageRoot;
          let linked = false;
          for (const part of candidateRelative.split(sep).filter(Boolean)) {
            cursor = resolve(cursor, part);
            if ((await lstat(cursor)).isSymbolicLink()) { linked = true; break; }
          }
          if (linked) continue;
          const actual = await realpath(candidate);
          if (!isWithin(workspaceRoot, actual) || !isWithin(packageRoot, actual)) continue;
          if ((await stat(actual)).isFile()) actuals.push(actual);
        } catch { /* Missing candidate is expected during extension probing. */ }
      }
      if (actuals.length === 0) gaps.push(`No eligible source file for import '${binding.source}' within package and symlink boundaries.`);
      for (const actual of new Set(actuals)) {
        const cached = helperCache.get(actual);
        let analysis = cached;
        if (analysis === undefined) {
          try {
            const info = await stat(actual);
            if (info.size > maxBytes) {
              diagnostics.push({ code: 'FILE_TOO_LARGE', path: relativePath(workspaceRoot, actual), message: `Imported helper exceeds the ${maxBytes}-byte read limit.` });
              helperCache.set(actual, null); analysis = null;
            } else {
              const content = await readFile(actual, 'utf8');
              analysis = await analyzeSource(relativePath(workspaceRoot, actual), content);
              helperCache.set(actual, analysis);
            }
          } catch (error) {
            diagnostics.push({ code: 'UNREADABLE', path: relativePath(workspaceRoot, actual), message: error instanceof Error ? error.message : String(error) });
            helperCache.set(actual, null); analysis = null;
          }
        }
        const exported = analysis?.exports.find((item) => item.name === binding.imported_name);
        const symbol = exported && analysis?.symbols.find((item) => item.id === exported.symbol_id);
        if (symbol) targets.push({ name, resolution: 'resolved', source_path: relativePath(workspaceRoot, actual), source_slice: symbol.source_slice });
        else if (analysis) gaps.push(`Export '${binding.imported_name}' was not found as a source symbol in '${relativePath(workspaceRoot, actual)}'.`);
        else gaps.push(`Source analysis is unavailable for '${relativePath(workspaceRoot, actual)}'.`);
      }
    }
    const helper = targets.length === 1 ? targets[0] : { name, resolution: targets.length > 1 || local.length > 1 ? 'ambiguous' as const : 'unresolved' as const };
    resolved.push(helper);
    if (helper.resolution !== 'resolved') {
      const detail = helper.resolution === 'ambiguous'
        ? `Multiple helper definitions matched (${targets.map((target) => target.source_path).join(', ') || sourcePath}).`
        : gaps.join(' ');
      diagnostics.push({ code: 'UNRESOLVED_HELPER', path: sourcePath, message: `Test helper '${name}' could not be resolved uniquely. ${detail}` });
    }
  }
  return resolved;
}

async function parseJsTsDiscoveredFile(
  filePath: string,
  packagePath: string,
  packageName: string | null,
  packageRunners: string[],
  source: string,
  supportedLanguage: boolean,
  workspaceRoot: string,
  packageRoot: string,
  maxBytes: number,
  helperCache: Map<string, SourceAnalysis | null>,
  diagnostics: TestDiscoveryDiagnostic[],
): Promise<DiscoveredTestFile> {
  const multiLangFile = await extractMultiLanguageTestFile(filePath, packagePath, source);
  if (multiLangFile) {
    diagnostics.push(...multiLangFile.diagnostics.filter((item) => !diagnostics.includes(item)));
    return multiLangFile;
  }

  const framework = frameworkFor(packageRunners, source);
  const fileDiagnostics: TestDiscoveryDiagnostic[] = [];
  if (!JS_TS_SUPPORTED_RUNNERS.has(framework) || !supportedLanguage) {
    const issue: TestDiscoveryDiagnostic = {
      code: 'UNSUPPORTED_FRAMEWORK',
      path: filePath,
      message: framework === 'unsupported'
        ? `Test framework for package '${packageName ?? packagePath}' is not a supported JS/TS adapter.`
        : `Test runner/framework could not be established for this test source.`,
    };
    fileDiagnostics.push(issue);
    diagnostics.push(issue);
    return {
      file_path: filePath,
      package_path: packagePath,
      framework: JS_TS_SUPPORTED_RUNNERS.has(framework) ? 'unsupported' : framework,
      status: 'unsupported',
      suites: [],
      cases: [],
      helpers: [],
      setup_hooks: [],
      diagnostics: fileDiagnostics,
    };
  }

  let syntax: ReturnType<typeof javascriptTestDeclarations> = { calls: [], hooks: [], helper_calls: [] };
  const fileAnalysis = await analyzeSourceWithSyntax(filePath, source, (root) => { syntax = javascriptTestDeclarations(root); });
  const calls = syntax.calls;
  if (fileAnalysis.status === 'degraded') {
    const issue: TestDiscoveryDiagnostic = { code: 'SYNTAX_RECOVERY', path: filePath, message: 'Test syntax recovery or unmatched delimiter was detected; declarations may be incomplete.' };
    fileDiagnostics.push(issue); diagnostics.push(issue);
  }
  if (fileAnalysis.status === 'unsupported') {
    const issue: TestDiscoveryDiagnostic = { code: 'PARSER_UNAVAILABLE', path: filePath, message: fileAnalysis.diagnostics[0]?.message ?? 'Parser coverage is unavailable for this test source.' };
    fileDiagnostics.push(issue); diagnostics.push(issue);
  }
  if (calls.length === 0) {
    const issue: TestDiscoveryDiagnostic = { code: 'UNRECOGNIZED_TEST_DSL', path: filePath, message: 'Conventional test file did not contain a statically recognized Bun test or suite declaration.' };
    fileDiagnostics.push(issue); diagnostics.push(issue);
  }

  const suiteCalls = calls.filter((call) => call.kind === 'suite');
  const suites: DiscoveredTestSuite[] = suiteCalls.map((call) => ({
    id: `${filePath}#suite@${call.start}`,
    name: call.name,
    name_status: call.nameStatus,
    file_path: filePath,
    location: locationFor(source, call.start, call.end),
    source_slice: source.slice(call.start, call.end),
    parent_suite_ids: suiteCalls.filter((parent) => parent.start < call.start && parent.end > call.end).map((parent) => `${filePath}#suite@${parent.start}`),
    declared_disposition: disposition(call),
  }));
  const testCalls = calls.filter((call) => call.kind === 'test');
  const cases: DiscoveredTestCase[] = [];
  const helperMap = new Map<string, DiscoveredTestHelper>();
  for (const call of testCalls) {
    const sourceSlice = source.slice(call.start, call.end);
    const helperNamesForCase = [...new Set(syntax.helper_calls.filter((item) => item.start > call.start && item.end <= call.end && !NON_CALL_IDENTIFIERS.has(item.name)).map((item) => item.name))].sort();
    const references = await resolveHelpers(helperNamesForCase, filePath, fileAnalysis, workspaceRoot, packageRoot, maxBytes, helperCache, fileDiagnostics);
    references.forEach((item) => helperMap.set(item.name, item));
    const assertions = call.assertionSignals;
    const mocks = call.mockSignals;
    const environments = uniqueMatches(sourceSlice, [
      ['database', /\b(?:database|postgres|mysql|sqlite|mongodb|prisma|sequelize|knex)\b/i],
      ['network', /\b(?:fetch|http\.|https\.|request\s*\()\b/i],
      ['service container', /\b(?:docker|testcontainer|container\.start)\b/i],
    ]);
    const contextClass = mocks.length && environments.length ? 'mixed_signals' : mocks.length ? 'mock_oriented' : environments.length ? 'integration_oriented' : 'unknown';
    const actionSignals = uniqueMatches(sourceSlice, [
      ['async work', /\bawait\b/], ['mutation-like call', /\.(?:save|create|update|delete|remove|insert|publish)\s*\(/i],
      ['request', /\bfetch\s*\(/],
    ]);
    const conditional = call.conditional || /\b(?:skipIf|runIf)\s*\(/.test(sourceSlice) || /\bif\s*\([^)]*\)\s*\{[^}]*\bskip\s*\(/s.test(sourceSlice);
    const dispositionValue = conditional && disposition(call) === 'enabled' ? 'conditional' : disposition(call);
    const suiteIds = suites.filter((suite) => suite.location.start_line <= lineColumn(source, call.start).line
      && suite.location.end_line >= lineColumn(source, call.end).line
      && suite.id !== `${filePath}#suite@${call.start}`)
      .filter((suite) => {
        const suiteCall = suiteCalls.find((item) => suite.id === `${filePath}#suite@${item.start}`);
        return suiteCall && suiteCall.start < call.start && suiteCall.end > call.end;
      }).map((suite) => suite.id);
    const helperReferences = references.map((item) => ({
      name: item.name,
      resolution: item.resolution,
      ...(item.source_path ? { source_path: item.source_path } : {}),
      ...(item.source_slice ? { source_slice: item.source_slice } : {}),
    }));
    cases.push({
      id: `${filePath}#test@${call.start}`,
      name: call.name,
      name_status: call.nameStatus,
      file_path: filePath,
      location: locationFor(source, call.start, call.end),
      source_slice: sourceSlice,
      suite_ids: suiteIds,
      declared_disposition: dispositionValue,
      parameterized: call.parameterized,
      conditional,
      assertion_signals: assertions,
      assertion_count: call.assertionCount,
      action_signals: actionSignals,
      mock_signals: mocks,
      mock_count: call.mockCount,
      environment_signals: environments,
      context_classification: contextClass,
      helper_references: helperReferences,
      relevance_review: 'UNREVIEWED',
      execution_status: 'NOT_RUN',
      oracle_assessment: 'NOT_ASSESSED',
      junit_mapping: 'UNVERIFIED',
    });
    if (call.parameterized || call.nameStatus === 'dynamic') fileDiagnostics.push({ code: 'DYNAMIC_CASES', path: filePath, message: `Test declaration at line ${lineColumn(source, call.start).line} has dynamic or parameterized case expansion.` });
  }
  const setupNames = new Set<string>();
  const hookContexts: NonNullable<DiscoveredTestFile['hook_contexts']> = [];
  for (const hook of syntax.hooks) {
    const token = { value: hook.name, start: hook.start };
    const end = hook.end;
    // A call inside a test body is not a suite lifecycle declaration.
    if (testCalls.some((call) => call.start < token.start && call.end >= end)) continue;
    setupNames.add(token.value);
    const slice = source.slice(token.start, end);
    const references = await resolveHelpers([...new Set(syntax.helper_calls.filter((item) => item.start > hook.start && item.end <= hook.end && !NON_CALL_IDENTIFIERS.has(item.name)).map((item) => item.name))].sort(), filePath, fileAnalysis, workspaceRoot, packageRoot, maxBytes, helperCache, fileDiagnostics);
    references.forEach((item) => helperMap.set(item.name, item));
    hookContexts.push({
      name: token.value,
      location: locationFor(source, token.start, end),
      source_slice: slice,
      suite_ids: suiteCalls.filter((call) => call.start < token.start && call.end > end).map((call) => `${filePath}#suite@${call.start}`),
      helper_references: references,
    });
  }
  const setupHooks = [...setupNames].sort();
  const fileStatus = fileDiagnostics.some((item) => ['SYNTAX_RECOVERY', 'PARSER_UNAVAILABLE', 'FILE_TOO_LARGE', 'UNREADABLE', 'DYNAMIC_CASES', 'UNRESOLVED_HELPER', 'UNRECOGNIZED_TEST_DSL'].includes(item.code)) ? 'partial' : 'parsed';
  diagnostics.push(...fileDiagnostics.filter((item) => !diagnostics.includes(item)));
  return { file_path: filePath, package_path: packagePath, framework, status: fileStatus, suites, cases, helpers: [...helperMap.values()], setup_hooks: setupHooks, hook_contexts: hookContexts, diagnostics: fileDiagnostics };
}

async function detectNearestPackageInfo(
  workspaceRoot: string,
  absFilePath: string,
): Promise<{ packageRoot: string; packagePath: string; runners: string[] }> {
  let cursor = dirname(absFilePath);
  while (isWithin(workspaceRoot, cursor)) {
    const manifestPath = resolve(cursor, 'package.json');
    try {
      const info = await lstat(manifestPath);
      if (!info.isSymbolicLink() && info.isFile() && info.size <= 512_000) {
        const raw = await readFile(manifestPath, 'utf8');
        const parsed = JSON.parse(raw) as { scripts?: Record<string, unknown> };
        const scriptsText = parsed.scripts && typeof parsed.scripts === 'object'
          ? Object.values(parsed.scripts).filter((v): v is string => typeof v === 'string').join('\n')
          : '';
        const all = `${scriptsText}\n${raw}`.toLowerCase();
        const runners: string[] = [];
        if (/\bbun\s+(test|run test)|bun\.test/.test(all)) runners.push('Bun');
        if (/\bvitest\b/.test(all)) runners.push('Vitest');
        if (/\bjest\b/.test(all)) runners.push('Jest');
        if (/\bplaywright\b/.test(all)) runners.push('Playwright');
        if (/\bcypress\b/.test(all)) runners.push('Cypress');
        return {
          packageRoot: cursor,
          packagePath: relativePath(workspaceRoot, cursor),
          runners,
        };
      }
    } catch {
      // Probe parent directories up to workspace root
    }
    if (cursor === workspaceRoot) break;
    cursor = dirname(cursor);
  }
  return { packageRoot: workspaceRoot, packagePath: '.', runners: ['Bun'] };
}

async function hasSymlinkSegment(rootDir: string, absPath: string): Promise<boolean> {
  const rel = relative(rootDir, absPath);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  let cursor = rootDir;
  for (const part of rel.split(sep).filter(Boolean)) {
    cursor = resolve(cursor, part);
    if ((await lstat(cursor)).isSymbolicLink()) return true;
  }
  return false;
}

export async function inspectDeclaredTestFiles(
  workspaceRoot: string,
  relativeTestPaths: string[],
  maxBytes = 512_000,
): Promise<{ files: DiscoveredTestFile[]; diagnostics: TestDiscoveryDiagnostic[] }> {
  const realRoot = await realpath(workspaceRoot);
  const files: DiscoveredTestFile[] = [];
  const diagnostics: TestDiscoveryDiagnostic[] = [];
  const helperCache = new Map<string, SourceAnalysis | null>();
  const seen = new Set<string>();

  for (const rawPath of relativeTestPaths) {
    if (!rawPath || isAbsolute(rawPath)) continue;
    const candidate = resolve(realRoot, rawPath);
    if (!isWithin(realRoot, candidate) || candidate === realRoot) continue;
    const rel = relativePath(realRoot, candidate);
    if (seen.has(rel)) continue;
    seen.add(rel);

    const ext = extname(rel).toLowerCase();
    if (!CODE_EXTENSIONS.has(ext)) continue;

    try {
      if (await hasSymlinkSegment(realRoot, candidate)) {
        diagnostics.push({ code: 'SYMLINK_EXCLUDED', path: rel, message: 'Symbolic link was excluded from declared test inspection.' });
        continue;
      }
      const info = await lstat(candidate);
      if (info.isSymbolicLink() || !info.isFile()) continue;
      if (info.size > maxBytes) {
        diagnostics.push({ code: 'FILE_TOO_LARGE', path: rel, message: `Test source exceeds the ${maxBytes}-byte read limit.` });
        continue;
      }
      const actual = await realpath(candidate);
      if (!isWithin(realRoot, actual)) continue;
      const source = await readFile(actual, 'utf8');
      const pkg = await detectNearestPackageInfo(realRoot, actual);
      const parsed = await parseJsTsDiscoveredFile(
        rel,
        pkg.packagePath,
        null,
        pkg.runners,
        source,
        BUN_SUPPORTED_EXTENSIONS.has(ext),
        realRoot,
        pkg.packageRoot,
        maxBytes,
        helperCache,
        diagnostics,
      );
      files.push(parsed);
    } catch {
      // Missing or unreadable declared test file is tolerated during static contract check
    }
  }

  return { files, diagnostics };
}

async function discoverPackageTests(
  workspaceRoot: string,
  packagePath: string,
  packageName: string | null,
  packageRunners: string[],
  packageRoots: Set<string>,
  maxFiles: number,
  maxBytes: number,
): Promise<{ inventory: TestPackageInventory; truncated: boolean }> {
  const packageRootRequest = packagePath === '.' ? workspaceRoot : resolve(workspaceRoot, packagePath);
  const diagnostics: TestDiscoveryDiagnostic[] = [];
  let packageRoot: string;
  try { packageRoot = await realpath(packageRootRequest); }
  catch (error) {
    diagnostics.push({ code: 'UNREADABLE', path: packagePath, message: error instanceof Error ? error.message : String(error) });
    return { inventory: { package_path: packagePath, package_name: packageName, status: 'partial', no_test_files_found: true, files: [], diagnostics }, truncated: false };
  }
  if (!isWithin(workspaceRoot, packageRoot)) {
    diagnostics.push({ code: 'UNREADABLE', path: packagePath, message: 'Package test scope resolves outside the project root.' });
    return { inventory: { package_path: packagePath, package_name: packageName, status: 'partial', no_test_files_found: true, files: [], diagnostics }, truncated: false };
  }
  const collected = await collectCandidates(workspaceRoot, packageRoot, packagePath, packageRoots, maxFiles, diagnostics);
  const packageFiles: DiscoveredTestFile[] = [];
  const helperCache = new Map<string, SourceAnalysis | null>();
  for (const file of collected.files) {
    if (file.size > maxBytes) {
      const issue: TestDiscoveryDiagnostic = { code: 'FILE_TOO_LARGE', path: file.path, message: `Test source exceeds the ${maxBytes}-byte read limit.` };
      diagnostics.push(issue);
      packageFiles.push({ file_path: file.path, package_path: packagePath, framework: 'unknown', status: 'partial', suites: [], cases: [], helpers: [], setup_hooks: [], diagnostics: [issue] });
      continue;
    }
    let source: string;
    try {
      const actual = await realpath(file.absolute);
      if (!isWithin(workspaceRoot, actual)) throw new Error('Resolved test file escapes the project root.');
      source = await readFile(actual, 'utf8');
    } catch (error) {
      const issue: TestDiscoveryDiagnostic = { code: 'UNREADABLE', path: file.path, message: error instanceof Error ? error.message : String(error) };
      diagnostics.push(issue);
      packageFiles.push({ file_path: file.path, package_path: packagePath, framework: 'unknown', status: 'partial', suites: [], cases: [], helpers: [], setup_hooks: [], diagnostics: [issue] });
      continue;
    }
    const fileCandidate = await testFileStatus(file.path, source);
    if (!fileCandidate.candidate) continue;
    const parsedFile = await parseJsTsDiscoveredFile(
      file.path,
      packagePath,
      packageName,
      packageRunners,
      source,
      fileCandidate.supportedLanguage,
      workspaceRoot,
      packageRoot,
      maxBytes,
      helperCache,
      diagnostics,
    );
    packageFiles.push(parsedFile);
  }
  if (collected.files.length === 0) diagnostics.push({ code: 'NO_TESTS_FOUND', path: packagePath, message: 'No conventional test source files were found in this package scope.' });
  else if (packageFiles.length === 0) diagnostics.push({ code: 'NO_TESTS_FOUND', path: packagePath, message: 'Candidate files were inventoried but none contained a recognized Bun test declaration.' });
  const unsupported = packageFiles.some((file) => file.status === 'unsupported');
  const partial = collected.truncated || diagnostics.some((item) => ['FILE_LIMIT_REACHED', 'FILE_TOO_LARGE', 'UNREADABLE', 'SYMLINK_EXCLUDED', 'SYNTAX_RECOVERY', 'PARSER_UNAVAILABLE', 'DYNAMIC_CASES', 'UNRESOLVED_HELPER', 'UNRECOGNIZED_TEST_DSL'].includes(item.code));
  const status = unsupported ? 'unsupported' : partial ? 'partial' : 'complete';
  return {
    inventory: { package_path: packagePath, package_name: packageName, status, no_test_files_found: collected.files.length === 0, files: packageFiles, diagnostics },
    truncated: collected.truncated,
  };
}

export async function discoverTests(context: ProjectDiscoveryReport, scope: TestDiscoveryScope = {}): Promise<TestDiscoveryReport> {
  const maxFiles = positiveLimit(scope.max_files, 2_000, 20_000);
  const maxFileBytes = positiveLimit(scope.max_file_bytes, 512_000, 5_000_000);
  const workspaceRoot = await realpath(context.root_dir);
  const packageRoots = new Set(context.packages.map((item) => item.root_path).filter((path) => path !== '.'));
  const selectedPackages = scope.package_paths
    ? context.packages.filter((item) => scope.package_paths!.includes(item.root_path))
    : context.packages;
  const missing = scope.package_paths?.filter((path) => !context.packages.some((item) => item.root_path === path)) ?? [];
  const reports: TestPackageInventory[] = [];
  const diagnostics: TestDiscoveryDiagnostic[] = [];
  for (const path of missing) diagnostics.push({ code: 'UNREADABLE', path, message: 'Requested package scope is not present in the supplied project discovery context.' });
  let truncated = false;
  for (const item of selectedPackages) {
    const result = await discoverPackageTests(workspaceRoot, item.root_path, item.name, item.runners, packageRoots, maxFiles, maxFileBytes);
    reports.push(result.inventory);
    diagnostics.push(...result.inventory.diagnostics);
    truncated ||= result.truncated;
  }
  const status = reports.some((item) => item.status === 'unsupported') ? 'unsupported'
    : reports.some((item) => item.status === 'partial') || missing.length ? 'partial' : 'complete';
  if (selectedPackages.length === 0 && missing.length === 0) diagnostics.push({ code: 'NO_TESTS_FOUND', path: '.', message: 'The supplied project discovery context contains no package scopes to inspect.' });
  return {
    root_dir: workspaceRoot,
    status,
    scope: { files_limit: maxFiles, max_file_bytes: maxFileBytes, truncated },
    packages: reports,
    diagnostics,
  };
}
