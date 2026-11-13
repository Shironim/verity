export type DiscoveryStatus = 'complete' | 'partial';

export interface DiscoveryDiagnostic {
  code: 'FILE_LIMIT_REACHED' | 'FILE_TOO_LARGE' | 'SYMLINK_EXCLUDED' | 'UNREADABLE' | 'INVALID_MANIFEST' | 'UNSUPPORTED_ECOSYSTEM' | 'CONTRACT_CATALOG_FAILED' | 'CONFIG_INVALID';
  path: string;
  message: string;
}

export interface DiscoveredDocument {
  path: string;
  kind: 'readme' | 'architecture' | 'deployment' | 'other';
  readable: boolean;
  truncated: boolean;
  category?: 'active' | 'historical';
  status?: 'active' | 'deprecated' | 'archived';
}

export interface DiscoveredPackage {
  root_path: string;
  name: string | null;
  manifest_path: string | null;
  manifest_kind: 'package.json' | 'pyproject.toml' | 'requirements.txt' | 'go.mod' | 'Cargo.toml' | 'composer.json' | 'pom.xml' | 'build.gradle' | 'csproj' | 'Gemfile' | 'Package.swift' | null;
  languages: string[];
  frameworks: string[];
  runners: string[];
  scripts: Record<string, string>;
  entry_points: Array<{ path: string; evidence: string }>;
}

export interface EnvironmentRequirement {
  kind: string;
  source_path: string;
  evidence: string;
}

export interface ProjectCandidate {
  package_path: string;
  label: string;
  source_paths: string[];
  evidence: string;
  source_symbols?: string[];
  review_required: true;
}

export interface DocumentationComparison {
  topic: string;
  documentation_paths: string[];
  manifest_paths: string[];
  documentation_claims: string[];
  manifest_evidence: string[];
  status: 'corroborated' | 'possible_drift' | 'documentation_only' | 'manifest_only';
}

export interface ProjectDiscoveryReport {
  root_dir: string;
  status: DiscoveryStatus;
  scope: {
    files_seen: number;
    files_limit: number;
    truncated: boolean;
    excluded_directories: string[];
    ignored_patterns?: string[];
  };
  packages: DiscoveredPackage[];
  documents: DiscoveredDocument[];
  environment_requirements: EnvironmentRequirement[];
  candidates: ProjectCandidate[];
  documentation_comparisons: DocumentationComparison[];
  configured_sast: Array<{ path: string; kind: string }>;
  contract_catalog: { active_contracts: number; diagnostics: number } | null;
  open_questions: Array<{ id: string; question: string; reason: string }>;
  diagnostics: DiscoveryDiagnostic[];
}

export interface ProjectDiscoveryOptions {
  max_files?: number;
  max_file_bytes?: number;
  max_document_bytes?: number;
  contract_roots?: readonly string[];
  domain_roots?: readonly string[];
  ignore_patterns?: readonly string[];
  respect_gitignore?: boolean;
}

export type TestDiscoveryStatus = 'complete' | 'partial' | 'unsupported';
export type TestSourceStatus = 'parsed' | 'partial' | 'unsupported';
export type TestDeclarationKind = 'suite' | 'test';
export type TestNameStatus = 'static' | 'dynamic';
export type TestDeclaredDisposition = 'enabled' | 'skipped' | 'todo' | 'conditional' | 'focused';

export interface TestDiscoveryDiagnostic {
  code: 'FILE_LIMIT_REACHED' | 'FILE_TOO_LARGE' | 'UNREADABLE' | 'SYMLINK_EXCLUDED' | 'SYNTAX_RECOVERY' | 'PARSER_UNAVAILABLE' | 'UNSUPPORTED_FRAMEWORK' | 'DYNAMIC_CASES' | 'UNRESOLVED_HELPER' | 'UNRECOGNIZED_TEST_DSL' | 'NO_TESTS_FOUND';
  path?: string;
  message: string;
}

export interface DiscoveredTestSuite {
  id: string;
  name: string | null;
  name_status: TestNameStatus;
  file_path: string;
  location: { start_line: number; start_column: number; end_line: number; end_column: number };
  source_slice: string;
  parent_suite_ids: string[];
  declared_disposition: TestDeclaredDisposition;
}

export interface DiscoveredTestCase {
  id: string;
  name: string | null;
  name_status: TestNameStatus;
  file_path: string;
  location: { start_line: number; start_column: number; end_line: number; end_column: number };
  source_slice: string;
  suite_ids: string[];
  declared_disposition: TestDeclaredDisposition;
  parameterized: boolean;
  conditional: boolean;
  assertion_signals: string[];
  assertion_count?: number;
  action_signals: string[];
  mock_signals: string[];
  mock_count?: number;
  environment_signals: string[];
  context_classification: 'mock_oriented' | 'integration_oriented' | 'mixed_signals' | 'unknown';
  helper_references: Array<{ name: string; resolution: 'resolved' | 'ambiguous' | 'unresolved'; source_path?: string; source_slice?: string }>;
  relevance_review: 'UNREVIEWED';
  execution_status: 'NOT_RUN';
  oracle_assessment: 'NOT_ASSESSED';
  junit_mapping: 'UNVERIFIED';
}

export interface DiscoveredTestHelper {
  name: string;
  resolution: 'resolved' | 'ambiguous' | 'unresolved';
  source_path?: string;
  source_slice?: string;
}

export interface DiscoveredTestFile {
  file_path: string;
  package_path: string;
  framework: 'Bun' | 'Vitest' | 'Jest' | 'Playwright' | 'pytest' | 'Go test' | 'Cargo test' | 'PHPUnit' | 'JUnit' | 'xUnit' | 'Minitest' | 'unknown' | 'unsupported';
  status: TestSourceStatus;
  suites: DiscoveredTestSuite[];
  cases: DiscoveredTestCase[];
  helpers: DiscoveredTestHelper[];
  setup_hooks: string[];
  hook_contexts?: Array<{
    name: string;
    location: DiscoveredTestCase['location'];
    source_slice: string;
    suite_ids: string[];
    helper_references: DiscoveredTestHelper[];
  }>;
  diagnostics: TestDiscoveryDiagnostic[];
}

export interface TestPackageInventory {
  package_path: string;
  package_name: string | null;
  status: TestDiscoveryStatus;
  no_test_files_found: boolean;
  files: DiscoveredTestFile[];
  diagnostics: TestDiscoveryDiagnostic[];
}

export interface TestDiscoveryScope {
  package_paths?: readonly string[];
  max_files?: number;
  max_file_bytes?: number;
}

export interface TestDiscoveryReport {
  root_dir: string;
  status: TestDiscoveryStatus;
  scope: { files_limit: number; max_file_bytes: number; truncated: boolean };
  packages: TestPackageInventory[];
  diagnostics: TestDiscoveryDiagnostic[];
}
