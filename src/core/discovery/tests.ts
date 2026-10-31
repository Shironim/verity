import Parser from 'web-tree-sitter';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { analyzeSource, loadLanguage } from '../parser/tree-sitter';
import type { SourceAnalysis } from '../parser/tree-sitter';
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
interface Token { kind: 'identifier' | 'string' | 'template' | 'punct'; value: string; start: number; end: number; }
interface CallSite { kind: 'suite' | 'test'; start: number; end: number; name: string | null; nameStatus: 'static' | 'dynamic'; modifiers: string[]; parameterized: boolean; conditional: boolean; }

const EXCLUDED_DIRS = new Set(['.git', 'node_modules', 'vendor', 'dist', 'build', 'coverage', '.next', '.nuxt', '.cache', 'target', 'out', 'bin', 'obj']);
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
  const visit = async (directory: string): Promise<void> => {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch (error) {
      diagnostics.push({ code: 'UNREADABLE', path: relativePath(workspaceRoot, directory), message: error instanceof Error ? error.message : String(error) });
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
        if (EXCLUDED_DIRS.has(entry.name.toLowerCase())) continue;
        if (rel !== packagePath && packageRoots.has(rel)) continue;
        await visit(absolute);
        if (truncated) return;
        continue;
      }
      if (!entry.isFile() || !CODE_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue;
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
  await visit(packageRoot);
  return { files, truncated };
}

function tokenize(source: string): { tokens: Token[]; unmatched: boolean } {
  const tokens: Token[] = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (/\s/.test(char)) { index++; continue; }
    if (char === '/' && source[index + 1] === '/') {
      index += 2; while (index < source.length && source[index] !== '\n') index++; continue;
    }
    if (char === '/' && source[index + 1] === '*') {
      index += 2;
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) index++;
      index = Math.min(source.length, index + 2); continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      const start = index; const quote = char; index++;
      let interpolation = false;
      while (index < source.length) {
        if (source[index] === '\\') { index += 2; continue; }
        if (quote === '`' && source[index] === '$' && source[index + 1] === '{') interpolation = true;
        if (source[index] === quote) { index++; break; }
        index++;
      }
      const raw = source.slice(start, index);
      const kind = quote === '`' ? 'template' : 'string';
      const value = quote === '`' && !interpolation ? raw.slice(1, raw.endsWith('`') ? -1 : undefined) : raw;
      tokens.push({ kind, value, start, end: index });
      continue;
    }
    if (/[A-Za-z_$]/.test(char)) {
      const start = index++;
      while (index < source.length && /[A-Za-z0-9_$]/.test(source[index])) index++;
      tokens.push({ kind: 'identifier', value: source.slice(start, index), start, end: index });
      continue;
    }
    tokens.push({ kind: 'punct', value: char, start: index, end: index + 1 });
    index++;
  }
  const stack: string[] = [];
  const opening: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  for (const token of tokens) {
    if (opening[token.value]) stack.push(opening[token.value]);
    else if ([')', ']', '}'].includes(token.value) && stack.pop() !== token.value) return { tokens, unmatched: true };
  }
  return { tokens, unmatched: stack.length > 0 };
}

function matchingClose(tokens: Token[], openIndex: number): number | null {
  const opening: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  const stack: string[] = [];
  for (let index = openIndex; index < tokens.length; index++) {
    const value = tokens[index].value;
    if (opening[value]) stack.push(opening[value]);
    else if ([')', ']', '}'].includes(value)) {
      if (stack.pop() !== value) return null;
      if (stack.length === 0) return index;
    }
  }
  return null;
}

function firstArgument(tokens: Token[], open: number, close: number): Token[] {
  let depth = 0;
  for (let index = open + 1; index < close; index++) {
    const value = tokens[index].value;
    if (['(', '[', '{'].includes(value)) depth++;
    else if ([')', ']', '}'].includes(value)) depth--;
    else if (value === ',' && depth === 0) return tokens.slice(open + 1, index);
  }
  return tokens.slice(open + 1, close);
}

