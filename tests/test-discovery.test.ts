import { describe, expect, it } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { discoverProject, discoverTests } from '../src/core/discovery';

async function fixture(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'verity-test-discovery-'));
}

describe('test discovery inventory', () => {
  it('preserves lifecycle source, suite scope and helper evidence for assertion review', async () => {
    const root = await fixture();
    try {
      await mkdir(join(root, 'tests'));
      await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'bun test' } }));
      await writeFile(join(root, 'tests/setup.ts'), 'export function seedStock() { return 1; }');
      await writeFile(join(root, 'tests/stock.test.ts'), `
import { describe, test, beforeEach, afterEach, expect } from 'bun:test';
import { seedStock } from './setup';
beforeEach(() => seedStock());
// beforeAll(() => misleading());
const text = 'afterAll(() => misleading())';
describe('loans', () => {
  beforeEach(() => seedStock());
  afterEach(() => seedStock());
  test('borrows', () => expect(1).toBe(1));
});
describe('returns', () => { test('returns', () => expect(1).toBe(1)); });
`);
      const report = await discoverTests(await discoverProject(root));
      const file = report.packages[0]!.files.find((file) => file.file_path === 'tests/stock.test.ts')!;
      expect(file.hook_contexts).toHaveLength(3);
      const [global, loanSetup, loanTeardown] = file.hook_contexts!;
      expect(global!.suite_ids).toEqual([]);
      const loans = file.suites.find((suite) => suite.name === 'loans')!;
      const returns = file.suites.find((suite) => suite.name === 'returns')!;
      expect(loanSetup!.suite_ids).toEqual([loans.id]);
      expect(loanTeardown!.suite_ids).not.toContain(returns.id);
      expect(global!.source_slice).toBe('beforeEach(() => seedStock())');
      expect(loanSetup!.helper_references).toContainEqual(expect.objectContaining({ name: 'seedStock', resolution: 'resolved', source_path: 'tests/setup.ts', source_slice: expect.stringContaining('return 1') }));
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each([
    ['.js', '.ts'], ['.js', '.tsx'], ['.jsx', '.tsx'], ['.mjs', '.mts'], ['.cjs', '.cts'],
  ])('resolves runtime import %s to source %s', async (importExtension, sourceExtension) => {
    const root = await fixture();
    try {
      await mkdir(join(root, 'tests'));
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'substitution', scripts: { test: 'bun test' } }));
      await writeFile(join(root, `tests/helper${sourceExtension}`), 'export function buildApp() { return 42; }');
      await writeFile(join(root, 'tests/app.test.ts'), `import { test } from 'bun:test'; import { buildApp } from './helper${importExtension}'; test('builds', () => buildApp());`);
      const report = await discoverTests(await discoverProject(root));
      const file = report.packages[0]!.files.find((file) => file.file_path === 'tests/app.test.ts')!;
      expect(file.cases[0]!.helper_references).toContainEqual(expect.objectContaining({ name: 'buildApp', resolution: 'resolved', source_path: `tests/helper${sourceExtension}` }));
      expect(report.diagnostics.some((item) => item.code === 'UNRESOLVED_HELPER')).toBe(false);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('keeps multiple eligible helper definitions ambiguous', async () => {
    const root = await fixture();
    try {
      await mkdir(join(root, 'tests'));
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'ambiguous', scripts: { test: 'bun test' } }));
      for (const extension of ['.js', '.ts']) await writeFile(join(root, `tests/helper${extension}`), 'export function buildApp() {}');
      await writeFile(join(root, 'tests/app.test.ts'), `import { test } from 'bun:test'; import { buildApp } from './helper.js'; test('builds', () => buildApp());`);
      const report = await discoverTests(await discoverProject(root));
      expect(report.packages[0]!.files.find((file) => file.file_path === 'tests/app.test.ts')!.cases[0]!.helper_references).toContainEqual({ name: 'buildApp', resolution: 'ambiguous' });
      expect(report.diagnostics).toContainEqual(expect.objectContaining({ code: 'UNRESOLVED_HELPER', message: expect.stringContaining('Multiple helper definitions') }));
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('explains missing target files and missing exports separately', async () => {
    const root = await fixture();
    try {
      await mkdir(join(root, 'tests'));
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'unresolved', scripts: { test: 'bun test' } }));
      await writeFile(join(root, 'tests/helper.ts'), 'export function other() {}');
      await writeFile(join(root, 'tests/app.test.ts'), `import { test } from 'bun:test'; import { buildApp } from './helper.js'; import { absent } from './absent.js'; test('builds', () => { buildApp(); absent(); });`);
      const report = await discoverTests(await discoverProject(root));
      expect(report.diagnostics).toContainEqual(expect.objectContaining({ code: 'UNRESOLVED_HELPER', message: expect.stringContaining("Export 'buildApp' was not found") }));
      expect(report.diagnostics).toContainEqual(expect.objectContaining({ code: 'UNRESOLVED_HELPER', message: expect.stringContaining('No eligible source file') }));
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('excludes symlink targets during runtime extension substitution', async () => {
    const root = await fixture();
    const outside = await fixture();
    try {
      await mkdir(join(root, 'tests'));
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'linked', scripts: { test: 'bun test' } }));
      await writeFile(join(outside, 'helper.ts'), 'export function buildApp() {}');
      await symlink(join(outside, 'helper.ts'), join(root, 'tests/helper.ts'));
      await writeFile(join(root, 'tests/app.test.ts'), `import { test } from 'bun:test'; import { buildApp } from './helper.js'; test('builds', () => buildApp());`);
      const report = await discoverTests(await discoverProject(root));
      expect(report.packages[0]!.files.find((file) => file.file_path === 'tests/app.test.ts')!.cases[0]!.helper_references).toContainEqual({ name: 'buildApp', resolution: 'unresolved' });
    } finally { await Promise.all([root, outside].map((path) => rm(path, { recursive: true, force: true }))); }
  });

  it('records static Bun declarations, context signals, hooks and explicit evidence states', async () => {
    const root = await fixture();
    try {
      await mkdir(join(root, 'tests'), { recursive: true });
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'api', scripts: { test: 'bun test' } }));
      await writeFile(join(root, 'tests/helpers.ts'), 'export function makeSubject() { return { save() {} }; }');
      await writeFile(join(root, 'tests/api.test.ts'), `
import { describe, test, expect, beforeEach, mock } from 'bun:test';
import { makeSubject } from './helpers';
beforeEach(() => mock.restore());
describe('API', () => {
  test('saves a row', async () => {
    const subject = makeSubject();
    await subject.save();
    expect(await fetch('/api')).toBeDefined();
    mock.module('./service', () => ({}));
  });
  test.skip('old case', () => {});
  test.skipIf(process.env.CI === 'true')('CI-only case', () => {});
  test('uses a stub', () => mock.module('./service', () => ({})));
  test('queries a remote service', async () => { await fetch('/api'); expect(true).toBe(true); });
  test.each([{ input: 1 }])('row %s', ({ input }) => expect(input).toBe(1));
  test(\`name \${Date.now()}\`, () => {});
});
`);
      const report = await discoverTests(await discoverProject(root));
      const inventory = report.packages[0]!;
      const file = inventory.files.find((item) => item.file_path === 'tests/api.test.ts')!;
      const save = file.cases.find((item) => item.name === 'saves a row')!;
      expect(report.status).toBe('partial');
      expect(file.status).toBe('partial');
      expect(file.suites.map((item) => item.name)).toEqual(['API']);
      expect(save.source_slice).toContain('expect(await fetch');
      expect(save.location.start_line).toBe(6);
      expect(save.helper_references).toContainEqual(expect.objectContaining({ name: 'makeSubject', resolution: 'resolved', source_path: 'tests/helpers.ts' }));
      expect(save.assertion_signals).toContain('expect');
      expect(save.action_signals).toContain('async work');
      expect(save.mock_signals).toContain('Bun mock');
      expect(save.environment_signals).toContain('network');
      expect(save.context_classification).toBe('mixed_signals');
      expect(file.cases.find((item) => item.name === 'uses a stub')?.context_classification).toBe('mock_oriented');
      expect(file.cases.find((item) => item.name === 'queries a remote service')?.context_classification).toBe('integration_oriented');
      expect(file.setup_hooks).toEqual(['beforeEach']);
      expect(file.cases.find((item) => item.name === 'old case')?.declared_disposition).toBe('skipped');
      expect(file.cases.find((item) => item.name === 'CI-only case')?.declared_disposition).toBe('conditional');
      expect(file.cases.find((item) => item.parameterized)?.name_status).toBe('static');
      expect(file.cases.find((item) => item.name_status === 'dynamic')?.name).toBeNull();
      expect(file.cases.every((item) => item.execution_status === 'NOT_RUN' && item.relevance_review === 'UNREVIEWED' && item.oracle_assessment === 'NOT_ASSESSED' && item.junit_mapping === 'UNVERIFIED')).toBe(true);
      expect(inventory.diagnostics.some((item) => item.code === 'DYNAMIC_CASES')).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps unsupported frameworks visible and does not claim they have no tests', async () => {
    const root = await fixture();
    try {
      await mkdir(join(root, 'src'), { recursive: true });
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'web', scripts: { test: 'cypress run' } }));
      await writeFile(join(root, 'src/app.test.ts'), 'describe("e2e", () => { it("renders", () => {}); });');
      const report = await discoverTests(await discoverProject(root));
      expect(report.packages[0]?.no_test_files_found).toBe(false);
      expect(report.packages[0]?.status).toBe('unsupported');
      expect(report.packages[0]?.files[0]?.status).toBe('unsupported');
      expect(report.packages[0]?.files[0]?.cases).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('extracts Vitest, Jest, and Playwright JS/TS test suites, cases, and mock signals', async () => {
    const root = await fixture();
    try {
      await mkdir(join(root, 'src'), { recursive: true });
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'web', scripts: { test: 'vitest run' } }));
      await writeFile(join(root, 'src/app.test.ts'), `
        import { describe, it, expect, vi } from "vitest";
        describe("App component", () => {
          it("renders and mocks api", () => {
            const spy = vi.fn();
            expect(spy).toBeDefined();
          });
        });
      `);
      const report = await discoverTests(await discoverProject(root));
      const file = report.packages[0]?.files[0];
      expect(report.packages[0]?.status).toBe('complete');
      expect(file?.framework).toBe('Vitest');
      expect(file?.status).toBe('parsed');
      expect(file?.suites.map((s) => s.name)).toEqual(['App component']);
      expect(file?.cases.map((c) => c.name)).toEqual(['renders and mocks api']);
      expect(file?.cases[0]?.mock_signals).toContain('vitest mock');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reports empty bounded scopes and excludes dependency trees and symbolic links', async () => {
    const root = await fixture();
    const outside = await fixture();
    try {
      await mkdir(join(root, 'node_modules/hidden'), { recursive: true });
      await mkdir(join(root, 'tests'), { recursive: true });
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'empty', scripts: { test: 'bun test' } }));
      await writeFile(join(root, 'node_modules/hidden/secret.test.ts'), 'test("secret", () => {});');
      await writeFile(join(outside, 'helper.ts'), 'export function linkedHelper() {}');
      await writeFile(join(root, 'tests/linked.test.ts'), `import { linkedHelper } from './linked'; test('linked', () => linkedHelper());`);
      await symlink(join(outside, 'helper.ts'), join(root, 'tests/linked.ts'));
      const report = await discoverTests(await discoverProject(root));
      const inventory = report.packages[0]!;
      expect(inventory.no_test_files_found).toBe(false);
      expect(inventory.files.find((item) => item.file_path === 'tests/linked.test.ts')?.cases[0]?.helper_references).toContainEqual(expect.objectContaining({ name: 'linkedHelper', resolution: 'unresolved' }));
      expect(inventory.diagnostics.some((item) => item.code === 'SYMLINK_EXCLUDED')).toBe(true);
      expect(inventory.diagnostics.some((item) => item.code === 'UNRESOLVED_HELPER')).toBe(true);
      expect(inventory.files.some((item) => item.file_path.includes('node_modules'))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('extracts AST test cases, suites, and assertion signals across Python, Go, Rust, PHP, Java, and C#', async () => {
    const root = await fixture();
    try {
      await mkdir(join(root, 'tests'), { recursive: true });
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'polyglot-tests', scripts: { test: 'bun test' } }));
      await writeFile(join(root, 'tests/test_auth.py'), `
import pytest

class TestAuth:
    def setUp(self):
        pass

    def test_login_happy(self):
        assert True

def test_invalid_token():
    with pytest.raises(ValueError):
        raise ValueError("bad")
`);
      await writeFile(join(root, 'tests/auth_test.go'), `
package auth
import "testing"

func TestLoginSuccess(t *testing.T) {
    if 1 != 1 {
        t.Errorf("failed")
    }
}
`);
      await writeFile(join(root, 'tests/auth_test.rs'), `
#[cfg(test)]
mod tests {
    #[test]
    fn test_rust_login() {
        assert_eq!(1, 1);
    }
}
`);
      await writeFile(join(root, 'tests/AuthTest.php'), `<?php
class AuthTest extends TestCase {
    public function testPhpLogin() {
        $this->assertEquals(1, 1);
    }
}
`);
      await writeFile(join(root, 'tests/AuthTest.java'), `
class AuthTest {
    @Test
    void shouldLoginJava() {
        assertEquals(1, 1);
    }
}
`);
      await writeFile(join(root, 'tests/AuthTests.cs'), `
class AuthTests {
    [Fact]
    public void ShouldLoginCSharp() {
        Assert.Equal(1, 1);
    }
}
`);

      const report = await discoverTests(await discoverProject(root));
      const files = report.packages[0]!.files;

      const pyFile = files.find((f) => f.file_path === 'tests/test_auth.py')!;
      expect(pyFile.framework).toBe('pytest');
      expect(pyFile.status).toBe('parsed');
      expect(pyFile.suites.map((s) => s.name)).toEqual(['TestAuth']);
      expect(pyFile.cases.map((c) => c.name)).toEqual(['test_login_happy', 'test_invalid_token']);
      expect(pyFile.cases[0]!.assertion_signals).toContain('assert');
      expect(pyFile.cases[1]!.assertion_signals).toContain('error check');
      expect(pyFile.setup_hooks).toContain('setUp');

      const goFile = files.find((f) => f.file_path === 'tests/auth_test.go')!;
      expect(goFile.framework).toBe('Go test');
      expect(goFile.cases.map((c) => c.name)).toEqual(['TestLoginSuccess']);
      expect(goFile.cases[0]!.assertion_signals).toContain('error check');

      const rsFile = files.find((f) => f.file_path === 'tests/auth_test.rs')!;
      expect(rsFile.framework).toBe('Cargo test');
      expect(rsFile.suites.map((s) => s.name)).toEqual(['tests']);
      expect(rsFile.cases.map((c) => c.name)).toEqual(['test_rust_login']);
      expect(rsFile.cases[0]!.assertion_signals).toContain('assert');

      const phpFile = files.find((f) => f.file_path === 'tests/AuthTest.php')!;
      expect(phpFile.framework).toBe('PHPUnit');
      expect(phpFile.cases.map((c) => c.name)).toEqual(['testPhpLogin']);

      const javaFile = files.find((f) => f.file_path === 'tests/AuthTest.java')!;
      expect(javaFile.framework).toBe('JUnit');
      expect(javaFile.cases.map((c) => c.name)).toEqual(['shouldLoginJava']);

      const csFile = files.find((f) => f.file_path === 'tests/AuthTests.cs')!;
      expect(csFile.framework).toBe('xUnit');
      expect(csFile.cases.map((c) => c.name)).toEqual(['ShouldLoginCSharp']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
