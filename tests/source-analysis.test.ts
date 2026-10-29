import { describe, expect, it } from 'bun:test';
import { analyzeSource } from '../src/core/parser/tree-sitter';

describe('Tree-sitter source analysis', () => {
  it('keeps same-line arrow declarations and their call ownership distinct', async () => {
    const source = 'const first = () => target(), second = () => target();\nfunction target() {}';
    const analysis = await analyzeSource('sample.ts', source);
    const first = analysis.symbols.find((symbol) => symbol.name === 'first');
    const second = analysis.symbols.find((symbol) => symbol.name === 'second');

    expect(analysis.status).toBe('parsed');
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(first?.id).not.toBe(second?.id);
    expect(first?.declaration_range.start_byte).toBeLessThan(first?.declaration_range.end_byte ?? 0);
    expect(second?.declaration_range.start_byte).toBeLessThan(second?.declaration_range.end_byte ?? 0);
    expect(analysis.relations.map((relation) => relation.from_symbol_id)).toEqual([first?.id, second?.id]);
  });

  it('leaves same-named call targets ambiguous instead of choosing by name alone', async () => {
    const source = 'function invoke() { save(); }\nfunction save() {}\nfunction save() {}';
    const analysis = await analyzeSource('sample.ts', source);
    const relation = analysis.relations[0];

    expect(relation?.target_name).toBe('save');
    expect(relation?.to_symbol_id).toBeNull();
    expect(relation?.resolution).toBe('ambiguous');
  });

  it('extracts destructured bindings without treating object keys as variables', async () => {
    const source = [
      'const source = {};',
      'const { direct, nested: { deep }, alias: renamed, fallback = 1, ...rest } = source;',
      'const [first, second = 2, ...tail] = values;',
    ].join('\n');
    const analysis = await analyzeSource('sample.ts', source);

    expect(analysis.status).toBe('parsed');
    expect(analysis.symbols.map((symbol) => symbol.name)).toEqual([
      'source', 'direct', 'deep', 'renamed', 'fallback', 'rest', 'first', 'second', 'tail',
    ]);
    expect(analysis.symbols.some((symbol) => symbol.name === 'alias' || symbol.name.includes('{'))).toBe(false);
  });

  it('does not resolve a call through a same-named parameter', async () => {
    const analysis = await analyzeSource(
      'sample.ts',
      'function save() {}\nfunction invoke(save: () => void) { save(); }',
    );
    const relation = analysis.relations[0];

    expect(relation?.to_symbol_id).toBeNull();
    expect(relation?.resolution).toBe('unresolved');
  });
});
