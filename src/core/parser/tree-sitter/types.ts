export type SourceSymbolKind = 'function' | 'method' | 'class' | 'interface' | 'type' | 'enum' | 'variable';
export type RelationResolution = 'resolved' | 'ambiguous' | 'unresolved';

export interface SourceLocation {
  start_line: number;
  start_column: number;
  end_line: number;
  end_column: number;
}

export interface SourceSymbol {
  id: string;
  declaration_range: { start_byte: number; end_byte: number };
  file_path: string;
  name: string;
  qualified_name: string;
  kind: SourceSymbolKind;
  declaration: string;
  /** Exact declaration text from the syntax node, including its body when present. */
  source_slice: string;
  signature?: string;
  location: SourceLocation;
}

export interface SourceRelation {
  from_symbol_id: string;
  to_symbol_id: string | null;
  target_name: string;
  kind: 'calls';
  origin: SourceLocation;
  resolution: RelationResolution;
}

export interface ParserDiagnostic {
  code: 'grammar_unsupported' | 'grammar_missing' | 'runtime_unavailable' | 'extractor_unavailable' | 'syntax_recovery' | 'parse_failed';
  message: string;
}

export interface SourceAnalysis {
  file_path: string;
  language: string | null;
  status: 'parsed' | 'degraded' | 'unsupported';
  extraction: { method: 'tree-sitter' | 'unsupported'; coverage: 'partial' | 'none' };
  symbols: SourceSymbol[];
  relations: SourceRelation[];
  imports: Array<{ source: string; imported_name: string; local_name: string; shadowed: boolean }>;
  exports: Array<{ name: string; symbol_id: string }>;
  diagnostics: ParserDiagnostic[];
}

export interface WorkspaceSourceFile {
  file_path: string;
  content: string;
}
