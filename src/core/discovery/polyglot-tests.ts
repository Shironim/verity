import Parser from 'web-tree-sitter';
import { extname } from 'node:path';
import { loadLanguage } from '../parser/tree-sitter';
import { uniqueMatches } from './test-signals';
import type { DiscoveredTestFile, DiscoveredTestSuite, DiscoveredTestCase, TestDiscoveryDiagnostic } from './types';

const AST_MULTI_LANG_EXTENSIONS: Record<string, { grammar: string; framework: DiscoveredTestFile['framework'] }> = {
  '.py': { grammar: 'python', framework: 'pytest' },
  '.go': { grammar: 'go', framework: 'Go test' },
  '.rs': { grammar: 'rust', framework: 'Cargo test' },
  '.php': { grammar: 'php', framework: 'PHPUnit' },
  '.java': { grammar: 'java', framework: 'JUnit' },
  '.cs': { grammar: 'c_sharp', framework: 'xUnit' },
};

const MULTI_LANG_SKIP_NODE_TYPES = new Set([
  'comment',
  'line_comment',
  'block_comment',
  'string',
  'concatenated_string',
  'string_literal',
  'raw_string_literal',
  'interpreted_string_literal',
  'encapsed_string',
  'verbatim_string_literal',
  'heredoc_body',
  'nowdoc_body',
  'char_literal',
  'character_literal',
  'rune_literal',
]);

