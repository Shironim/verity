import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findAffectedTestsByImportGraph } from '../../src/core/verification/import-graph';

function makeFixture(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'verity-import-graph-')));
  mkdirSync(join(dir, 'src/core'), { recursive: true });
  mkdirSync(join(dir, 'tests'), { recursive: true });
  writeFileSync(join(dir, 'src/core/math.ts'), 'export const add = (a: number, b: number) => a + b;\n');
  writeFileSync(join(dir, 'src/core/index.ts'), 'export { add } from "./math";\n');
  writeFileSync(join(dir, 'src/service.ts'), 'import { add } from "./core";\nexport const total = (x: number) => add(x, 1);\n');
  writeFileSync(join(dir, 'src/cycle-a.ts'), 'import "./cycle-b";\nexport const a = 1;\n');
  writeFileSync(join(dir, 'src/cycle-b.ts'), 'import "./cycle-a";\nexport const b = 2;\n');
  writeFileSync(join(dir, 'tests/service.test.ts'), 'import { total } from "../src/service";\nconsole.log(total(1));\n');
  writeFileSync(join(dir, 'tests/cycle.test.ts'), 'import { a } from "../src/cycle-a";\nconsole.log(a);\n');
  writeFileSync(join(dir, 'tests/unrelated.test.ts'), 'export const x = 1;\n');
  return dir;
}

describe('findAffectedTestsByImportGraph', () => {
  test('discovers direct and transitive tests through barrel re-exports', () => {
    const dir = makeFixture();
    try {
      const res = findAffectedTestsByImportGraph(dir, ['src/core/math.ts']);
      expect(res.overflow).toBe(false);
      expect(res.tests).toEqual(['tests/service.test.ts']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('terminates safely on circular imports', () => {
    const dir = makeFixture();
    try {
      const res = findAffectedTestsByImportGraph(dir, ['src/cycle-b.ts']);
      expect(res.overflow).toBe(false);
      expect(res.tests).toEqual(['tests/cycle.test.ts']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('signals overflow when affected tests exceed configured ceiling', () => {
    const dir = makeFixture();
    try {
      for (let i = 0; i < 4; i++) {
        writeFileSync(join(dir, `tests/extra-${i}.test.ts`), 'import { add } from "../src/core/math";\nconsole.log(add(1, 2));\n');
      }
      const res = findAffectedTestsByImportGraph(dir, ['src/core/math.ts'], { maxAffectedTests: 2 });
      expect(res.overflow).toBe(true);
      expect(res.tests).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('resolves tsconfig.json path aliases (@/*) including JSONC comments and trailing commas', () => {
    const dir = makeFixture();
    try {
      writeFileSync(
        join(dir, 'tsconfig.json'),
        [
          '{',
          '  // JSONC comment',
          '  "compilerOptions": {',
          '    "baseUrl": ".",',
          '    "paths": {',
          '      "@/*": ["src/*"],',
          '    },',
          '  },',
          '}',
        ].join('\n'),
      );
      writeFileSync(
        join(dir, 'tests/alias.test.ts'),
        'import { total } from "@/service";\nconsole.log(total(2));\n',
      );
      const res = findAffectedTestsByImportGraph(dir, ['src/service.ts']);
      expect(res.overflow).toBe(false);
      expect(res.tests).toContain('tests/alias.test.ts');
      expect(res.tests).toContain('tests/service.test.ts');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('maps Go package files to same-package and reverse-importing *_test.go files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'verity-import-go-'));
    try {
      mkdirSync(join(dir, 'pkg/mathx'), { recursive: true });
      mkdirSync(join(dir, 'pkg/billing'), { recursive: true });
      writeFileSync(join(dir, 'go.mod'), 'module example.com/app\n\ngo 1.22\n');
      writeFileSync(join(dir, 'pkg/mathx/calc.go'), 'package mathx\nfunc Add(a, b int) int { return a + b }\n');
      writeFileSync(join(dir, 'pkg/mathx/calc_test.go'), 'package mathx\nimport "testing"\nfunc TestAdd(t *testing.T) {}\n');
      writeFileSync(
        join(dir, 'pkg/billing/invoice.go'),
        'package billing\nimport (\n\t"example.com/app/pkg/mathx"\n)\nfunc Total() int { return mathx.Add(1, 2) }\n',
      );
      writeFileSync(join(dir, 'pkg/billing/invoice_test.go'), 'package billing\nimport "testing"\nfunc TestTotal(t *testing.T) {}\n');

      const res = findAffectedTestsByImportGraph(dir, ['pkg/mathx/calc.go']);
      expect(res.overflow).toBe(false);
      expect(res.tests).toEqual(['pkg/billing/invoice_test.go', 'pkg/mathx/calc_test.go']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('scopes affected tests for PHP PSR-4, Rust crate/mod, and Ruby require_relative', () => {
    const phpDir = mkdtempSync(join(tmpdir(), 'verity-import-php-'));
    const rsDir = mkdtempSync(join(tmpdir(), 'verity-import-rs-'));
    const rbDir = mkdtempSync(join(tmpdir(), 'verity-import-rb-'));
    try {
      // PHP PSR-4
      mkdirSync(join(phpDir, 'app/Services'), { recursive: true });
      mkdirSync(join(phpDir, 'tests/Unit'), { recursive: true });
      writeFileSync(
        join(phpDir, 'composer.json'),
        JSON.stringify({ autoload: { 'psr-4': { 'App\\': 'app/' } }, 'autoload-dev': { 'psr-4': { 'Tests\\': 'tests/' } } }),
      );
      writeFileSync(join(phpDir, 'app/Services/Billing.php'), '<?php\nnamespace App\\Services;\nclass Billing {}\n');
      writeFileSync(
        join(phpDir, 'tests/Unit/BillingTest.php'),
        '<?php\nuse App\\Services\\Billing;\nclass BillingTest {}\n',
      );
      expect(findAffectedTestsByImportGraph(phpDir, ['app/Services/Billing.php']).tests).toEqual([
        'tests/Unit/BillingTest.php',
      ]);

      // Rust mod + use crate::
      mkdirSync(join(rsDir, 'src'), { recursive: true });
      mkdirSync(join(rsDir, 'tests'), { recursive: true });
      writeFileSync(join(rsDir, 'src/math.rs'), 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n');
      writeFileSync(join(rsDir, 'src/lib.rs'), 'pub mod math;\n');
      writeFileSync(join(rsDir, 'tests/math_test.rs'), 'use crate::math::add;\n#[test]\nfn t() { assert_eq!(add(1, 2), 3); }\n');
      expect(findAffectedTestsByImportGraph(rsDir, ['src/math.rs']).tests).toEqual(['tests/math_test.rs']);

      // Ruby require_relative
      mkdirSync(join(rbDir, 'lib'), { recursive: true });
      mkdirSync(join(rbDir, 'spec'), { recursive: true });
      writeFileSync(join(rbDir, 'lib/tax.rb'), 'def calc(x); x * 1.1; end\n');
      writeFileSync(join(rbDir, 'spec/tax_spec.rb'), "require_relative '../lib/tax'\n");
      expect(findAffectedTestsByImportGraph(rbDir, ['lib/tax.rb']).tests).toEqual(['spec/tax_spec.rb']);
    } finally {
      rmSync(phpDir, { recursive: true, force: true });
      rmSync(rsDir, { recursive: true, force: true });
      rmSync(rbDir, { recursive: true, force: true });
    }
  });
});