function staticName(tokens: Token[]): { name: string | null; status: 'static' | 'dynamic' } {
  if (tokens.length === 1 && tokens[0].kind === 'string') {
    const raw = tokens[0].value;
    const quote = raw[0];
    let value = raw.slice(1, raw.endsWith(quote) ? -1 : undefined);
    value = value.replace(/\\([\\'"`])/g, '$1').replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t');
    return { name: value, status: 'static' };
  }
  if (tokens.length === 1 && tokens[0].kind === 'template' && !tokens[0].value.includes('${')) return { name: tokens[0].value, status: 'static' };
  return { name: null, status: 'dynamic' };
}

function callSites(source: string, tokens: Token[]): CallSite[] {
  const calls: CallSite[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const base = tokens[index];
    if (base.kind !== 'identifier' || !['describe', 'suite', 'test', 'it'].includes(base.value)) continue;
    if (index > 0 && tokens[index - 1].value === '.') continue;
    let cursor = index + 1;
    const modifiers: string[] = [];
    while (tokens[cursor]?.value === '.' && tokens[cursor + 1]?.kind === 'identifier') {
      modifiers.push(tokens[cursor + 1].value); cursor += 2;
    }
    if (tokens[cursor]?.value !== '(') continue;
    let openIndex = cursor;
    let closeIndex = matchingClose(tokens, openIndex);
    if (closeIndex === null) continue;
    const parameterized = modifiers.includes('each');
    const curried = parameterized || modifiers.some((modifier) => ['skipIf', 'runIf'].includes(modifier));
    if (curried && tokens[closeIndex + 1]?.value === '(') {
      openIndex = closeIndex + 1;
      closeIndex = matchingClose(tokens, openIndex);
      if (closeIndex === null) continue;
    }
    const name = staticName(firstArgument(tokens, openIndex, closeIndex));
    const callStart = base.start;
    const callEnd = tokens[closeIndex].end;
    const inside = source.slice(callStart, callEnd);
    const conditional = modifiers.some((modifier) => ['skipIf', 'runIf'].includes(modifier)) || /\bif\s*\(/.test(inside) && /\bskip\s*\(/.test(inside);
    calls.push({
      kind: ['describe', 'suite'].includes(base.value) ? 'suite' : 'test',
      start: callStart,
      end: callEnd,
      name: name.name,
      nameStatus: name.status,
      modifiers,
      parameterized,
      conditional,
    });
    index = index;
  }
  return calls.sort((a, b) => a.start - b.start || a.end - b.end);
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

function uniqueMatches(source: string, patterns: Array<[string, RegExp]>): string[] {
  const found: string[] = [];
  for (const [label, pattern] of patterns) if (pattern.test(source)) found.push(label);
  return found;
}

function helperNames(source: string): string[] {
  const { tokens } = tokenize(source);
  const names = new Set<string>();
  for (let index = 0; index < tokens.length - 1; index++) {
    const token = tokens[index];
    if (token.kind !== 'identifier' || tokens[index + 1].value !== '(' || NON_CALL_IDENTIFIERS.has(token.value)) continue;
    if (index > 0 && tokens[index - 1].value === '.') continue;
    names.add(token.value);
  }
  return [...names].sort();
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

function testFileStatus(path: string, source: string): { candidate: boolean; supportedLanguage: boolean } {
  const extension = extname(path).toLowerCase();
  const nameConvention = testFileConvention(path);
  if (!CODE_EXTENSIONS.has(extension)) return { candidate: false, supportedLanguage: false };
  if (nameConvention) return { candidate: true, supportedLanguage: BUN_SUPPORTED_EXTENSIONS.has(extension) };
  if (!inTestsDirectory(path)) return { candidate: false, supportedLanguage: BUN_SUPPORTED_EXTENSIONS.has(extension) };
  const { tokens } = tokenize(source);
  const hasDsl = tokens.some((token, index) => ['describe', 'suite', 'test', 'it'].includes(token.value)
    && tokens[index + 1]?.value === '(' || ['describe', 'suite', 'test', 'it'].includes(token.value)
    && tokens[index + 1]?.value === '.');
  return { candidate: hasDsl, supportedLanguage: BUN_SUPPORTED_EXTENSIONS.has(extension) };
}

const AST_MULTI_LANG_EXTENSIONS: Record<string, { grammar: string; framework: DiscoveredTestFile['framework'] }> = {
  '.py': { grammar: 'python', framework: 'pytest' },
  '.go': { grammar: 'go', framework: 'Go test' },
  '.rs': { grammar: 'rust', framework: 'Cargo test' },
  '.php': { grammar: 'php', framework: 'PHPUnit' },
  '.java': { grammar: 'java', framework: 'JUnit' },
  '.cs': { grammar: 'c_sharp', framework: 'xUnit' },
};

async function extractMultiLanguageTestFile(
  filePath: string,
  packagePath: string,
  source: string,
): Promise<DiscoveredTestFile | null> {
  const ext = extname(filePath).toLowerCase();
  const langConfig = AST_MULTI_LANG_EXTENSIONS[ext];
  if (!langConfig) return null;

  const fileDiagnostics: TestDiscoveryDiagnostic[] = [];
  let parser: Parser | undefined;
  let tree: Parser.Tree | undefined;
  try {
    const language = await loadLanguage(langConfig.grammar);
    parser = new Parser();
    parser.setLanguage(language);
    tree = parser.parse(source);
    if (tree.rootNode.hasError) {
      fileDiagnostics.push({
        code: 'SYNTAX_RECOVERY',
        path: filePath,
        message: 'Test syntax recovery was detected; declarations may be incomplete.',
      });
    }

    const suites: DiscoveredTestSuite[] = [];
    const cases: DiscoveredTestCase[] = [];
    const setupHooks = new Set<string>();

    const makeLoc = (node: Parser.SyntaxNode) => ({
      start_line: node.startPosition.row + 1,
      start_column: node.startPosition.column + 1,
      end_line: node.endPosition.row + 1,
      end_column: node.endPosition.column + 1,
    });

    const addCase = (node: Parser.SyntaxNode, name: string, parentSuiteId?: string, skipped = false) => {
      const slice = node.text;
      const assertions = uniqueMatches(slice, [
        ['assert', /\b(?:assert_eq|assert_ne|assert|assertEquals|assertEqual|assertTrue|assertFalse|assertNotNull|assertThrows|Assert\.Equal|Assert\.Throws)(?:!|\b)/],
        ['error check', /\b(?:pytest\.raises|t\.Errorf|t\.Fatalf|t\.FailNow|expectException)\b/],
      ]);
      const mocks = uniqueMatches(slice, [
        ['mock', /\b(?:mock|MagicMock|patch|monkeypatch|gomock|createMock|Mock)\b/i],
      ]);
      const environments = uniqueMatches(slice, [
        ['database', /\b(?:database|postgres|mysql|sqlite|mongodb|sql)\b/i],
        ['network', /\b(?:http|fetch|requests\.|client\.)\b/i],
      ]);
      const contextClass = mocks.length && environments.length ? 'mixed_signals' : mocks.length ? 'mock_oriented' : environments.length ? 'integration_oriented' : 'unknown';
      const actionSignals = uniqueMatches(slice, [
        ['async work', /\bawait\b/],
        ['mutation-like call', /\.(?:save|create|update|delete|remove|insert|publish)\s*\(/i],
      ]);

      cases.push({
        id: `${filePath}#test@${node.startIndex}`,
        name,
        name_status: 'static',
        file_path: filePath,
        location: makeLoc(node),
        source_slice: slice,
        suite_ids: parentSuiteId ? [parentSuiteId] : [],
        declared_disposition: skipped ? 'skipped' : 'enabled',
        parameterized: /\b(?:parametrize|Theory|DataProvider)\b/.test(slice),
        conditional: /\bskipIf\b/i.test(slice),
        assertion_signals: assertions,
        action_signals: actionSignals,
        mock_signals: mocks,
        environment_signals: environments,
        context_classification: contextClass,
        helper_references: [],
        relevance_review: 'UNREVIEWED',
        execution_status: 'NOT_RUN',
        oracle_assessment: 'NOT_ASSESSED',
        junit_mapping: 'UNVERIFIED',
      });
    };

    const visit = (node: Parser.SyntaxNode, currentSuiteId?: string): void => {
      if (ext === '.py') {
        if (node.type === 'class_definition') {
          const name = node.childForFieldName('name')?.text.trim() ?? null;
          if (name && /^Test/.test(name)) {
            const suiteId = `${filePath}#suite@${node.startIndex}`;
            suites.push({
              id: suiteId,
              name,
              name_status: 'static',
              file_path: filePath,
              location: makeLoc(node),
              source_slice: node.text,
              parent_suite_ids: currentSuiteId ? [currentSuiteId] : [],
              declared_disposition: 'enabled',
            });
            for (const child of node.namedChildren) visit(child, suiteId);
            return;
          }
        }
        if (node.type === 'function_definition') {
          const name = node.childForFieldName('name')?.text.trim() ?? '';
          const parentNode = node.parent?.type === 'decorated_definition' ? node.parent : node;
          const isSkipped = /@pytest\.mark\.skip|@unittest\.skip/.test(parentNode.text);
          if (/^test_/.test(name)) {
            addCase(parentNode, name, currentSuiteId, isSkipped);
            return;
          }
          if (/^(?:setUp|tearDown|setup_method|teardown_method)$/.test(name) || /@pytest\.fixture/.test(parentNode.text)) {
            setupHooks.add(name);
          }
        }
      } else if (ext === '.go') {
        if (node.type === 'function_declaration') {
          const name = node.childForFieldName('name')?.text.trim() ?? '';
          if (/^(?:Test|Benchmark|Fuzz)[A-Z0-9_]/.test(name) && name !== 'TestMain') {
            addCase(node, name, currentSuiteId, /\bt\.Skip(?:f|Now)?\s*\(/.test(node.text));
            return;
          }
          if (name === 'TestMain') setupHooks.add('TestMain');
        }
      } else if (ext === '.rs') {
        if (node.type === 'mod_item') {
          const name = node.childForFieldName('name')?.text.trim() ?? null;
          const suiteId = `${filePath}#suite@${node.startIndex}`;
          suites.push({
            id: suiteId,
            name,
            name_status: 'static',
            file_path: filePath,
            location: makeLoc(node),
            source_slice: node.text,
            parent_suite_ids: currentSuiteId ? [currentSuiteId] : [],
            declared_disposition: 'enabled',
          });
          for (const child of node.namedChildren) visit(child, suiteId);
          return;
        }
        if (node.type === 'function_item') {
          const name = node.childForFieldName('name')?.text.trim() ?? '';
          let prev = node.previousNamedSibling;
          let hasTestAttr = false;
          let isIgnored = false;
          while (prev && prev.type === 'attribute_item') {
            if (/^#\[(?:[\w:]+::)?test\b/.test(prev.text)) hasTestAttr = true;
            if (/^#\[ignore\b/.test(prev.text)) isIgnored = true;
            prev = prev.previousNamedSibling;
          }
          if (hasTestAttr || /^test_/.test(name)) {
            addCase(node, name, currentSuiteId, isIgnored);
            return;
          }
        }
      } else if (ext === '.php' || ext === '.java' || ext === '.cs') {
        if (node.type === 'class_declaration') {
          const name = node.childForFieldName('name')?.text.trim() ?? null;
          const suiteId = `${filePath}#suite@${node.startIndex}`;
          suites.push({
            id: suiteId,
            name,
            name_status: 'static',
            file_path: filePath,
            location: makeLoc(node),
            source_slice: node.text,
            parent_suite_ids: currentSuiteId ? [currentSuiteId] : [],
            declared_disposition: 'enabled',
          });
          for (const child of node.namedChildren) visit(child, suiteId);
          return;
        }
        if (node.type === 'method_declaration') {
          const name = node.childForFieldName('name')?.text.trim() ?? '';
          const text = node.text;
          const isTest = (ext === '.php' && (/^test[A-Z_]/.test(name) || /@test\b|#\[Test\]/.test(text)))
            || (ext === '.java' && /@(?:Test|ParameterizedTest)\b/.test(text))
            || (ext === '.cs' && /\[(?:Fact|Theory|Test|TestMethod)\b/.test(text));
          if (isTest) {
            const skipped = /@(?:Disabled|Ignore)\b|Skip\s*=/.test(text);
            addCase(node, name, currentSuiteId, skipped);
            return;
          }
          if (/^(?:setUp|tearDown)$|@(?:BeforeEach|AfterEach|BeforeAll|AfterAll)\b/.test(text)) {
            setupHooks.add(name);
          }
        }
      }

      for (const child of node.namedChildren) visit(child, currentSuiteId);
    };

    visit(tree.rootNode);

    if (cases.length === 0) {
      fileDiagnostics.push({
        code: 'UNRECOGNIZED_TEST_DSL',
        path: filePath,
        message: `Conventional ${langConfig.framework} test file did not contain a statically recognized test declaration.`,
      });
    }

    const fileStatus = fileDiagnostics.some((item) => ['SYNTAX_RECOVERY', 'UNRECOGNIZED_TEST_DSL'].includes(item.code))
      ? 'partial'
      : 'parsed';

    return {
      file_path: filePath,
      package_path: packagePath,
      framework: langConfig.framework,
      status: fileStatus,
      suites,
      cases,
      helpers: [],
      setup_hooks: [...setupHooks].sort(),
      hook_contexts: [],
      diagnostics: fileDiagnostics,
    };
  } catch (error) {
    const issue: TestDiscoveryDiagnostic = {
      code: 'PARSER_UNAVAILABLE',
      path: filePath,
      message: error instanceof Error ? error.message : String(error),
    };
    return {
      file_path: filePath,
      package_path: packagePath,
      framework: langConfig.framework,
      status: 'partial',
      suites: [],
      cases: [],
      helpers: [],
      setup_hooks: [],
      hook_contexts: [],
      diagnostics: [issue],
    };
  } finally {
    tree?.delete();
    parser?.delete();
  }
}
function helperSourceCandidates(target: string): string[] {
  const extension = extname(target);
  if (!extension) {
    const extensions = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
    return [target, ...extensions.map((item) => `${target}${item}`), ...extensions.map((item) => resolve(target, `index${item}`))];
  }
  const substitutions: Record<string, string[]> = {
    '.js': ['.ts', '.tsx', '.js', '.jsx'],
    '.jsx': ['.tsx', '.jsx'],
    '.mjs': ['.mts', '.mjs'],
    '.cjs': ['.cts', '.cjs'],
  };
  const stem = target.slice(0, -extension.length);
  return (substitutions[extension] ?? [extension]).map((item) => `${stem}${item}`);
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
      const candidates = helperSourceCandidates(targetBase);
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
    const fileCandidate = testFileStatus(file.path, source);
    if (!fileCandidate.candidate) continue;
    const multiLangFile = await extractMultiLanguageTestFile(file.path, packagePath, source);
    if (multiLangFile) {
      packageFiles.push(multiLangFile);
      diagnostics.push(...multiLangFile.diagnostics.filter((item) => !diagnostics.includes(item)));
      continue;
    }
    const framework = frameworkFor(packageRunners, source);
    const fileDiagnostics: TestDiscoveryDiagnostic[] = [];
    if (!JS_TS_SUPPORTED_RUNNERS.has(framework) || !fileCandidate.supportedLanguage) {
      const issue: TestDiscoveryDiagnostic = {
        code: 'UNSUPPORTED_FRAMEWORK',
        path: file.path,
        message: framework === 'unsupported'
          ? `Test framework for package '${packageName ?? packagePath}' is not a supported JS/TS adapter.`
          : `Test runner/framework could not be established for this test source.`,
      };
      fileDiagnostics.push(issue); diagnostics.push(issue);
      packageFiles.push({ file_path: file.path, package_path: packagePath, framework: JS_TS_SUPPORTED_RUNNERS.has(framework) ? 'unsupported' : framework, status: 'unsupported', suites: [], cases: [], helpers: [], setup_hooks: [], diagnostics: fileDiagnostics });
      continue;
    }
    const lexed = tokenize(source);
    const calls = callSites(source, lexed.tokens);
    const fileAnalysis = await analyzeSource(file.path, source);
    if (fileAnalysis.status === 'degraded' || lexed.unmatched) {
      const issue: TestDiscoveryDiagnostic = { code: 'SYNTAX_RECOVERY', path: file.path, message: 'Test syntax recovery or unmatched delimiter was detected; declarations may be incomplete.' };
      fileDiagnostics.push(issue); diagnostics.push(issue);
    }
    if (fileAnalysis.status === 'unsupported') {
      const issue: TestDiscoveryDiagnostic = { code: 'PARSER_UNAVAILABLE', path: file.path, message: fileAnalysis.diagnostics[0]?.message ?? 'Parser coverage is unavailable for this test source.' };
      fileDiagnostics.push(issue); diagnostics.push(issue);
    }
    if (calls.length === 0) {
      const issue: TestDiscoveryDiagnostic = { code: 'UNRECOGNIZED_TEST_DSL', path: file.path, message: 'Conventional test file did not contain a statically recognized Bun test or suite declaration.' };
      fileDiagnostics.push(issue); diagnostics.push(issue);
    }
    const suiteCalls = calls.filter((call) => call.kind === 'suite');
    const suites: DiscoveredTestSuite[] = suiteCalls.map((call) => ({
      id: `${file.path}#suite@${call.start}`,
      name: call.name,
      name_status: call.nameStatus,
      file_path: file.path,
      location: locationFor(source, call.start, call.end),
      source_slice: source.slice(call.start, call.end),
      parent_suite_ids: suiteCalls.filter((parent) => parent.start < call.start && parent.end > call.end).map((parent) => `${file.path}#suite@${parent.start}`),
      declared_disposition: disposition(call),
    }));
    const testCalls = calls.filter((call) => call.kind === 'test');
    const cases: DiscoveredTestCase[] = [];
    const helperMap = new Map<string, DiscoveredTestHelper>();
    for (const call of testCalls) {
      const sourceSlice = source.slice(call.start, call.end);
      const helperNamesForCase = helperNames(sourceSlice);
      const references = await resolveHelpers(helperNamesForCase, file.path, fileAnalysis, workspaceRoot, packageRoot, maxBytes, helperCache, fileDiagnostics);
      references.forEach((item) => helperMap.set(item.name, item));
      const assertions = uniqueMatches(sourceSlice, [
        ['expect', /\bexpect\s*\(/], ['assert', /\bassert(?:\.[A-Za-z_$][\w$]*)?\s*\(/],
        ['matcher', /\.(?:toBe|toEqual|toMatch|toThrow|toContain|toHaveBeenCalled)\b/],
      ]);
      const mocks = uniqueMatches(sourceSlice, [
        ['Bun mock', /\bmock\.(?:module|restore|clearAllMocks|spyOn)\b/], ['spy', /\bspyOn\s*\(/],
        ['jest mock', /\bjest\.(?:fn|mock|spyOn)\b/], ['vitest mock', /\bvi\.(?:fn|mock|spyOn|stubGlobal)\b/],
        ['sinon', /\bsinon\.(?:stub|spy|mock)\b/],
      ]);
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
        && suite.id !== `${file.path}#suite@${call.start}`)
        .filter((suite) => {
          const suiteCall = suiteCalls.find((item) => suite.id === `${file.path}#suite@${item.start}`);
          return suiteCall && suiteCall.start < call.start && suiteCall.end > call.end;
        }).map((suite) => suite.id);
      const helperReferences = references.map((item) => ({
        name: item.name,
        resolution: item.resolution,
        ...(item.source_path ? { source_path: item.source_path } : {}),
        ...(item.source_slice ? { source_slice: item.source_slice } : {}),
      }));
      cases.push({
        id: `${file.path}#test@${call.start}`,
        name: call.name,
        name_status: call.nameStatus,
        file_path: file.path,
        location: locationFor(source, call.start, call.end),
        source_slice: sourceSlice,
        suite_ids: suiteIds,
        declared_disposition: dispositionValue,
        parameterized: call.parameterized,
        conditional,
        assertion_signals: assertions,
        action_signals: actionSignals,
        mock_signals: mocks,
        environment_signals: environments,
        context_classification: contextClass,
        helper_references: helperReferences,
        relevance_review: 'UNREVIEWED',
        execution_status: 'NOT_RUN',
        oracle_assessment: 'NOT_ASSESSED',
        junit_mapping: 'UNVERIFIED',
      });
      if (call.parameterized || call.nameStatus === 'dynamic') fileDiagnostics.push({ code: 'DYNAMIC_CASES', path: file.path, message: `Test declaration at line ${lineColumn(source, call.start).line} has dynamic or parameterized case expansion.` });
    }
    const setupNames = new Set<string>();
    const hookContexts: NonNullable<DiscoveredTestFile['hook_contexts']> = [];
    for (let index = 0; index < lexed.tokens.length - 1; index++) {
      const token = lexed.tokens[index];
      if (token.kind !== 'identifier' || !/^(?:before|after)(?:Each|All)$/.test(token.value)
        || lexed.tokens[index - 1]?.value === '.' || lexed.tokens[index + 1].value !== '(') continue;
      const close = matchingClose(lexed.tokens, index + 1);
      if (close === null) continue;
      const end = lexed.tokens[close].end;
      // A call inside a test body is not a suite lifecycle declaration.
      if (testCalls.some((call) => call.start < token.start && call.end >= end)) continue;
      setupNames.add(token.value);
      const slice = source.slice(token.start, end);
      const references = await resolveHelpers(helperNames(slice), file.path, fileAnalysis, workspaceRoot, packageRoot, maxBytes, helperCache, fileDiagnostics);
      references.forEach((item) => helperMap.set(item.name, item));
      hookContexts.push({
        name: token.value,
        location: locationFor(source, token.start, end),
        source_slice: slice,
        suite_ids: suiteCalls.filter((call) => call.start < token.start && call.end > end).map((call) => `${file.path}#suite@${call.start}`),
        helper_references: references,
      });
    }
    const setupHooks = [...setupNames].sort();
    const fileStatus = fileDiagnostics.some((item) => ['SYNTAX_RECOVERY', 'PARSER_UNAVAILABLE', 'FILE_TOO_LARGE', 'UNREADABLE', 'DYNAMIC_CASES', 'UNRESOLVED_HELPER', 'UNRECOGNIZED_TEST_DSL'].includes(item.code)) ? 'partial' : 'parsed';
    packageFiles.push({ file_path: file.path, package_path: packagePath, framework, status: fileStatus, suites, cases, helpers: [...helperMap.values()], setup_hooks: setupHooks, hook_contexts: hookContexts, diagnostics: fileDiagnostics });
    diagnostics.push(...fileDiagnostics.filter((item) => !diagnostics.includes(item)));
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
