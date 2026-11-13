import type Parser from 'web-tree-sitter';

export interface TestCallSite {
  kind: 'suite' | 'test';
  start: number;
  end: number;
  name: string | null;
  nameStatus: 'static' | 'dynamic';
  modifiers: string[];
  parameterized: boolean;
  conditional: boolean;
  assertionCount: number;
  assertionSignals: string[];
  mockCount: number;
  mockSignals: string[];
}
interface HookCall { name: string; start: number; end: number }
const DSL = new Set(['test', 'it', 'describe', 'suite', 'beforeEach', 'beforeAll', 'afterEach', 'afterAll']);
const MODULES = new Set(['bun:test', 'vitest', '@jest/globals', '@playwright/test']);
const FUNCTIONS = new Set(['function_declaration', 'function_expression', 'arrow_function', 'method_definition', 'generator_function', 'generator_function_declaration']);
const MODIFIERS = new Set(['each', 'skip', 'todo', 'only', 'skipIf', 'runIf', 'concurrent', 'serial', 'failing']);

const EXPECT_ASSERTION_METHODS = new Set(['soft', 'poll', 'assertions', 'hasAssertions', 'unreachable']);
const MATCHER_METHODS = new Set([
  'toBe', 'toEqual', 'toStrictEqual', 'toMatch', 'toMatchObject', 'toThrow', 'toThrowError',
  'toContain', 'toContainEqual', 'toHaveBeenCalled', 'toHaveBeenCalledTimes', 'toHaveBeenCalledWith',
  'toHaveBeenLastCalledWith', 'toHaveBeenNthCalledWith', 'toHaveReturned', 'toHaveReturnedWith',
  'toBeDefined', 'toBeUndefined', 'toBeNull', 'toBeTruthy', 'toBeFalsy', 'toBeNaN',
  'toBeGreaterThan', 'toBeGreaterThanOrEqual', 'toBeLessThan', 'toBeLessThanOrEqual', 'toBeCloseTo',
  'toBeInstanceOf', 'toHaveLength', 'toHaveProperty', 'toMatchSnapshot', 'toMatchInlineSnapshot',
  'toThrowErrorMatchingSnapshot', 'toThrowErrorMatchingInlineSnapshot',
  'toHaveText', 'toContainText', 'toHaveValue', 'toHaveAttribute', 'toHaveClass', 'toHaveURL', 'toHaveTitle',
  'toBeVisible', 'toBeHidden', 'toBeEnabled', 'toBeDisabled', 'toBeChecked', 'toBeFocused', 'toHaveCount',
  'equal', 'eql', 'deep', 'include', 'contain', 'match', 'throw',
]);
const BUN_MOCK_METHODS = new Set(['module', 'spyOn']);
const BUN_MOCK_SIGNAL_ONLY_METHODS = new Set(['restore', 'clearAllMocks']);
const JEST_MOCK_METHODS = new Set(['fn', 'mock', 'spyOn', 'doMock']);
const JEST_SIGNAL_ONLY_METHODS = new Set(['clearAllMocks', 'resetAllMocks', 'restoreAllMocks', 'unmock']);
const VITEST_MOCK_METHODS = new Set(['fn', 'mock', 'spyOn', 'doMock', 'stubGlobal', 'stubEnv']);
const VITEST_SIGNAL_ONLY_METHODS = new Set(['clearAllMocks', 'resetAllMocks', 'restoreAllMocks', 'unmock', 'unstubGlobals', 'unstubEnvs']);
const SINON_MOCK_METHODS = new Set(['stub', 'spy', 'mock', 'fake']);

