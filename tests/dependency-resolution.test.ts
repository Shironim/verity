import { afterEach, describe, expect, it } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveFeatureDependencyGraph } from '../src/core/storage/dependency-graph';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
async function workspace() {
  const root = await mkdtemp('/tmp/verity-resolution-'); roots.push(root);
  await mkdir(join(root, 'src'));
  return root;
}
describe('dependency resolution evidence', () => {
  it('reports unresolved local imports and hop limits separately from external dependencies', async () => {
    const root = await workspace();
    await writeFile(join(root, 'src/main.ts'), "import './helper'; import './missing'; import 'node:fs';");
    await writeFile(join(root, 'src/helper.ts'), "import './leaf';");
    await writeFile(join(root, 'src/leaf.ts'), 'export const leaf = 1;');
    const graph = await resolveFeatureDependencyGraph(root, ['src/main.ts'], 1);
    expect([...graph.nodes.keys()]).toEqual(['src/main.ts', 'src/helper.ts']);
    expect(graph.truncated).toBe(true);
    expect(graph.diagnostics).toEqual(expect.arrayContaining([
      { path: 'src/main.ts', code: 'IMPORT_UNRESOLVED', specifier: './missing', blocking: true },
      { path: 'src/helper.ts', code: 'HOP_LIMIT', blocking: false },
    ]));
    expect(graph.diagnostics.some((item) => item.specifier === 'node:fs')).toBe(false);
  });
  it('preserves inherited alias origins and JSON strings when removing JSONC punctuation', async () => {
    const root = await workspace();
    await mkdir(join(root, 'configs'));
    await writeFile(join(root, 'configs/base.json'), '{"compilerOptions":{"baseUrl":"../src","paths":{"@/*":["*"],},},}');
    await writeFile(join(root, 'tsconfig.json'), '{"extends":"./configs/base", "compilerOptions":{"strict":true}, "note":",}"}');
    await writeFile(join(root, 'src/main.ts'), "export { value } from '@/helper.js';");
    await writeFile(join(root, 'src/helper.ts'), 'export const value = 1;');
    const graph = await resolveFeatureDependencyGraph(root, ['src/main.ts']);
    expect(graph.nodes.has('src/helper.ts')).toBe(true);
    expect(graph.config_paths).toContain('./configs/base.json');
    expect(graph.diagnostics).toEqual([]);
  });
});
