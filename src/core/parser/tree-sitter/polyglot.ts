import type Parser from 'web-tree-sitter';
import type { SourceAnalysis, SourceLocation, SourceSymbol, SourceSymbolKind } from './types';

function location(start: Parser.Point, end: Parser.Point): SourceLocation {
  return {
    start_line: start.row + 1,
    start_column: start.column + 1,
    end_line: end.row + 1,
    end_column: end.column + 1,
  };
}

function signatureBeforeBody(node: Parser.SyntaxNode): string | undefined {
  const body = node.childForFieldName('body') ?? node.namedChildren.find((child) =>
    ['block', 'declaration_list', 'field_declaration_list', 'class_body', 'interface_body', 'enum_body'].includes(child.type),
  );
  if (!body) return undefined;
  return node.text.slice(0, body.startIndex - node.startIndex).trim() || undefined;
}

function cleanTypeName(raw: string): string {
  return raw.replace(/^[*&\s]+/, '').replace(/<.*$/, '').trim();
}

export function extractPolyglotAnalysis(
  filePath: string,
  extractor: 'go' | 'rust' | 'php' | 'java' | 'csharp',
  root: Parser.SyntaxNode,
): Pick<SourceAnalysis, 'symbols' | 'relations'> {
  const symbols: SourceSymbol[] = [];
  const symbolByRange = new Map<string, SourceSymbol>();
  const receiverTypeBySymbolId = new Map<string, string>();
  const parents: Array<{ name: string; kind: SourceSymbolKind }> = [];

  const registerSymbol = (
    node: Parser.SyntaxNode,
    name: string,
    kind: SourceSymbolKind,
    explicitParentName?: string,
  ): SourceSymbol => {
    const scopeNames = explicitParentName ? [explicitParentName] : parents.map((p) => p.name);
    const qualifiedName = [...scopeNames, name].join('.');
    const signature = signatureBeforeBody(node);
    const symbol: SourceSymbol = {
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
    return symbol;
  };

  const collectDeclarations = (node: Parser.SyntaxNode): void => {
    let pushedScope = false;

    if (extractor === 'go') {
      if (node.type === 'type_spec') {
        const name = node.childForFieldName('name')?.text.trim();
        const typeNode = node.childForFieldName('type');
        if (name) {
          const kind: SourceSymbolKind = typeNode?.type === 'interface_type'
            ? 'interface'
            : typeNode?.type === 'struct_type'
              ? 'class'
              : 'type';
          registerSymbol(node, name, kind);
        }
      } else if (node.type === 'function_declaration') {
        const name = node.childForFieldName('name')?.text.trim();
        if (name) {
          const sym = registerSymbol(node, name, 'function');
          parents.push({ name: sym.name, kind: sym.kind });
          pushedScope = true;
        }
      } else if (node.type === 'method_declaration') {
        const name = node.childForFieldName('name')?.text.trim();
        const receiver = node.childForFieldName('receiver');
        const paramDecl = receiver?.namedChildren.find((c) => c.type === 'parameter_declaration');
        const receiverTypeNode = paramDecl?.childForFieldName('type') ?? paramDecl?.namedChildren.at(-1);
        const receiverType = receiverTypeNode ? cleanTypeName(receiverTypeNode.text) : undefined;
        if (name) {
          const sym = registerSymbol(node, name, 'method', receiverType);
          if (receiverType) receiverTypeBySymbolId.set(sym.id, receiverType);
          parents.push({ name: sym.qualified_name, kind: sym.kind });
          pushedScope = true;
        }
      }
    } else if (extractor === 'rust') {
      if (node.type === 'struct_item') {
        const name = node.childForFieldName('name')?.text.trim();
        if (name) registerSymbol(node, name, 'class');
      } else if (node.type === 'enum_item') {
        const name = node.childForFieldName('name')?.text.trim();
        if (name) registerSymbol(node, name, 'enum');
      } else if (node.type === 'trait_item') {
        const name = node.childForFieldName('name')?.text.trim();
        if (name) {
          const sym = registerSymbol(node, name, 'interface');
          parents.push({ name: sym.name, kind: sym.kind });
          pushedScope = true;
        }
      } else if (node.type === 'type_item') {
        const name = node.childForFieldName('name')?.text.trim();
        if (name) registerSymbol(node, name, 'type');
      } else if (node.type === 'impl_item') {
        const typeNode = node.childForFieldName('type');
        const implType = typeNode ? cleanTypeName(typeNode.text) : undefined;
        if (implType) {
          parents.push({ name: implType, kind: 'class' });
          pushedScope = true;
        }
      } else if (node.type === 'function_item' || node.type === 'function_signature_item') {
        const name = node.childForFieldName('name')?.text.trim();
        if (name) {
          const inImplOrTrait = parents.some((p) => p.kind === 'class' || p.kind === 'interface');
          const sym = registerSymbol(node, name, inImplOrTrait ? 'method' : 'function');
          if (inImplOrTrait) {
            const ownerType = parents.findLast((p) => p.kind === 'class' || p.kind === 'interface')?.name;
            if (ownerType) receiverTypeBySymbolId.set(sym.id, ownerType);
          }
          parents.push({ name: sym.name, kind: sym.kind });
          pushedScope = true;
        }
      }
    } else if (extractor === 'php' || extractor === 'java' || extractor === 'csharp') {
      if (node.type === 'class_declaration' || node.type === 'struct_declaration' || node.type === 'record_declaration') {
        const name = node.childForFieldName('name')?.text.trim();
        if (name) {
          const sym = registerSymbol(node, name, 'class');
          parents.push({ name: sym.name, kind: 'class' });
          pushedScope = true;
        }
      } else if (node.type === 'interface_declaration' || node.type === 'trait_declaration') {
        const name = node.childForFieldName('name')?.text.trim();
        if (name) {
          const sym = registerSymbol(node, name, 'interface');
          parents.push({ name: sym.name, kind: 'interface' });
          pushedScope = true;
        }
      } else if (node.type === 'enum_declaration') {
        const name = node.childForFieldName('name')?.text.trim();
        if (name) {
          const sym = registerSymbol(node, name, 'enum');
          parents.push({ name: sym.name, kind: 'enum' });
          pushedScope = true;
        }
      } else if (node.type === 'method_declaration' || node.type === 'function_definition') {
        const name = node.childForFieldName('name')?.text.trim();
        if (name) {
          const inType = parents.some((p) => p.kind === 'class' || p.kind === 'interface' || p.kind === 'enum');
          const sym = registerSymbol(node, name, inType ? 'method' : 'function');
          if (inType) {
            const ownerType = parents.findLast((p) => p.kind === 'class' || p.kind === 'interface' || p.kind === 'enum')?.name;
            if (ownerType) receiverTypeBySymbolId.set(sym.id, ownerType);
          }
          parents.push({ name: sym.name, kind: sym.kind });
          pushedScope = true;
        }
      }
    }

    for (const child of node.namedChildren) collectDeclarations(child);
    if (pushedScope) parents.pop();
  };

  collectDeclarations(root);

  const symbolsByName = new Map<string, SourceSymbol[]>();
  for (const sym of symbols) {
    const list = symbolsByName.get(sym.name) ?? [];
    list.push(sym);
    symbolsByName.set(sym.name, list);
  }

  const relations: SourceAnalysis['relations'] = [];
  const callableOwners: SourceSymbol[] = [];

  const extractCallTarget = (node: Parser.SyntaxNode, owner: SourceSymbol): { targetName: string; isSelfCall: boolean; isDirect: boolean } | null => {
    if (extractor === 'go' && node.type === 'call_expression') {
      const fn = node.childForFieldName('function');
      if (!fn) return null;
      if (fn.type === 'identifier') return { targetName: fn.text, isSelfCall: false, isDirect: true };
      if (fn.type === 'selector_expression') {
        const field = fn.childForFieldName('field')?.text ?? fn.text;
        const operand = fn.childForFieldName('operand')?.text ?? '';
        const isSelf = receiverTypeBySymbolId.has(owner.id) && !operand.includes('.');
        return { targetName: field, isSelfCall: isSelf, isDirect: false };
      }
    } else if (extractor === 'rust' && node.type === 'call_expression') {
      const fn = node.childForFieldName('function');
      if (!fn) return null;
      if (fn.type === 'identifier') return { targetName: fn.text, isSelfCall: false, isDirect: true };
      if (fn.type === 'field_expression') {
        const field = fn.childForFieldName('field')?.text ?? fn.text;
        const val = fn.childForFieldName('value')?.text;
        return { targetName: field, isSelfCall: val === 'self', isDirect: false };
      }
      if (fn.type === 'scoped_identifier') {
        const name = fn.childForFieldName('name')?.text ?? fn.text;
        const path = fn.childForFieldName('path')?.text;
        return { targetName: name, isSelfCall: path === 'Self' || path === receiverTypeBySymbolId.get(owner.id), isDirect: false };
      }
    } else if (extractor === 'php') {
      if (node.type === 'function_call_expression') {
        const fn = node.childForFieldName('function');
        if (!fn) return null;
        return { targetName: fn.text, isSelfCall: false, isDirect: fn.type === 'name' || fn.type === 'qualified_name' };
      }
      if (node.type === 'member_call_expression' || node.type === 'scoped_call_expression') {
        const nameNode = node.childForFieldName('name');
        const objNode = node.childForFieldName('object') ?? node.childForFieldName('scope');
        if (!nameNode) return null;
        const isSelf = objNode?.text === '$this' || objNode?.text === 'self' || objNode?.text === 'static';
        return { targetName: nameNode.text, isSelfCall: isSelf, isDirect: false };
      }
    } else if (extractor === 'java' && node.type === 'method_invocation') {
      const nameNode = node.childForFieldName('name');
      const objNode = node.childForFieldName('object');
      if (!nameNode) return null;
      if (!objNode) return { targetName: nameNode.text, isSelfCall: true, isDirect: true };
      return { targetName: nameNode.text, isSelfCall: objNode.text === 'this', isDirect: false };
    } else if (extractor === 'csharp' && node.type === 'invocation_expression') {
      const fn = node.childForFieldName('function');
      if (!fn) return null;
      if (fn.type === 'identifier') return { targetName: fn.text, isSelfCall: true, isDirect: true };
      if (fn.type === 'member_access_expression') {
        const nameNode = fn.childForFieldName('name');
        const exprNode = fn.childForFieldName('expression');
        if (!nameNode) return null;
        return { targetName: nameNode.text, isSelfCall: exprNode?.text === 'this', isDirect: false };
      }
    }
    return null;
  };

  const collectCalls = (node: Parser.SyntaxNode): void => {
    const candidateOwner = symbolByRange.get(`${node.startIndex}:${node.endIndex}`);
    const callable = candidateOwner && (candidateOwner.kind === 'function' || candidateOwner.kind === 'method')
      ? candidateOwner
      : undefined;

    if (callableOwners.length > 0) {
      const from = callableOwners.at(-1)!;
      const callInfo = extractCallTarget(node, from);
      if (callInfo) {
        const ownerType = receiverTypeBySymbolId.get(from.id);
        let matches: SourceSymbol[] = [];
        if (callInfo.isSelfCall && ownerType) {
          matches = symbols.filter((s) => s.kind === 'method' && s.qualified_name === `${ownerType}.${callInfo.targetName}`);
        }
        if (matches.length === 0 && callInfo.isDirect) {
          matches = (symbolsByName.get(callInfo.targetName) ?? []).filter((s) =>
            s.kind === 'function' && !s.qualified_name.includes('.'),
          );
        }
        const canResolve = matches.length === 1;
        relations.push({
          from_symbol_id: from.id,
          to_symbol_id: canResolve ? matches[0].id : null,
          target_name: callInfo.targetName,
          kind: 'calls',
          origin: location(node.startPosition, node.endPosition),
          resolution: canResolve ? 'resolved' : matches.length > 1 ? 'ambiguous' : 'unresolved',
        });
      }
    }

    if (callable) callableOwners.push(callable);
    for (const child of node.namedChildren) collectCalls(child);
    if (callable) callableOwners.pop();
  };

  collectCalls(root);

  return { symbols, relations };
}

