import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { parseDocument } from 'yaml';
import { compileBusinessMarkdown } from './markdown';
import type {
  FeatureContract,
  FeatureInvariant,
  FeatureRequirement,
  FeatureScenario,
  FeatureScopeCase,
  FeatureVerification,
} from './types';

function requireRecord(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Contract field '${field}' must be an object.`);
  }
  return value as Record<string, unknown>;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`Contract field '${field}' must be a non-empty string.`);
  }
  return value.trim();
}

function requireStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new Error(`Contract field '${field}' must be an array of non-empty strings.`);
  }
  return value.map((item) => item.trim());
}

function readRequirements(value: unknown): FeatureRequirement[] {
  if (!Array.isArray(value)) throw new Error("Contract field 'requirements' must be an array.");
  return value.map((item, index) => {
    const row = requireRecord(item, `requirements[${index}]`);
    const nonApplicability = row.non_applicability === undefined
      ? undefined
      : (() => {
        const decision = requireRecord(row.non_applicability, `requirements[${index}].non_applicability`);
        return {
          id: requireString(decision.id, `requirements[${index}].non_applicability.id`),
          reason: requireString(decision.reason, `requirements[${index}].non_applicability.reason`),
          source: requireString(decision.source, `requirements[${index}].non_applicability.source`),
        };
      })();
    return {
      id: requireString(row.id, `requirements[${index}].id`),
      statement: requireString(row.statement, `requirements[${index}].statement`),
      source: requireString(row.source, `requirements[${index}].source`),
      ...(nonApplicability ? { non_applicability: nonApplicability } : {}),
    };
  });
}

function readScopeCases(value: unknown, field: string): FeatureScopeCase[] {
  if (!Array.isArray(value)) throw new Error(`Contract field '${field}' must be an array.`);
  return value.map((item, index) => {
    const row = requireRecord(item, `${field}[${index}]`);
    return {
      id: requireString(row.id, `${field}[${index}].id`),
      description: requireString(row.description, `${field}[${index}].description`),
    };
  });
}

function readScopeExclusions(value: unknown, field: string): FeatureContract['scope']['excludes'] {
  if (!Array.isArray(value)) throw new Error(`Contract field '${field}' must be an array.`);
  return value.map((item, index) => {
    const exclusion = requireRecord(item, `${field}[${index}]`);
    return {
      id: requireString(exclusion.id, `${field}[${index}].id`),
      statement: requireString(exclusion.statement, `${field}[${index}].statement`),
      source: requireString(exclusion.source, `${field}[${index}].source`),
    };
  });
}

function readOptionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`Contract field '${field}' must be a string when provided.`);
  return value.trim() || undefined;
}

function readInvariants(value: unknown): FeatureInvariant[] {
  if (!Array.isArray(value)) throw new Error("Contract field 'invariants' must be an array.");
  return value.map((item, index) => {
    const row = requireRecord(item, `invariants[${index}]`);
    return {
      id: requireString(row.id, `invariants[${index}].id`),
      statement: requireString(row.statement, `invariants[${index}].statement`),
      applies_when: requireString(row.applies_when, `invariants[${index}].applies_when`),
      requirement_ids: requireStringArray(row.requirement_ids, `invariants[${index}].requirement_ids`),
      scope_cases: readScopeCases(row.scope_cases, `invariants[${index}].scope_cases`),
    };
  });
}

function readScenarioCoverage(value: unknown, field: string): FeatureScenario['coverage'] {
  if (!Array.isArray(value)) throw new Error(`Contract field '${field}' must be an array.`);
  return value.map((item, index) => {
    const row = requireRecord(item, `${field}[${index}]`);
    return {
      invariant_id: requireString(row.invariant_id, `${field}[${index}].invariant_id`),
      scope_case_ids: requireStringArray(row.scope_case_ids, `${field}[${index}].scope_case_ids`),
    };
  });
}

function readScenarioOracle(value: unknown, field: string): FeatureScenario['oracle'] {
  if (value === undefined) return undefined;
  const oracle = requireRecord(value, field);
  return {
    reference: readOptionalString(oracle.reference, `${field}.reference`),
    expected_result_source: readOptionalString(oracle.expected_result_source, `${field}.expected_result_source`),
  };
}

function readScenarios(value: unknown): FeatureScenario[] {
  if (!Array.isArray(value)) throw new Error("Contract field 'scenarios' must be an array.");
  return value.map((item, index) => {
    const row = requireRecord(item, `scenarios[${index}]`);
    const rawKind = readOptionalString(row.kind, `scenarios[${index}].kind`)?.toLowerCase();
    const kind = rawKind === 'happy' || rawKind === 'unhappy' || rawKind === 'edge' ? rawKind : undefined;
    return {
      id: requireString(row.id, `scenarios[${index}].id`),
      ...(kind ? { kind } : {}),
      coverage: readScenarioCoverage(row.coverage, `scenarios[${index}].coverage`),
      oracle: readScenarioOracle(row.oracle, `scenarios[${index}].oracle`),
      given: requireString(row.given, `scenarios[${index}].given`),
      when: requireString(row.when, `scenarios[${index}].when`),
      then: requireString(row.then, `scenarios[${index}].then`),
    };
  });
}

function readVerifications(value: unknown): FeatureVerification[] {
  if (!Array.isArray(value)) throw new Error("Contract field 'verifications' must be an array.");
  return value.map((item, index) => {
    const row = requireRecord(item, `verifications[${index}]`);
    const kind = requireString(row.kind, `verifications[${index}].kind`);
    if (!['junit', 'contract', 'mutation', 'formal', 'manual'].includes(kind)) {
      throw new Error(`Contract field 'verifications[${index}].kind' has unsupported value '${kind}'.`);
    }
    if (typeof row.required !== 'boolean') {
      throw new Error(`Contract field 'verifications[${index}].required' must be a boolean.`);
    }
    return {
      id: requireString(row.id, `verifications[${index}].id`),
      covers_scenarios: requireStringArray(row.covers_scenarios, `verifications[${index}].covers_scenarios`),
      kind: kind as FeatureVerification['kind'],
      test_case_ids: requireStringArray(row.test_case_ids, `verifications[${index}].test_case_ids`),
      required: row.required,
    };
  });
}

const UTC_ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

function readApprovalReview(value: unknown): NonNullable<FeatureContract['approval_review']> {
  const review = requireRecord(value, 'approval_review');
  const reviewedAt = requireString(review.reviewed_at, 'approval_review.reviewed_at');
  const parsedMs = Date.parse(reviewedAt);
  if (!UTC_ISO_TIMESTAMP_RE.test(reviewedAt) || !Number.isFinite(parsedMs)) {
    throw new Error("Contract field 'approval_review.reviewed_at' must be a valid UTC ISO timestamp.");
  }
  return {
    reviewer: requireString(review.reviewer, 'approval_review.reviewer'),
    reviewed_at: reviewedAt,
    reference: requireString(review.reference, 'approval_review.reference'),
  };
}

function readOpenQuestions(value: unknown): FeatureContract['open_questions'] {
  if (!Array.isArray(value)) throw new Error("Contract field 'open_questions' must be an array.");
  return value.map((item, index) => {
    const row = requireRecord(item, `open_questions[${index}]`);
    if (typeof row.blocks_verification !== 'boolean') {
      throw new Error(`Contract field 'open_questions[${index}].blocks_verification' must be a boolean.`);
    }
    return {
      id: requireString(row.id, `open_questions[${index}].id`),
      question: requireString(row.question, `open_questions[${index}].question`),
      blocks_verification: row.blocks_verification,
    };
  });
}

export function parseFeatureContract(markdown: string): FeatureContract {
  const frontmatterMatch = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!frontmatterMatch) throw new Error('Feature contract must start with a YAML frontmatter block.');
  const document = parseDocument(frontmatterMatch[1], { uniqueKeys: true });
  if (document.errors.length > 0) throw new Error(`Invalid contract YAML: ${document.errors.map((error) => error.message).join('; ')}`);
  const root = requireRecord(document.toJS({ maxAliasCount: 20 }), 'frontmatter');
  const markdownBody = markdown.slice(frontmatterMatch[0].length);
  const schema = requireString(root.contract_schema, 'contract_schema');
  if (schema !== 'verity.feature.v2') throw new Error("Contract field 'contract_schema' must equal 'verity.feature.v2'.");
  const featureId = requireString(root.feature_id, 'feature_id');
  const domain = requireString(root.domain, 'domain');
  const owner = requireString(root.owner, 'owner');
  if (root.status !== 'draft' && root.status !== 'approved') throw new Error("Contract field 'status' must be 'draft' or 'approved'.");
  const status = root.status;

  // Revision
  let revision: string | number;
  if (root.revision !== undefined) {
    if (typeof root.revision === 'string') {
      if (!root.revision.trim()) throw new Error("Contract field 'revision' must not be empty.");
      revision = root.revision;
    } else if (typeof root.revision === 'number') {
      if (!Number.isSafeInteger(root.revision) || root.revision < 1) {
        throw new Error("Contract field 'revision' must be a positive safe integer when numeric.");
      }
      revision = root.revision;
    } else {
      throw new Error("Contract field 'revision' must be a non-empty string or positive safe integer.");
    }
  } else {
    throw new Error("Contract field 'revision' must be declared explicitly.");
  }

  // Purpose
  let purpose: string;
  if (root.purpose !== undefined) {
    purpose = requireString(root.purpose, 'purpose');
  } else {
    const m = markdownBody.match(/##\s*(?:Tujuan[^#\r\n]*|Purpose)\r?\n+([\s\S]*?)(?=\r?\n##|$)/i);
    purpose = m ? m[1].trim().replace(/\r?\n+/g, ' ') : '';
  }

  // Scope
  let scopeIncludes: string[] = [];
  let scopeExcludes: FeatureContract['scope']['excludes'] = [];
  if (root.scope !== undefined) {
    const scopeObj = requireRecord(root.scope, 'scope');
    scopeIncludes = requireStringArray(scopeObj.includes, 'scope.includes');
    scopeExcludes = readScopeExclusions(scopeObj.excludes, 'scope.excludes');
  } else {
    scopeIncludes = [];
  }

  // Integrations
  let integrationsObj: FeatureContract['integrations'] = { entry_points: [], dependencies: [], shared_rules: [] };
  if (root.integrations !== undefined) {
    const rawIntegrations = requireRecord(root.integrations, 'integrations');
    integrationsObj = {
      entry_points: requireStringArray(rawIntegrations.entry_points, 'integrations.entry_points'),
      dependencies: requireStringArray(rawIntegrations.dependencies, 'integrations.dependencies'),
      shared_rules: requireStringArray(rawIntegrations.shared_rules, 'integrations.shared_rules'),
    };
  }

  // Implementation (key_files, test_files)
  let implementationObj: FeatureContract['implementation'] = { key_files: [], test_files: [] };
  if (root.implementation !== undefined) {
    const rawImpl = requireRecord(root.implementation, 'implementation');
    implementationObj = {
      key_files: requireStringArray(rawImpl.key_files, 'implementation.key_files'),
      test_files: requireStringArray(rawImpl.test_files, 'implementation.test_files'),
    };
  } else {
    implementationObj = { key_files: [], test_files: [] };
  }

  const compiled = compileBusinessMarkdown(markdownBody, frontmatterMatch ? frontmatterMatch[0].split('\n').length - 1 : 0);
  for (const field of ['requirements', 'invariants', 'scenarios'] as const) {
    if (root[field] !== undefined && compiled.sections.has(field)) {
      throw new Error(`Contract field '${field}' is declared in YAML and Markdown at line ${compiled.sections.get(field)!.line}; use one owner.`);
    }
  }

  // Requirements
  let requirements: FeatureRequirement[];
  if (root.requirements !== undefined) {
    requirements = readRequirements(root.requirements);
  } else {
    requirements = compiled.requirements;
  }

  // Invariants
  let invariants: FeatureInvariant[];
  if (root.invariants !== undefined) {
    invariants = readInvariants(root.invariants);
  } else {
    invariants = compiled.invariants;
  }

  // Scenarios
  let scenarios: FeatureScenario[];
  if (root.scenarios !== undefined) {
    scenarios = readScenarios(root.scenarios);
  } else {
    scenarios = compiled.scenarios;
  }

  // Verifications
  let verifications: FeatureVerification[];
  if (root.verifications !== undefined) {
    verifications = readVerifications(root.verifications);
  } else {
    verifications = [];
  }

  // Preconditions, Postconditions, Failure Effects
  const preconditions = root.preconditions !== undefined ? requireStringArray(root.preconditions, 'preconditions') : [];
  const postconditions = root.postconditions !== undefined ? requireStringArray(root.postconditions, 'postconditions') : [];
  const failureEffects = root.failure_effects !== undefined ? requireStringArray(root.failure_effects, 'failure_effects') : [];

  // Open Questions
  const openQuestions = root.open_questions !== undefined ? readOpenQuestions(root.open_questions) : [];

  // Approval Review
  const approvalReview = root.approval_review === undefined ? undefined : readApprovalReview(root.approval_review);

  return {
    contract_schema: 'verity.feature.v2',
    feature_id: featureId,
    domain,
    owner,
    status,
    ...(approvalReview ? { approval_review: approvalReview } : {}),
    revision,
    purpose,
    scope: {
      includes: scopeIncludes,
      excludes: scopeExcludes,
    },
    requirements,
    invariants,
    preconditions,
    postconditions,
    failure_effects: failureEffects,
    scenarios,
    integrations: integrationsObj,
    implementation: implementationObj,
    verifications,
    open_questions: openQuestions,
  };
}

export function readFeatureContract(filePath: string, rootDir: string = process.cwd()): {
  filePath: string;
  contract: FeatureContract;
} {
  const absolutePath = isAbsolute(filePath) ? filePath : resolve(rootDir, filePath);
  let markdown: string;
  try {
    markdown = readFileSync(absolutePath, 'utf8');
  } catch (error) {
    throw new ContractReadError(absolutePath, error);
  }
  return { filePath: absolutePath, contract: parseFeatureContract(markdown) };
}

export class ContractReadError extends Error {
  readonly file_path: string;
  readonly cause: unknown;

  constructor(filePath: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`Could not read contract '${filePath}': ${detail}`);
    this.name = 'ContractReadError';
    this.file_path = filePath;
    this.cause = cause;
  }
}
