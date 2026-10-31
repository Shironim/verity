import { describe, expect, it } from 'bun:test';
import { analyzeSource, analyzeWorkspaceSources } from '../src/core/parser/tree-sitter';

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

  it('extracts class methods, nested declarations, interfaces, and type aliases with source slices', async () => {
    const source = [
      'interface Store { save(): void }',
      'type Key = string;',
      'class Repository {',
      '  save() { function nested() {} }',
      '  persist() { this.save(); }',
      '}',
    ].join('\n');
    const analysis = await analyzeSource('sample.ts', source);

    expect(analysis.symbols.map((symbol) => symbol.qualified_name)).toEqual([
      'Store', 'Store.save', 'Key', 'Repository', 'Repository.save', 'Repository.save.nested', 'Repository.persist',
    ]);
    expect(analysis.symbols.every((symbol) => source.includes(symbol.source_slice))).toBe(true);
    expect(analysis.relations).toHaveLength(1);
    expect(analysis.relations[0]?.resolution).toBe('resolved');
    expect(analysis.relations[0]?.to_symbol_id).toBe(analysis.symbols.find((symbol) => symbol.qualified_name === 'Repository.save')?.id);
  });

  it('resolves this-member calls only within the owning class', async () => {
    const analysis = await analyzeSource('sample.ts', [
      'class A { save() {} invoke() { this.save(); } }',
      'class B { save() {} }',
    ].join('\n'));

    expect(analysis.relations[0]?.resolution).toBe('resolved');
    expect(analysis.relations[0]?.to_symbol_id).toBe(analysis.symbols.find((symbol) => symbol.qualified_name === 'A.save')?.id);
  });

  it('resolves an imported call only through a unique static export in the supplied workspace', async () => {
    const analyses = await analyzeWorkspaceSources([
      { file_path: 'src/consumer.ts', content: 'import { save as persist } from "./store"; export function run() { persist(); }' },
      { file_path: 'src/store.ts', content: 'export function save() {}' },
    ]);
    const consumer = analyses.find((analysis) => analysis.file_path === 'src/consumer.ts');
    const target = analyses.find((analysis) => analysis.file_path === 'src/store.ts')?.symbols[0];

    expect(consumer?.imports).toEqual([{ source: './store', imported_name: 'save', local_name: 'persist', shadowed: false }]);
    expect(consumer?.relations[0]?.resolution).toBe('resolved');
    expect(consumer?.relations[0]?.to_symbol_id).toBe(target?.id);
  });

  it('leaves ambiguous module candidates unresolved', async () => {
    const analyses = await analyzeWorkspaceSources([
      { file_path: 'src/consumer.ts', content: 'import { save } from "./store"; function run() { save(); }' },
      { file_path: 'src/store.ts', content: 'export function save() {}' },
      { file_path: 'src/store.js', content: 'export function save() {}' },
    ]);
    const relation = analyses.find((analysis) => analysis.file_path === 'src/consumer.ts')?.relations[0];

    expect(relation?.resolution).toBe('ambiguous');
    expect(relation?.to_symbol_id).toBeNull();
  });

  it('does not resolve a call shadowed by a same-named parameter', async () => {
    const analyses = await analyzeWorkspaceSources([
      { file_path: 'src/consumer.ts', content: 'import { save } from "./store"; function run(save: () => void) { save(); }' },
      { file_path: 'src/store.ts', content: 'export function save() {}' },
    ]);
    const consumer = analyses.find((analysis) => analysis.file_path === 'src/consumer.ts');

    expect(consumer?.imports).toEqual([{ source: './store', imported_name: 'save', local_name: 'save', shadowed: true }]);
    expect(consumer?.relations[0]?.resolution).toBe('unresolved');
  });

  it('follows a named export alias to its local declaration', async () => {
    const analyses = await analyzeWorkspaceSources([
      { file_path: 'src/consumer.ts', content: 'import { persist } from "./store"; function run() { persist(); }' },
      { file_path: 'src/store.ts', content: 'function save() {} export { save as persist };' },
    ]);
    const consumer = analyses.find((analysis) => analysis.file_path === 'src/consumer.ts');
    const target = analyses.find((analysis) => analysis.file_path === 'src/store.ts')?.symbols[0];

    expect(consumer?.relations[0]?.resolution).toBe('resolved');
    expect(consumer?.relations[0]?.to_symbol_id).toBe(target?.id);
  });

  it('resolves a default import only from a default export', async () => {
    const analyses = await analyzeWorkspaceSources([
      { file_path: 'src/consumer.ts', content: 'import persist from "./store"; function run() { persist(); }' },
      { file_path: 'src/store.ts', content: 'export default function save() {}' },
    ]);
    const consumer = analyses.find((analysis) => analysis.file_path === 'src/consumer.ts');
    const target = analyses.find((analysis) => analysis.file_path === 'src/store.ts')?.symbols[0];

    expect(consumer?.relations[0]?.resolution).toBe('resolved');
    expect(consumer?.relations[0]?.to_symbol_id).toBe(target?.id);
  });

  it('reports syntax recovery and unsupported extractor coverage explicitly', async () => {
    const recovered = await analyzeSource('sample.ts', 'function broken( {');
    const unsupported = await analyzeSource('sample.rb', 'def run\nend');

    expect(recovered.status).toBe('degraded');
    expect(recovered.diagnostics[0]?.code).toBe('syntax_recovery');
    expect(unsupported.status).toBe('unsupported');
    expect(unsupported.diagnostics[0]?.code).toBe('extractor_unavailable');
  });

  it('extracts production symbols and same-file call relations across Go, Rust, PHP, Java, and C#', async () => {
    const goAnalysis = await analyzeSource('service.go', `
package catalog
type Store struct {}
func normalize(q string) string { return q }
func (s *Store) Validate(q string) bool { return true }
func (s *Store) Search(q string) string {
  s.Validate(q)
  return normalize(q)
}
`);
    expect(goAnalysis.status).toBe('parsed');
    expect(goAnalysis.symbols.map((s) => [s.qualified_name, s.kind])).toEqual([
      ['Store', 'class'],
      ['normalize', 'function'],
      ['Store.Validate', 'method'],
      ['Store.Search', 'method'],
    ]);
    expect(goAnalysis.relations.map((r) => [r.target_name, r.resolution])).toEqual([
      ['Validate', 'resolved'],
      ['normalize', 'resolved'],
    ]);

    const rustAnalysis = await analyzeSource('service.rs', `
pub struct Catalog {}
fn sanitize(q: &str) -> &str { q }
impl Catalog {
  pub fn check(&self) -> bool { true }
  pub fn lookup(&self, q: &str) -> &str {
    self.check();
    sanitize(q)
  }
}
`);
    expect(rustAnalysis.status).toBe('parsed');
    expect(rustAnalysis.symbols.map((s) => [s.qualified_name, s.kind])).toEqual([
      ['Catalog', 'class'],
      ['sanitize', 'function'],
      ['Catalog.check', 'method'],
      ['Catalog.lookup', 'method'],
    ]);
    expect(rustAnalysis.relations.map((r) => [r.target_name, r.resolution])).toEqual([
      ['check', 'resolved'],
      ['sanitize', 'resolved'],
    ]);

    const phpAnalysis = await analyzeSource('CatalogService.php', `<?php
function formatQuery($q) { return $q; }
class CatalogService {
  private function verify($q) { return true; }
  public function find($q) {
    $this->verify($q);
    return formatQuery($q);
  }
}
`);
    expect(phpAnalysis.status).toBe('parsed');
    expect(phpAnalysis.symbols.map((s) => [s.qualified_name, s.kind])).toEqual([
      ['formatQuery', 'function'],
      ['CatalogService', 'class'],
      ['CatalogService.verify', 'method'],
      ['CatalogService.find', 'method'],
    ]);
    expect(phpAnalysis.relations.map((r) => [r.target_name, r.resolution])).toEqual([
      ['verify', 'resolved'],
      ['formatQuery', 'resolved'],
    ]);

    const javaAnalysis = await analyzeSource('CatalogService.java', `
public class CatalogService {
  private boolean check(String q) { return true; }
  public String search(String q) {
    this.check(q);
    return q;
  }
}
`);
    expect(javaAnalysis.status).toBe('parsed');
    expect(javaAnalysis.symbols.map((s) => [s.qualified_name, s.kind])).toEqual([
      ['CatalogService', 'class'],
      ['CatalogService.check', 'method'],
      ['CatalogService.search', 'method'],
    ]);
    expect(javaAnalysis.relations.map((r) => [r.target_name, r.resolution])).toEqual([
      ['check', 'resolved'],
    ]);

    const csharpAnalysis = await analyzeSource('CatalogService.cs', `
public class CatalogService {
  private bool Check(string q) { return true; }
  public string Search(string q) {
    this.Check(q);
    return q;
  }
}
`);
    expect(csharpAnalysis.status).toBe('parsed');
    expect(csharpAnalysis.symbols.map((s) => [s.qualified_name, s.kind])).toEqual([
      ['CatalogService', 'class'],
      ['CatalogService.Check', 'method'],
      ['CatalogService.Search', 'method'],
    ]);
    expect(csharpAnalysis.relations.map((r) => [r.target_name, r.resolution])).toEqual([
      ['Check', 'resolved'],
    ]);
  });

  it('emits one symbol for an arrow stored on a variable declarator node', async () => {
    const analysis = await analyzeSource('sample.ts', 'const run = () => 1;');

    expect(analysis.symbols).toHaveLength(1);
    expect(analysis.symbols[0]?.name).toBe('run');
    expect(analysis.symbols[0]?.kind).toBe('function');
  });
});
