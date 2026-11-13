import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverProject, discoverWorkspaceTests } from '../src/core/discovery';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function createWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'verity-ignore-'));
  roots.push(root);
  return root;
}

describe('discovery ignore and gitignore filtering', () => {
  it('excludes dot-directories and language/framework non-project directories while keeping tests', async () => {
    const root = createWorkspace();
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'tests'), { recursive: true });
    mkdirSync(join(root, '.agents/skills'), { recursive: true });
    mkdirSync(join(root, '.venv/lib'), { recursive: true });
    mkdirSync(join(root, 'node_modules/pkg'), { recursive: true });
    mkdirSync(join(root, '__pycache__'), { recursive: true });
    mkdirSync(join(root, 'storage/framework/views'), { recursive: true });
    mkdirSync(join(root, 'mypkg.egg-info'), { recursive: true });

    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'ignore-test', scripts: { test: 'bun test' } }));
    writeFileSync(join(root, 'src/app.ts'), 'export function hello() { return "hi"; }');
    writeFileSync(join(root, 'tests/app.test.ts'), 'import { test, expect } from "bun:test"; test("ok", () => expect(1).toBe(1));');

    // Non-project code that must not be scanned as project source or tests
    writeFileSync(join(root, '.agents/skills/helper.ts'), 'export const agentOnly = true;');
    writeFileSync(join(root, '.venv/lib/site.py'), 'def venv_fn(): pass');
    writeFileSync(join(root, 'node_modules/pkg/index.test.ts'), 'test("dep", () => {});');
    writeFileSync(join(root, '__pycache__/mod.py'), 'x = 1');
    writeFileSync(join(root, 'storage/framework/views/compiled.php'), '<?php echo 1;');
    writeFileSync(join(root, 'mypkg.egg-info/PKG-INFO.py'), 'x = 1');

    const report = await discoverWorkspaceTests(root);

    expect(report.project.scope.excluded_directories).toContain('.agents');
    expect(report.project.scope.excluded_directories).toContain('.venv');
    expect(report.project.scope.excluded_directories).toContain('node_modules');
    expect(report.project.scope.excluded_directories).toContain('__pycache__');
    expect(report.project.scope.excluded_directories).toContain('storage/framework');
    expect(report.project.scope.excluded_directories).toContain('mypkg.egg-info');

    // Python and PHP should NOT be detected solely from .venv / __pycache__ / .egg-info / storage/framework
    expect(report.project.packages[0]?.languages).toContain('TypeScript');
    expect(report.project.packages[0]?.languages).not.toContain('Python');
    expect(report.project.packages[0]?.languages).not.toContain('PHP');
    // Only the real project test is discovered
    expect(report.tests.packages[0]?.files.map((f) => f.file_path)).toEqual(['tests/app.test.ts']);
  });

  it('respects .gitignore and .verityignore rules and allows disabling via respect_gitignore=false', async () => {
    const root = createWorkspace();
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'generated'), { recursive: true });
    mkdirSync(join(root, 'scratch'), { recursive: true });

    writeFileSync(join(root, '.gitignore'), '# comment\ngenerated/\n*.gen.py\n!src/keep.gen.py\n');
    writeFileSync(join(root, '.verityignore'), 'scratch/\n');
    writeFileSync(join(root, 'src/main.ts'), 'export const main = 1;');
    writeFileSync(join(root, 'src/schema.gen.py'), 'x = 1');
    writeFileSync(join(root, 'src/keep.gen.py'), 'x = 1');
    writeFileSync(join(root, 'generated/out.rb'), 'puts 1');
    writeFileSync(join(root, 'scratch/temp.rb'), 'puts 1');

    const filtered = await discoverProject(root);
    expect(filtered.packages[0]?.languages).toContain('TypeScript');
    expect(filtered.packages[0]?.languages).toContain('Python');
    expect(filtered.packages[0]?.languages).not.toContain('Ruby');
    expect(filtered.scope.excluded_directories).toContain('scratch');
    expect(filtered.scope.excluded_directories).toContain('generated');

    const unfiltered = await discoverProject(root, { respect_gitignore: false });
    expect(unfiltered.packages[0]?.languages).toContain('Ruby');
  });
});
