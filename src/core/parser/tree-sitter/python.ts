import type Parser from 'web-tree-sitter';
import type { SourceAnalysis, SourceSymbol, SourceSymbolKind } from './types';

function location(start: Parser.Point, end: Parser.Point): SourceSymbol['location'] {
  return {
    start_line: start.row + 1,
    start_column: start.column + 1,
    end_line: end.row + 1,
    end_column: end.column + 1,
  };
}

function isScope(node: Parser.SyntaxNode): boolean {
  return node.type === 'function_definition' || node.type === 'class_definition';
}

function declarationKind(node: Parser.SyntaxNode, parentKind?: SourceSymbolKind): SourceSymbolKind | null {
  if (node.type === 'class_definition') return 'class';
  if (node.type !== 'function_definition') return null;
  return parentKind === 'class' ? 'method' : 'function';
}

export function extractPythonAnalysis(filePath: string, root: Parser.SyntaxNode): Pick<SourceAnalysis, 'symbols' | 'relations'> {
  const symbols: SourceSymbol[] = [];
  const symbolByRange = new Map<string, SourceSymbol>();
  const methodReceiverById = new Map<string, string>();
  const parents: Array<{ name: string; kind: SourceSymbolKind }> = [];

  const collectDeclarations = (node: Parser.SyntaxNode): void => {
    const kind = declarationKind(node, parents.at(-1)?.kind);
    const nameNode = node.childForFieldName('name');
    const name = nameNode?.text.trim();
    let symbol: SourceSymbol | undefined;
    if (kind && name) {
      const qualifiedName = [...parents.map((parent) => parent.name), name].join('.');
      const body = node.childForFieldName('body');
      const signature = body ? node.text.slice(0, body.startIndex - node.startIndex).trim() : undefined;
      symbol = {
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
      };
      symbols.push(symbol);
      symbolByRange.set(`${node.startIndex}:${node.endIndex}`, symbol);
      const nonInstanceDecorator = node.parent?.type === 'decorated_definition'
        && node.parent.namedChildren.some((child) => child.type === 'decorator' && /(?:^|[@.])(?:classmethod|staticmethod)\b/.test(child.text));
      if (symbol.kind === 'method' && !nonInstanceDecorator) {
        const firstParameter = node.childForFieldName('parameters')?.namedChildren[0];
        const receiver = firstParameter?.type === 'identifier'
          ? firstParameter
          : firstParameter?.childForFieldName('name') ?? firstParameter?.namedChildren[0];
        if (receiver?.type === 'identifier') methodReceiverById.set(symbol.id, receiver.text);
      }
    }

    if (isScope(node) && symbol) parents.push({ name: symbol.name, kind: symbol.kind });
    for (const child of node.namedChildren) collectDeclarations(child);
    if (isScope(node) && symbol) parents.pop();
  };
  collectDeclarations(root);

  const symbolsByName = new Map<string, SourceSymbol[]>();
  for (const symbol of symbols) {
    const matches = symbolsByName.get(symbol.name) ?? [];
    matches.push(symbol);
    symbolsByName.set(symbol.name, matches);
  }
  const localBindings = new Map<string, Set<string>>();
  const moduleBindings = new Set<string>();
  const wildcardOwners = new Set<string>();
  let moduleHasWildcardImport = false;
  const collectImportBindings = (node: Parser.SyntaxNode, names: Set<string>): boolean => {
    const children = node.namedChildren;
    const imported = node.type === 'import_from_statement' ? children.slice(1) : children;
    let wildcard = false;
    for (const item of imported) {
      if (item.type === 'wildcard_import') {
        wildcard = true;
      } else if (item.type === 'aliased_import') {
        const alias = item.namedChildren.at(-1);
        const importedName = item.namedChildren[0];
        if (alias?.type === 'identifier') names.add(alias.text);
        else if (importedName) names.add(importedName.type === 'dotted_name' ? importedName.text.split('.')[0] : importedName.text);
      } else if (item.type === 'dotted_name') {
        names.add(item.text.split('.')[0]);
      } else if (item.type === 'identifier') {
        names.add(item.text);
      }
    }
    return wildcard;
  };
  const collectParameterBindings = (node: Parser.SyntaxNode, names: Set<string>): void => {
    if (node.type === 'identifier') {
      names.add(node.text);
      return;
    }
    if (['typed_parameter', 'default_parameter', 'list_splat_pattern', 'dictionary_splat_pattern'].includes(node.type)) {
      const name = node.childForFieldName('name') ?? node.namedChildren[0];
      if (name) collectParameterBindings(name, names);
      return;
    }
    for (const child of node.namedChildren) collectParameterBindings(child, names);
  };
  const collectBoundIdentifiers = (node: Parser.SyntaxNode, names: Set<string>): void => {
    if (node.type === 'identifier') names.add(node.text);
    else for (const child of node.namedChildren) collectBoundIdentifiers(child, names);
  };
  const collectBindings = (node: Parser.SyntaxNode, currentOwner?: SourceSymbol): void => {
    if (isScope(node)) {
      const symbol = symbolByRange.get(`${node.startIndex}:${node.endIndex}`);
      if (symbol) {
        const names = new Set<string>();
        const parameters = node.childForFieldName('parameters');
        if (parameters) collectParameterBindings(parameters, names);
        const body = node.childForFieldName('body');
        const scanBody = (child: Parser.SyntaxNode): void => {
          if (child !== body && isScope(child)) return;
          if (child.type === 'import_statement' || child.type === 'import_from_statement') {
            if (collectImportBindings(child, names)) wildcardOwners.add(symbol.id);
          }
          if (child.type === 'assignment' || child.type === 'augmented_assignment' || child.type === 'named_expression') {
            const left = child.childForFieldName('left') ?? child.childForFieldName('name');
            if (left) collectBoundIdentifiers(left, names);
          }
          for (const nested of child.namedChildren) scanBody(nested);
        };
        if (body) scanBody(body);
        localBindings.set(symbol.id, names);
        currentOwner = symbol;
      }
    } else if (!currentOwner) {
      if (node.type === 'import_statement' || node.type === 'import_from_statement') {
        if (collectImportBindings(node, moduleBindings)) moduleHasWildcardImport = true;
      } else if (node.type === 'assignment' || node.type === 'augmented_assignment' || node.type === 'named_expression') {
        const left = node.childForFieldName('left') ?? node.childForFieldName('name');
        if (left) collectBoundIdentifiers(left, moduleBindings);
      }
    }
    for (const child of node.namedChildren) collectBindings(child, currentOwner);
  };
  collectBindings(root);

  const relations: SourceAnalysis['relations'] = [];
  const owners: SourceSymbol[] = [];
  const collectCalls = (node: Parser.SyntaxNode): void => {
    const owner = symbolByRange.get(`${node.startIndex}:${node.endIndex}`);
    const callableOwner = owner && (owner.kind === 'function' || owner.kind === 'method') ? owner : undefined;
    if (node.type === 'call' && owners.length > 0) {
      const from = owners.at(-1)!;
      const callee = node.childForFieldName('function');
      if (callee) {
        const isIdentifier = callee.type === 'identifier';
        const receiver = methodReceiverById.get(from.id);
        const isInstanceMethodCall = callee.type === 'attribute' && !!receiver && callee.childForFieldName('object')?.text === receiver;
        const targetName = isIdentifier
          ? callee.text
          : isInstanceMethodCall
            ? callee.childForFieldName('attribute')?.text ?? callee.text
            : callee.text;
        const className = from.kind === 'method' ? from.qualified_name.split('.').slice(0, -1).join('.') : '';
        const possible = isInstanceMethodCall
          ? symbols.filter((candidate) => candidate.kind === 'method' && candidate.qualified_name === `${className}.${targetName}`)
          : isIdentifier
            ? (symbolsByName.get(targetName) ?? []).filter((candidate) => candidate.kind === 'function' && !candidate.qualified_name.includes('.'))
            : [];
        const shadowed = localBindings.get(from.id)?.has(targetName) || moduleBindings.has(targetName);
        const wildcardImport = isIdentifier && (moduleHasWildcardImport || wildcardOwners.has(from.id));
        const canResolve = possible.length === 1 && (isInstanceMethodCall || !shadowed && !wildcardImport);
        relations.push({
          from_symbol_id: from.id,
          to_symbol_id: canResolve ? possible[0].id : null,
          target_name: targetName,
          kind: 'calls',
          origin: location(node.startPosition, node.endPosition),
          resolution: canResolve ? 'resolved' : possible.length > 1 ? 'ambiguous' : 'unresolved',
        });
      }
    }
    if (callableOwner) owners.push(callableOwner);
    for (const child of node.namedChildren) collectCalls(child);
    if (callableOwner) owners.pop();
  };
  collectCalls(root);

  return { symbols, relations };
}
