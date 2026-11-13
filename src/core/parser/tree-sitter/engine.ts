import { moduleCandidates } from '../module-resolution';
import Parser from 'web-tree-sitter';
import { readFile, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getTreeSitterCapability } from './capabilities';
import { extractPolyglotAnalysis } from './polyglot';
import { extractPythonAnalysis } from './python';
import type { ParserDiagnostic, SourceAnalysis, SourceLocation, SourceSymbol, SourceSymbolKind, WorkspaceSourceFile } from './types';

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
let runtimeInitialization: Promise<void> | undefined;
const loadedLanguages = new Map<string, Promise<Parser.Language>>();

function locateAsset(packageName: string, assetPath: string): string | null {
  const searchRoots = [moduleDirectory, process.cwd()];
  const visited = new Set<string>();
  for (const start of searchRoots) {
    let current = resolve(start);
    while (!visited.has(current)) {
      visited.add(current);
      const candidate = join(current, 'node_modules', packageName, assetPath);
      if (existsSync(candidate)) return candidate;
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return null;
}

async function initializeRuntime(): Promise<void> {
  if (!runtimeInitialization) {
    runtimeInitialization = (async () => {
      const runtimeWasm = locateAsset('web-tree-sitter', 'tree-sitter.wasm');
      if (!runtimeWasm) throw new Error('web-tree-sitter runtime WASM asset is missing.');
      await Parser.init({ locateFile: () => runtimeWasm });
    })().catch((error: unknown) => {
      runtimeInitialization = undefined;
      throw error;
    });
  }
  await runtimeInitialization;
}

export async function loadLanguage(grammar: string): Promise<Parser.Language> {
  const cached = loadedLanguages.get(grammar);
  if (cached) return cached;

  const loading = (async () => {
    await initializeRuntime();
    const grammarWasm = locateAsset('tree-sitter-wasms', `out/tree-sitter-${grammar}.wasm`);
    if (!grammarWasm) throw new Error(`Tree-sitter grammar asset is missing: ${grammar}`);
    const grammarBytes = new Uint8Array(await readFile(grammarWasm));
    return Parser.Language.load(grammarBytes);
  })();
  loadedLanguages.set(grammar, loading);
  try {
    return await loading;
  } catch (error) {
    loadedLanguages.delete(grammar);
    throw error;
  }
}

function location(start: Parser.Point, end: Parser.Point): SourceLocation {
  return {
    start_line: start.row + 1,
    start_column: start.column + 1,
    end_line: end.row + 1,
    end_column: end.column + 1,
  };
}

function nodeName(node: Parser.SyntaxNode): string | null {
  const name = node.childForFieldName('name');
  if (name) return name.text.trim() || null;
  return null;
}

function bindingNames(pattern: Parser.SyntaxNode): string[] {
  if (pattern.type === 'identifier' || pattern.type === 'shorthand_property_identifier_pattern') {
    return [pattern.text.trim()].filter(Boolean);
  }
  if (pattern.type === 'pair_pattern') {
    const value = pattern.childForFieldName('value');
    return value ? bindingNames(value) : [];
  }
  if (pattern.type === 'assignment_pattern' || pattern.type === 'object_assignment_pattern') {
    const left = pattern.childForFieldName('left');
    return left ? bindingNames(left) : [];
  }
  if (!['object_pattern', 'array_pattern', 'rest_pattern'].includes(pattern.type)) return [];
  return pattern.namedChildren.flatMap(bindingNames);
}

function namesForSymbol(node: Parser.SyntaxNode): string[] {
  if (node.type === 'variable_declarator') {
    const name = node.childForFieldName('name') ?? node.namedChildren[0];
    if (!name) return [];
    return name.type === 'identifier' ? [name.text.trim()] : bindingNames(name);
  }
  const name = nodeName(node);
  return name ? [name] : [];
}

function isCallable(kind: SourceSymbolKind): boolean {
  return kind === 'function' || kind === 'method';
}

function nodeRangeKey(node: Parser.SyntaxNode): string {
  return `${node.startIndex}:${node.endIndex}`;
}

function kindForNode(node: Parser.SyntaxNode): SourceSymbolKind | null {
  switch (node.type) {
    case 'function_declaration':
    case 'generator_function_declaration': return 'function';
    case 'method_definition': return 'method';
    case 'class_declaration': return 'class';
    case 'interface_declaration': return 'interface';
    case 'type_alias_declaration': return 'type';
    case 'enum_declaration': return 'enum';
    case 'method_signature': return 'method';
    case 'public_field_definition':
    case 'property_signature': return 'variable';
    case 'variable_declarator': {
      const value = node.childForFieldName('value');
      return value && ['arrow_function', 'function_expression', 'generator_function'].includes(value.type)
        ? 'function'
        : 'variable';
    }
    case 'lexical_declaration':
    case 'variable_declaration': return null;
    default: return null;
  }
}

function collectSymbols(filePath: string, root: Parser.SyntaxNode): SourceSymbol[] {
  const symbols: SourceSymbol[] = [];
  const parents: Array<{ name: string; kind: SourceSymbolKind }> = [];

  const visit = (node: Parser.SyntaxNode): void => {
    const kind = kindForNode(node);
    const names = kind ? namesForSymbol(node) : [];
    if (kind && names.length > 0) {
      const bodyNode = node.childForFieldName('body');
      const signature = bodyNode
        ? node.text.slice(0, bodyNode.startIndex - node.startIndex).trim()
        : undefined;
      for (const name of names) {
        const qualifiedName = [...parents.map((parent) => parent.name), name].join('.');
        symbols.push({
          id: `${filePath}#${qualifiedName}@${node.startIndex}-${node.endIndex}`,
          declaration_range: { start_byte: node.startIndex, end_byte: node.endIndex },
          file_path: filePath,
          name,
          qualified_name: qualifiedName,
          kind,
          declaration: node.text,
          source_slice: node.text,
          ...(signature ? { signature } : {}),
          location: location(node.startPosition, node.endPosition),
        });
      }
    }

    const pushesScope = names.length === 1 && !!kind && (
      kind === 'class' || kind === 'interface' || isCallable(kind)
    );
    if (pushesScope && kind) parents.push({ name: names[0], kind });
    for (const child of node.namedChildren) visit(child);
    if (pushesScope) parents.pop();
  };

  visit(root);
  return symbols;
}

function collectCallRelations(root: Parser.SyntaxNode, symbols: SourceSymbol[], resolveImports: boolean): SourceAnalysis['relations'] {
  const declarations = new Map<string, SourceSymbol[]>();
  const symbolsByRange = new Map(symbols.map((symbol) => [
    `${symbol.declaration_range.start_byte}:${symbol.declaration_range.end_byte}`,
    symbol,
  ]));
  const shadowedNames = new Set<string>();
  for (const symbol of symbols) {
    const candidates = declarations.get(symbol.name) ?? [];
    candidates.push(symbol);
    declarations.set(symbol.name, candidates);
    if (symbol.kind === 'variable') shadowedNames.add(symbol.name);
  }

  const collectShadowedNames = (node: Parser.SyntaxNode): void => {
    if (node.type === 'formal_parameters' || (!resolveImports && node.type === 'import_statement')) {
      const collectIdentifiers = (child: Parser.SyntaxNode): void => {
        if (child.type === 'identifier') shadowedNames.add(child.text);
        for (const nested of child.namedChildren) collectIdentifiers(nested);
      };
      collectIdentifiers(node);
    }
    for (const child of node.namedChildren) collectShadowedNames(child);
  };
  collectShadowedNames(root);

  const relations: SourceAnalysis['relations'] = [];
  const owners: SourceSymbol[] = [];

  const visit = (node: Parser.SyntaxNode): void => {
    const isCall = node.type === 'call_expression';
    if (isCall) {
      const callee = node.childForFieldName('function');
      const fromSymbol = owners.at(-1);
      if (callee && fromSymbol) {
        const isDirectIdentifier = callee.type === 'identifier';
        const targetName = isDirectIdentifier
          ? callee.text
          : callee.type === 'member_expression'
            ? callee.childForFieldName('property')?.text ?? callee.text
            : callee.text;
        const isThisMember = callee.type === 'member_expression'
          && callee.childForFieldName('object')?.text === 'this';
        const matches = isThisMember
          ? symbols.filter((candidate) => candidate.kind === 'method'
            && candidate.qualified_name === `${fromSymbol.qualified_name.split('.').slice(0, -1).join('.')}.${targetName}`)
          : (declarations.get(targetName) ?? []).filter((candidate) =>
            candidate.kind === 'function' && candidate.qualified_name === candidate.name
          );
        const canResolve = (isDirectIdentifier || isThisMember) && matches.length === 1
          && (isThisMember || !shadowedNames.has(targetName));
        relations.push({
          from_symbol_id: fromSymbol.id,
          to_symbol_id: canResolve ? matches[0].id : null,
          target_name: targetName,
          kind: 'calls',
          origin: location(node.startPosition, node.endPosition),
          resolution: canResolve ? 'resolved' : matches.length > 1 ? 'ambiguous' : 'unresolved',
        });
      }
    }

    const candidateOwner = symbolsByRange.get(nodeRangeKey(node));
    const owningSymbol = candidateOwner && isCallable(candidateOwner.kind) ? candidateOwner : undefined;
    if (owningSymbol) owners.push(owningSymbol);
    for (const child of node.namedChildren) visit(child);
    if (owningSymbol) owners.pop();
  };

  visit(root);
  return relations;
}

function stringValue(node: Parser.SyntaxNode | null): string | null {
  if (!node || node.type !== 'string') return null;
  return node.text.slice(1, -1);
}

function moduleMetadata(root: Parser.SyntaxNode, symbols: SourceSymbol[]): Pick<SourceAnalysis, 'imports' | 'exports'> {
  const imports: SourceAnalysis['imports'] = [];
  const exports = new Map<string, string>();
  const shadowedNames = new Set(symbols.filter((symbol) => symbol.kind === 'variable').map((symbol) => symbol.name));
  const visitParameters = (node: Parser.SyntaxNode): void => {
    if (node.type === 'formal_parameters') {
      const collect = (child: Parser.SyntaxNode): void => {
        if (child.type === 'identifier') shadowedNames.add(child.text);
        for (const nested of child.namedChildren) collect(nested);
      };
      collect(node);
    }
    for (const child of node.namedChildren) visitParameters(child);
  };
  visitParameters(root);
  for (const statement of root.namedChildren) {
    if (statement.type === 'import_statement') {
      const source = stringValue(statement.childForFieldName('source'));
      const clause = statement.namedChildren.find((child) => child.type === 'import_clause');
      if (!source) continue;
      if (!clause) {
        imports.push({ source, imported_name: '*', local_name: '', shadowed: false });
        continue;
      }
      for (const child of clause.namedChildren) {
        if (child.type === 'identifier') imports.push({ source, imported_name: 'default', local_name: child.text, shadowed: false });
        if (child.type === 'namespace_import') {
          const local = child.namedChildren.at(-1);
          if (local) imports.push({ source, imported_name: '*', local_name: local.text, shadowed: false });
        }
        if (child.type === 'named_imports') {
          for (const specifier of child.namedChildren.filter((item) => item.type === 'import_specifier')) {
            const imported = specifier.childForFieldName('name');
            const local = specifier.childForFieldName('alias') ?? imported;
            if (imported && local) imports.push({ source, imported_name: imported.text, local_name: local.text, shadowed: false });
          }
        }
      }
    }
    if (statement.type !== 'export_statement') continue;
    const declaration = statement.childForFieldName('declaration');
    if (declaration) {
      const isDefault = /^export\s+default\b/.test(statement.text);
      for (const symbol of symbols) {
        if (symbol.declaration_range.start_byte >= declaration.startIndex
          && symbol.declaration_range.end_byte <= declaration.endIndex
          && !symbol.qualified_name.includes('.')) exports.set(isDefault ? 'default' : symbol.name, symbol.id);
      }
      continue;
    }
    const reexportSource = stringValue(statement.childForFieldName('source'));
    if (reexportSource) {
      imports.push({ source: reexportSource, imported_name: '*', local_name: '', shadowed: false });
      continue;
    }
    for (const clause of statement.namedChildren.filter((item) => item.type === 'export_clause')) {
      for (const specifier of clause.namedChildren.filter((item) => item.type === 'export_specifier')) {
        const exported = specifier.childForFieldName('alias') ?? specifier.childForFieldName('name');
        const local = specifier.childForFieldName('name') ?? exported;
        const symbol = symbols.find((item) => item.name === local?.text && !item.qualified_name.includes('.'));
        if (exported && symbol) exports.set(exported.text, symbol.id);
      }
    }
  }
  const visitDynamicCalls = (node: Parser.SyntaxNode): void => {
    if (node.type === 'call_expression') {
      const fn = node.childForFieldName('function');
      if (fn && (fn.type === 'import' || (fn.type === 'identifier' && fn.text === 'require'))) {
        const firstArg = node.childForFieldName('arguments')?.namedChildren[0];
        const source = stringValue(firstArg ?? null);
        if (source && !imports.some((item) => item.source === source && item.local_name === '')) {
          imports.push({ source, imported_name: '*', local_name: '', shadowed: false });
        }
      }
    }
    for (const child of node.namedChildren) visitDynamicCalls(child);
  };
  visitDynamicCalls(root);
  return {
    imports: imports.map((binding) => ({ ...binding, shadowed: shadowedNames.has(binding.local_name) })),
    exports: [...exports].map(([name, symbol_id]) => ({ name, symbol_id })),
  };
}

export async function analyzeWorkspaceSources(files: WorkspaceSourceFile[]): Promise<SourceAnalysis[]> {
  const analyses = await Promise.all(files.map((file) => analyzeSourceInternal(file.file_path, file.content, true)));
  const byPath = new Map(analyses.map((analysis) => [posix.normalize(analysis.file_path), analysis]));
  for (const analysis of analyses) {
    for (const relation of analysis.relations) {
      const binding = analysis.imports.find((item) => item.local_name === relation.target_name && !item.shadowed);
      if (!binding) continue;
      const modules = (binding.source.startsWith('.') ? moduleCandidates(posix.normalize(posix.join(posix.dirname(analysis.file_path), binding.source))) : [])
        .map((path) => byPath.get(path)).filter((item): item is SourceAnalysis => !!item);
      const targets = modules.flatMap((module) => {
        const entry = module.exports.find((item) => item.name === binding.imported_name);
        const symbol = entry && module.symbols.find((item) => item.id === entry.symbol_id);
        return symbol ? [symbol] : [];
      });
      relation.to_symbol_id = targets.length === 1 ? targets[0].id : null;
      relation.resolution = targets.length === 1 ? 'resolved' : targets.length > 1 ? 'ambiguous' : 'unresolved';
    }
  }
  return analyses;
}

function unsupported(filePath: string, language: string | null, diagnostic: ParserDiagnostic): SourceAnalysis {
  return {
    file_path: filePath,
    language,
    status: 'unsupported',
    extraction: { method: 'unsupported', coverage: 'none' },
    symbols: [],
    relations: [],
    imports: [],
    exports: [],
    diagnostics: [diagnostic],
  };
}

async function analyzeSourceInternal(filePath: string, content: string, resolveImports = false, inspectSyntax?: (root: Parser.SyntaxNode) => void): Promise<SourceAnalysis> {
  const capability = getTreeSitterCapability(filePath);
  if (!capability) return unsupported(filePath, null, {
    code: 'grammar_unsupported',
    message: `No Tree-sitter grammar is registered for '${extname(filePath) || filePath}'.`,
  });
  if (!capability.extractor) return unsupported(filePath, capability.language, {
    code: 'extractor_unavailable',
    message: `The ${capability.language} grammar is available, but Verity has no registered symbol extractor yet.`,
  });

  let parser: Parser | undefined;
  let tree: Parser.Tree | undefined;
  try {
    const language = await loadLanguage(capability.grammar);
    parser = new Parser();
    parser.setLanguage(language);
    tree = parser.parse(content);
    inspectSyntax?.(tree.rootNode);
    const pythonAnalysis = capability.extractor === 'python' ? extractPythonAnalysis(filePath, tree.rootNode) : null;
    const polyglotAnalysis = ['go', 'rust', 'php', 'java', 'csharp'].includes(capability.extractor)
      ? extractPolyglotAnalysis(filePath, capability.extractor as 'go' | 'rust' | 'php' | 'java' | 'csharp', tree.rootNode)
      : null;
    const specialized = pythonAnalysis ?? polyglotAnalysis;
    const symbols = specialized?.symbols ?? collectSymbols(filePath, tree.rootNode);
    const moduleInfo = capability.extractor === 'typescript-javascript'
      ? moduleMetadata(tree.rootNode, symbols)
      : { imports: [], exports: [] };
    const diagnostics: ParserDiagnostic[] = tree.rootNode.hasError
      ? [{ code: 'syntax_recovery', message: 'Grammar recovered from syntax errors; extracted declarations may be incomplete.' }]
      : [];
    return {
      file_path: filePath,
      language: capability.language,
      status: diagnostics.length ? 'degraded' : 'parsed',
      extraction: { method: 'tree-sitter', coverage: 'partial' },
      symbols,
      relations: specialized?.relations ?? collectCallRelations(tree.rootNode, symbols, resolveImports),
      ...moduleInfo,
      diagnostics,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = message.includes('grammar asset is missing')
      ? 'grammar_missing'
      : message.includes('runtime WASM asset is missing')
        ? 'runtime_unavailable'
        : 'parse_failed';
    return unsupported(filePath, capability.language, { code, message });
  } finally {
    tree?.delete();
    parser?.delete();
  }
}

export async function analyzeSource(filePath: string, content: string): Promise<SourceAnalysis> {
  return analyzeSourceInternal(filePath, content);
}

/** Inspect syntax within the same bounded parse; nodes must not escape this callback. */
export async function analyzeSourceWithSyntax(filePath: string, content: string, inspectSyntax: (root: Parser.SyntaxNode) => void): Promise<SourceAnalysis> {
  return analyzeSourceInternal(filePath, content, false, inspectSyntax);
}

export async function inspectWorkspaceSource(filePath: string, rootDir: string = process.cwd()): Promise<SourceAnalysis> {
  const workspaceRoot = await realpath(rootDir);
  const requestedPath = isAbsolute(filePath) ? resolve(filePath) : resolve(workspaceRoot, filePath);
  const actualPath = await realpath(requestedPath);
  const pathFromRoot = relative(workspaceRoot, actualPath);
  if (!pathFromRoot || pathFromRoot === '..' || pathFromRoot.startsWith(`..${sep}`)) {
    throw new Error('Source inspection path must stay inside the project root.');
  }
  const content = await readFile(actualPath, 'utf8');
  return analyzeSource(pathFromRoot.split(sep).join('/'), content);
}
