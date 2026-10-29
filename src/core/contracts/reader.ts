import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { parseDocument } from 'yaml';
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
    return {
      id: requireString(row.id, `scenarios[${index}].id`),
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

function readApprovalReview(value: unknown): NonNullable<FeatureContract['approval_review']> {
  const review = requireRecord(value, 'approval_review');
  const reviewedAt = requireString(review.reviewed_at, 'approval_review.reviewed_at');
  if (!Number.isFinite(Date.parse(reviewedAt)) || new Date(reviewedAt).toISOString() !== reviewedAt) {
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
  const frontmatter = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!frontmatter) throw new Error('Feature contract must start with a YAML frontmatter block.');

  const document = parseDocument(frontmatter[1], { uniqueKeys: true });
  if (document.errors.length > 0) {
    throw new Error(`Invalid contract YAML: ${document.errors.map((error) => error.message).join('; ')}`);
  }
  const root = requireRecord(document.toJS({ maxAliasCount: 20 }), 'frontmatter');
  if (root.contract_schema !== 'verity.feature.v2') {
    throw new Error("Contract field 'contract_schema' must equal 'verity.feature.v2'.");
  }
  if (root.status !== 'draft' && root.status !== 'approved') {
    throw new Error("Contract field 'status' must be 'draft' or 'approved'.");
  }
  if (typeof root.revision === 'string') {
    if (!root.revision.trim()) throw new Error("Contract field 'revision' must not be empty.");
  } else if (typeof root.revision === 'number') {
    if (!Number.isSafeInteger(root.revision) || root.revision < 1) {
      throw new Error("Contract field 'revision' must be a positive safe integer when numeric.");
    }
  } else {
    throw new Error("Contract field 'revision' must be a non-empty string or positive safe integer.");
  }

  const scope = requireRecord(root.scope, 'scope');
  const integrations = requireRecord(root.integrations, 'integrations');
  const implementation = requireRecord(root.implementation, 'implementation');
  const preconditions = requireStringArray(root.preconditions, 'preconditions');
  const postconditions = requireStringArray(root.postconditions, 'postconditions');
  const failureEffects = requireStringArray(root.failure_effects, 'failure_effects');
  const requirements = readRequirements(root.requirements);
  const invariants = readInvariants(root.invariants);
  const scenarios = readScenarios(root.scenarios);
  const verifications = readVerifications(root.verifications);
  const openQuestions = readOpenQuestions(root.open_questions);
  const approvalReview = root.approval_review === undefined ? undefined : readApprovalReview(root.approval_review);

  return {
    contract_schema: 'verity.feature.v2',
    feature_id: requireString(root.feature_id, 'feature_id'),
    domain: requireString(root.domain, 'domain'),
    owner: requireString(root.owner, 'owner'),
    status: root.status,
    ...(approvalReview ? { approval_review: approvalReview } : {}),
    revision: root.revision,
    purpose: requireString(root.purpose, 'purpose'),
    scope: {
      includes: requireStringArray(scope.includes, 'scope.includes'),
      excludes: readScopeExclusions(scope.excludes, 'scope.excludes'),
    },
    requirements,
    invariants,
    preconditions,
    postconditions,
    failure_effects: failureEffects,
    scenarios,
    integrations: {
      entry_points: requireStringArray(integrations.entry_points, 'integrations.entry_points'),
      dependencies: requireStringArray(integrations.dependencies, 'integrations.dependencies'),
      shared_rules: requireStringArray(integrations.shared_rules, 'integrations.shared_rules'),
    },
    implementation: {
      key_files: requireStringArray(implementation.key_files, 'implementation.key_files'),
      test_files: requireStringArray(implementation.test_files, 'implementation.test_files'),
    },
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