function unwrapMemberChain(node: Parser.SyntaxNode | null): { rootIdent: string | null; props: string[] } {
  const props: string[] = [];
  let cursor: Parser.SyntaxNode | null = node;
  while (cursor) {
    if (cursor.type === 'member_expression') {
      props.unshift(cursor.childForFieldName('property')?.text ?? '');
      cursor = cursor.childForFieldName('object');
      continue;
    }
    if (cursor.type === 'call_expression') {
      const fn = cursor.childForFieldName('function');
      if (fn?.type === 'identifier') return { rootIdent: fn.text, props };
      if (fn?.type === 'member_expression') {
        const inner = unwrapMemberChain(fn);
        return { rootIdent: inner.rootIdent, props: [...inner.props, ...props] };
      }
      return { rootIdent: null, props };
    }
    if (cursor.type === 'identifier') {
      return { rootIdent: cursor.text, props };
    }
    return { rootIdent: null, props };
  }
  return { rootIdent: null, props };
}

function analyzeTestBodySignals(testCallNode: Parser.SyntaxNode): {
  assertionCount: number;
  assertionSignals: string[];
  mockCount: number;
  mockSignals: string[];
} {
  let assertionCount = 0;
  let mockCount = 0;
  const assertionSignalSet = new Set<string>();
  const mockSignalSet = new Set<string>();

  const argsNode = testCallNode.childForFieldName('arguments');
  const visitBody = (node: Parser.SyntaxNode): void => {
    if (node.type === 'comment' || node.type === 'string' || node.type === 'regex') return;
    if (node.type === 'template_string') {
      for (const child of node.namedChildren) {
        if (child.type === 'template_substitution') visitBody(child);
      }
      return;
    }

    if (node.type === 'call_expression') {
      const fn = node.childForFieldName('function');
      if (fn?.type === 'identifier') {
        const fnName = fn.text;
        if (fnName === 'expect') {
          assertionCount += 1;
          assertionSignalSet.add('expect');
        } else if (fnName === 'assert') {
          assertionCount += 1;
          assertionSignalSet.add('assert');
        } else if (fnName === 'spyOn') {
          mockCount += 1;
          mockSignalSet.add('spy');
        } else if (fnName === 'mock') {
          mockCount += 1;
          mockSignalSet.add('Bun mock');
        }
      } else if (fn?.type === 'member_expression') {
        const obj = fn.childForFieldName('object');
        const prop = fn.childForFieldName('property')?.text ?? '';
        if (obj?.type === 'identifier') {
          const objName = obj.text;
          if (objName === 'expect' && EXPECT_ASSERTION_METHODS.has(prop)) {
            assertionCount += 1;
            assertionSignalSet.add('expect');
          } else if (objName === 'assert') {
            assertionCount += 1;
            assertionSignalSet.add('assert');
          } else if (objName === 'mock') {
            if (BUN_MOCK_METHODS.has(prop)) {
              mockCount += 1;
              mockSignalSet.add('Bun mock');
            } else if (BUN_MOCK_SIGNAL_ONLY_METHODS.has(prop)) {
              mockSignalSet.add('Bun mock');
            }
          } else if (objName === 'jest') {
            if (JEST_MOCK_METHODS.has(prop)) {
              mockCount += 1;
              mockSignalSet.add('jest mock');
            } else if (JEST_SIGNAL_ONLY_METHODS.has(prop)) {
              mockSignalSet.add('jest mock');
            }
          } else if (objName === 'vi') {
            if (VITEST_MOCK_METHODS.has(prop)) {
              mockCount += 1;
              mockSignalSet.add('vitest mock');
            } else if (VITEST_SIGNAL_ONLY_METHODS.has(prop)) {
              mockSignalSet.add('vitest mock');
            }
          } else if (objName === 'sinon') {
            if (SINON_MOCK_METHODS.has(prop)) {
              mockCount += 1;
              mockSignalSet.add('sinon');
            }
          }
        }
        if (MATCHER_METHODS.has(prop)) {
          const chain = unwrapMemberChain(obj);
          if (chain.rootIdent === 'expect' || /^(?:toBe|toEqual|toStrictEqual|toMatch|toThrow|toContain|toHave)/.test(prop)) {
            assertionSignalSet.add('matcher');
          }
        }
      }
    }

    for (const child of node.namedChildren) visitBody(child);
  };

  if (argsNode) {
    // Visit argument nodes beyond literal title (strings are skipped automatically anyway)
    for (const arg of argsNode.namedChildren) visitBody(arg);
  } else {
    for (const child of testCallNode.namedChildren) visitBody(child);
  }

  return {
    assertionCount,
    assertionSignals: [...assertionSignalSet],
    mockCount,
    mockSignals: [...mockSignalSet],
  };
}

