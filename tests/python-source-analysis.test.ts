import { describe, expect, it } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { analyzeSource } from '../src/core/parser/tree-sitter';

const fixturePath = new URL('./fixtures/parser/python/catalog.py', import.meta.url);

describe('Python Tree-sitter source analysis', () => {
  it('extracts selected declarations and only resolves unique, unshadowed same-file calls', async () => {
    const source = await readFile(fixturePath, 'utf8');
    const analysis = await analyzeSource('catalog.py', source);

    expect(analysis.status).toBe('parsed');
    expect(analysis.extraction).toEqual({ method: 'tree-sitter', coverage: 'partial' });
    expect(analysis.symbols.map(({ qualified_name, kind }) => [qualified_name, kind])).toEqual([
      ['canonicalize', 'function'],
      ['annotated', 'function'],
      ['defaulted', 'function'],
      ['imported_shadow', 'function'],
      ['search_items', 'function'],
      ['shadowed', 'function'],
      ['missing_target', 'function'],
      ['duplicated', 'function'],
      ['duplicated', 'function'],
      ['ambiguous_target', 'function'],
      ['Catalog', 'class'],
      ['Catalog.lookup', 'method'],
      ['Catalog._normalize', 'method'],
      ['Catalog.dynamic_dispatch', 'method'],
      ['Catalog.static_misleading', 'method'],
      ['load_items', 'function'],
    ]);

    const relation = (owner: string, target: string) => analysis.relations.find((item) =>
      analysis.symbols.find((symbol) => symbol.id === item.from_symbol_id)?.qualified_name === owner
      && item.target_name === target,
    );
    expect(relation('search_items', 'normalize')).toMatchObject({ resolution: 'unresolved', to_symbol_id: null });
    expect(relation('annotated', 'canonicalize')).toMatchObject({ resolution: 'resolved' });
    expect(relation('defaulted', 'canonicalize')).toMatchObject({ resolution: 'resolved' });
    expect(relation('imported_shadow', 'canonicalize')).toMatchObject({ resolution: 'unresolved', to_symbol_id: null });
    expect(relation('shadowed', 'normalize')).toMatchObject({ resolution: 'unresolved', to_symbol_id: null });
    expect(relation('missing_target', 'unknown_function')).toMatchObject({ resolution: 'unresolved', to_symbol_id: null });
    expect(relation('ambiguous_target', 'duplicated')).toMatchObject({ resolution: 'ambiguous', to_symbol_id: null });
    expect(relation('Catalog.lookup', '_normalize')).toMatchObject({ resolution: 'resolved' });
    expect(relation('Catalog.dynamic_dispatch', 'target.run')).toMatchObject({ resolution: 'unresolved', to_symbol_id: null });
    expect(relation('Catalog.static_misleading', 'self._normalize')).toMatchObject({ resolution: 'unresolved', to_symbol_id: null });
    expect(analysis.imports).toEqual([]);
    expect(analysis.exports).toEqual([]);
    expect(analysis.diagnostics).toEqual([]);
  });

  it('keeps recovered Python syntax degraded and limits extracted declarations to recovered nodes', async () => {
    const analysis = await analyzeSource('broken.py', 'def usable():\n    return 1\n\ndef broken(:\n    pass\n');
    expect(analysis.status).toBe('degraded');
    expect(analysis.diagnostics[0]?.code).toBe('syntax_recovery');
  });
});