function analyzeMultiLangTestSignals(
  rootNode: Parser.SyntaxNode,
  ext: string,
  hasShouldPanicAttr = false,
): {
  assertionCount: number;
  assertionSignals: string[];
  mockCount: number;
  mockSignals: string[];
} {
  let assertionCount = 0;
  let mockCount = 0;
  const assertions = new Set<string>();
  const mocks = new Set<string>();

  if (hasShouldPanicAttr) {
    assertionCount += 1;
    assertions.add('error check');
  }

  const visit = (node: Parser.SyntaxNode): void => {
    if (MULTI_LANG_SKIP_NODE_TYPES.has(node.type)) return;

    if (ext === '.py') {
      if (node.type === 'assert_statement') {
        assertionCount += 1;
        assertions.add('assert');
      } else if (node.type === 'call') {
        const fn = node.childForFieldName('function');
        const fnText = fn?.text ?? '';
        const attrName = fn?.type === 'attribute' ? (fn.childForFieldName('attribute')?.text ?? '') : fnText;
        if (/^(?:pytest\.raises|unittest\.TestCase\.assertRaises)$/.test(fnText) || /^assertRaises/.test(attrName)) {
          assertionCount += 1;
          assertions.add('error check');
        } else if (/^assert/i.test(attrName)) {
          assertionCount += 1;
          assertions.add('assert');
        } else if (
          fnText === 'monkeypatch.setattr'
          || /^(?:MagicMock|Mock|patch)$/.test(attrName)
          || /^(?:mock|unittest\.mock)\./.test(fnText)
        ) {
          mockCount += 1;
          mocks.add('mock');
        }
      }
    } else if (ext === '.go') {
      if (node.type === 'call_expression') {
        const fn = node.childForFieldName('function');
        const fnText = fn?.text ?? '';
        const fieldName = fn?.type === 'selector_expression' ? (fn.childForFieldName('field')?.text ?? '') : fnText;
        const pkgName = fn?.type === 'selector_expression' ? (fn.childForFieldName('operand')?.text ?? '') : '';
        if (/^(?:Errorf|Fatalf|Fail|FailNow|Error|Fatal)$/.test(fieldName)) {
          assertionCount += 1;
          assertions.add('error check');
        } else if (/^(?:assert|require)$/.test(pkgName)) {
          assertionCount += 1;
          assertions.add('assert');
        } else if (pkgName === 'gomock' || fieldName === 'EXPECT' || /^NewMock/.test(fieldName) || /^NewMock/.test(fnText)) {
          mockCount += 1;
          mocks.add('mock');
        }
      }
    } else if (ext === '.rs') {
      if (node.type === 'macro_invocation') {
        const macroName = node.childForFieldName('macro')?.text ?? '';
        if (/^(?:assert(?:_eq|_ne)?|debug_assert(?:_eq|_ne)?)$/.test(macroName)) {
          assertionCount += 1;
          assertions.add('assert');
        }
      } else if (node.type === 'call_expression') {
        const fnText = node.childForFieldName('function')?.text ?? '';
        if (/^Mock[A-Z_]|::mock$/.test(fnText)) {
          mockCount += 1;
          mocks.add('mock');
        }
      }
    } else if (ext === '.php') {
      if (node.type === 'member_call_expression' || node.type === 'scoped_call_expression' || node.type === 'function_call_expression') {
        const nameNode = node.childForFieldName('name') ?? node.childForFieldName('function');
        const callName = nameNode?.text ?? '';
        if (/^expectException/i.test(callName)) {
          assertionCount += 1;
          assertions.add('error check');
        } else if (/^assert/i.test(callName)) {
          assertionCount += 1;
          assertions.add('assert');
        } else if (/^(?:createMock|createStub|getMockBuilder|mock)$/i.test(callName)) {
          mockCount += 1;
          mocks.add('mock');
        }
      }
    } else if (ext === '.java') {
      if (node.type === 'annotation' && /expected\s*=/.test(node.text)) {
        assertionCount += 1;
        assertions.add('error check');
      } else if (node.type === 'method_invocation') {
        const methodName = node.childForFieldName('name')?.text ?? '';
        const objText = node.childForFieldName('object')?.text ?? '';
        if (/^assertThrows/i.test(methodName)) {
          assertionCount += 1;
          assertions.add('assert');
          assertions.add('error check');
        } else if (/^assert/i.test(methodName)) {
          assertionCount += 1;
          assertions.add('assert');
        } else if (objText === 'Mockito' || /^(?:mock|createMock)$/i.test(methodName)) {
          mockCount += 1;
          mocks.add('mock');
        }
      }
    } else if (ext === '.cs') {
      if (node.type === 'invocation_expression') {
        const fn = node.childForFieldName('function');
        const fnText = fn?.text ?? '';
        const memberName = fn?.type === 'member_access_expression' ? (fn.childForFieldName('name')?.text ?? '') : fnText;
        const exprName = fn?.type === 'member_access_expression' ? (fn.childForFieldName('expression')?.text ?? '') : '';
        if (exprName === 'Assert' && /^Throws/.test(memberName)) {
          assertionCount += 1;
          assertions.add('assert');
          assertions.add('error check');
        } else if (exprName === 'Assert' || /^Should/.test(memberName)) {
          assertionCount += 1;
          assertions.add('assert');
        } else if (fnText.startsWith('Substitute.For') || fnText.startsWith('Mock.Of')) {
          mockCount += 1;
          mocks.add('mock');
        }
      } else if (node.type === 'object_creation_expression') {
        const typeText = node.childForFieldName('type')?.text ?? '';
        if (/^Mock(?:<|$)/.test(typeText)) {
          mockCount += 1;
          mocks.add('mock');
        }
      }
    }

    for (const child of node.namedChildren) visit(child);
  };

  visit(rootNode);
  return {
    assertionCount,
    assertionSignals: [...assertions],
    mockCount,
    mockSignals: [...mocks],
  };
}

export async function extractMultiLanguageTestFile(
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

    const addCase = (node: Parser.SyntaxNode, name: string, parentSuiteId?: string, skipped = false, shouldPanic = false) => {
      const slice = node.text;
      const astSignals = analyzeMultiLangTestSignals(node, ext, shouldPanic);
      const assertions = astSignals.assertionSignals;
      const mocks = astSignals.mockSignals;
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
        assertion_count: astSignals.assertionCount,
        action_signals: actionSignals,
        mock_signals: mocks,
        mock_count: astSignals.mockCount,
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
          let shouldPanic = false;
          while (prev && prev.type === 'attribute_item') {
            if (/^#\[(?:[\w:]+::)?test\b/.test(prev.text)) hasTestAttr = true;
            if (/^#\[ignore\b/.test(prev.text)) isIgnored = true;
            if (/^#\[should_panic\b/.test(prev.text)) shouldPanic = true;
            prev = prev.previousNamedSibling;
          }
          if (hasTestAttr || /^test_/.test(name)) {
            addCase(node, name, currentSuiteId, isIgnored, shouldPanic);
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
