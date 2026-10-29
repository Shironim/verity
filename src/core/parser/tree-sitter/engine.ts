import Parser from 'web-tree-sitter';
import { readFile, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getTreeSitterCapability } from './capabilities';
import type { ParserDiagnostic, SourceAnalysis, SourceLocation, SourceSymbol, SourceSymbolKind } from './types';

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

async function loadLanguage(grammar: string): Promise<Parser.Language> {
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

function collectCallRelations(root: Parser.SyntaxNode, symbols: SourceSymbol[]): SourceAnalysis['relations'] {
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
    if (node.type === 'formal_parameters' || node.type === 'import_statement') {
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
        const matches = (declarations.get(targetName) ?? []).filter((candidate) =>
          candidate.kind === 'function' && candidate.qualified_name === candidate.name
        );
        const canResolve = isDirectIdentifier && matches.length === 1 && !shadowedNames.has(targetName);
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

function unsupported(filePath: string, language: string | null, diagnostic: ParserDiagnostic): SourceAnalysis {
  return {
    file_path: filePath,
    language,
    status: 'unsupported',
    extraction: { method: 'unsupported', coverage: 'none' },
    symbols: [],
    relations: [],
    diagnostics: [diagnostic],
  };
}

export async function analyzeSource(filePath: string, content: string): Promise<SourceAnalysis> {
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
    const symbols = collectSymbols(filePath, tree.rootNode);
    const diagnostics: ParserDiagnostic[] = tree.rootNode.hasError
      ? [{ code: 'syntax_recovery', message: 'Grammar recovered from syntax errors; extracted declarations may be incomplete.' }]
      : [];
    return {
      file_path: filePath,
      language: capability.language,
      status: diagnostics.length ? 'degraded' : 'parsed',
      extraction: { method: 'tree-sitter', coverage: 'partial' },
      symbols,
      relations: collectCallRelations(tree.rootNode, symbols),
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