function bindings(node: Parser.SyntaxNode | null): string[] {
  if (!node) return [];
  if (['identifier', 'shorthand_property_identifier_pattern'].includes(node.type)) return [node.text];
  if (['pair_pattern', 'assignment_pattern', 'object_assignment_pattern'].includes(node.type)) return bindings(node.childForFieldName(node.type === 'pair_pattern' ? 'value' : 'left'));
  return node.namedChildren.flatMap(bindings);
}
function staticName(node: Parser.SyntaxNode | undefined): string | null {
  if (!node || !['string', 'template_string'].includes(node.type) || node.namedChildren.some((child) => child.type === 'template_substitution')) return null;
  const raw = node.text.slice(1, -1);
  try {
    return JSON.parse('"' + raw.replace(/\\'/g, "'").replace(/(?<!\\)"/g, '\\"').replace(/\n/g, '\\n') + '"');
  } catch { return null; }
}

/** Extract actual calls, resolving supported imports and refusing shadowed DSL bindings. */
export function javascriptTestDeclarations(root: Parser.SyntaxNode): { calls: TestCallSite[]; hooks: HookCall[]; helper_calls: Array<{ name: string; start: number; end: number }> } {
  const imported = new Map<string, string>();
  const namespaces = new Set<string>();
  const shadows = new Map<number, Set<string>>();
  const shadow = (scope: Parser.SyntaxNode, names: string[]) => {
    const set = shadows.get(scope.id) ?? new Set<string>(); names.forEach((name) => set.add(name)); shadows.set(scope.id, set);
  };
  const scopeFor = (node: Parser.SyntaxNode): Parser.SyntaxNode => {
    let parent = node.parent;
    while (parent && !['program', 'statement_block', 'for_statement', 'for_in_statement', 'switch_body', 'catch_clause'].includes(parent.type) && !FUNCTIONS.has(parent.type)) parent = parent.parent;
    return parent ?? root;
  };
  const collect = (node: Parser.SyntaxNode) => {
    if (node.type === 'import_statement') {
      const source = node.childForFieldName('source')?.text.slice(1, -1);
      const supported = MODULES.has(source ?? '');
      const visitImport = (part: Parser.SyntaxNode): void => {
        if (part.type === 'import_specifier') {
          const name = part.childForFieldName('name')?.text ?? '';
          const alias = part.childForFieldName('alias')?.text ?? name;
          if (supported && DSL.has(name)) imported.set(alias, name); else shadow(root, [alias]);
          return;
        }
        if (part.type === 'namespace_import') {
          const alias = part.namedChildren.at(-1)?.text ?? '';
          if (supported) namespaces.add(alias); else shadow(root, [alias]);
          return;
        }
        if (part.type === 'identifier' && part.parent?.type === 'import_clause') shadow(root, [part.text]);
        part.namedChildren.forEach(visitImport);
      };
      node.namedChildren.forEach(visitImport);
      return;
    }
    if (node.type === 'variable_declarator') {
      let scope = scopeFor(node);
      if (node.parent?.type === 'variable_declaration') {
        let parent = node.parent;
        while (parent.parent && parent.type !== 'program' && !FUNCTIONS.has(parent.type)) parent = parent.parent;
        scope = parent;
      }
      shadow(scope, bindings(node.childForFieldName('name')));
    }
    if (['function_declaration', 'class_declaration', 'generator_function_declaration'].includes(node.type)) shadow(scopeFor(node), bindings(node.childForFieldName('name')));
    if (FUNCTIONS.has(node.type)) shadow(node, bindings(node.childForFieldName('parameters') ?? node.childForFieldName('parameter')));
    if (['function_expression', 'generator_function'].includes(node.type)) shadow(node, bindings(node.childForFieldName('name')));
    if (node.type === 'catch_clause') shadow(node, bindings(node.childForFieldName('parameter')));
    if (node.type === 'for_in_statement') shadow(node, bindings(node.childForFieldName('left')));
    node.namedChildren.forEach(collect);
  };
  collect(root);
  const isShadowed = (name: string, node: Parser.SyntaxNode) => {
    let current: Parser.SyntaxNode | null = node;
    while (current) { if (shadows.get(current.id)?.has(name)) return true; current = current.parent; }
    return false;
  };
  const calls: TestCallSite[] = []; const hooks: HookCall[] = [];
  const helper_calls: Array<{ name: string; start: number; end: number }> = [];
  const visit = (node: Parser.SyntaxNode): void => {
    if (node.type === 'call_expression') {
      const direct = node.childForFieldName('function');
      if (direct?.type === 'identifier') helper_calls.push({ name: direct.text, start: node.startIndex, end: node.endIndex });
      const isInner = node.parent?.type === 'call_expression' && node.parent.childForFieldName('function')?.id === node.id ||
        node.parent?.type === 'member_expression' && node.parent.childForFieldName('object')?.id === node.id;
      if (!isInner) {
        let expression = node.childForFieldName('function');
        const properties: string[] = [];
        let curried = false;
        while (expression && ['member_expression', 'call_expression'].includes(expression.type)) {
          if (expression.type === 'member_expression') {
            properties.unshift(expression.childForFieldName('property')?.text ?? '');
            expression = expression.childForFieldName('object');
          } else { curried = true; expression = expression.childForFieldName('function'); }
        }
        const base = expression?.type === 'identifier' ? expression.text : '';
        let name = imported.get(base) ?? base;
        if (namespaces.has(base)) name = properties.shift() ?? '';
        if (name === 'test' && ['describe', 'beforeEach', 'beforeAll', 'afterEach', 'afterAll'].includes(properties[0])) name = properties.shift()!;
        const requiresCurrying = properties.some((property) => ['each', 'skipIf', 'runIf'].includes(property));
        if (DSL.has(name) && !isShadowed(base, node) && properties.every((property) => MODIFIERS.has(property)) && (!requiresCurrying || curried)) {
          const start = node.startIndex; const end = node.endIndex;
          if (/^(before|after)(Each|All)$/.test(name)) hooks.push({ name, start, end });
          else {
            const kind = name === 'describe' || name === 'suite' ? 'suite' : 'test';
            const literal = staticName(node.childForFieldName('arguments')?.namedChildren[0]);
            const bodySignals = kind === 'test'
              ? analyzeTestBodySignals(node)
              : { assertionCount: 0, assertionSignals: [], mockCount: 0, mockSignals: [] };
            calls.push({
              kind,
              start,
              end,
              name: literal,
              nameStatus: literal === null ? 'dynamic' : 'static',
              modifiers: properties,
              parameterized: properties.includes('each'),
              conditional: properties.some((modifier) => ['skipIf', 'runIf'].includes(modifier)),
              assertionCount: bodySignals.assertionCount,
              assertionSignals: bodySignals.assertionSignals,
              mockCount: bodySignals.mockCount,
              mockSignals: bodySignals.mockSignals,
            });
          }
        }
      }
    }
    node.namedChildren.forEach(visit);
  };
  visit(root);
  return { calls: calls.sort((a, b) => a.start - b.start || a.end - b.end), hooks, helper_calls };
}
