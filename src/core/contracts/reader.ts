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

function parseMarkdownTableRows(sectionText: string): Array<Record<string, string>> {
  const lines = sectionText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const tableLines = lines.filter((l) => l.startsWith('|') && l.endsWith('|'));
  if (tableLines.length < 2) return [];

  const headers = tableLines[0]
    .slice(1, -1)
    .split('|')
    .map((h) => h.trim().toLowerCase());

  const rows: Array<Record<string, string>> = [];
  for (let i = 1; i < tableLines.length; i++) {
    const line = tableLines[i];
    if (/^\|(?:\s*:?-+:?\s*\|)+$/.test(line)) continue;
    const cells = line.slice(1, -1).split('|').map((c) => c.trim());
    const row: Record<string, string> = {};
    headers.forEach((header, idx) => {
      row[header] = cells[idx] ?? '';
    });
    rows.push(row);
  }
  return rows;
}

function extractRequirementsFromMarkdown(markdownBody: string): FeatureRequirement[] {
  const section = markdownBody.match(/##\s*(?:Kebutuhan[^#\r\n]*|Requirements)\r?\n+([\s\S]*?)(?=\r?\n##|$)/i);
  if (!section) return [];
  const rows = parseMarkdownTableRows(section[1]);
  if (rows.length > 0) {
    return rows.map((row, idx) => {
      const id = (row.id || row.kode || `REQ-${idx + 1}`).trim().replace(/^`|`$/g, '');
      const statement = row.kebutuhan || row.statement || row.perilaku || row.description || `Requirement ${id}`;
      return {
        id,
        statement,
        source: row.sumber || row.source || 'business requirements',
      };
    });
  }
  const bullets = [...section[1].matchAll(/^[*-]\s*(?:`([^`]+)`|([A-Z0-9_.-]+))[:\s-]+(.*)$/gm)];
  return bullets.map((b, idx) => ({
    id: (b[1] || b[2] || `REQ-${idx + 1}`).trim().replace(/^`|`$/g, ''),
    statement: b[3].trim(),
    source: 'business requirements',
  }));
}

function extractInvariantsFromMarkdown(markdownBody: string, requirementIds: string[]): FeatureInvariant[] {
  const section = markdownBody.match(/##\s*(?:Invariant[^#\r\n]*|Invariants)\r?\n+([\s\S]*?)(?=\r?\n##|$)/i);
  if (!section) return [];

  const parseReqLinks = (text: string): string[] => {
    const linkedReqs: string[] = [];
    for (const token of text.split(/[,;\s]+/)) {
      const t = token.trim().replace(/^`|`$/g, '');
      if (t && !linkedReqs.includes(t)) linkedReqs.push(t);
    }
    return linkedReqs;
  };

  const rows = parseMarkdownTableRows(section[1]);
  if (rows.length > 0) {
    return rows.map((row, idx) => {
      const id = (row.id || row['invariant id'] || `INV-${idx + 1}`).trim().replace(/^`|`$/g, '');
      const statement = (row.statement || row.invariant || row['invariant & kondisi berlaku'] || row.description || `Invariant ${id}`).trim();
      const rawReqs = row['kebutuhan terkait'] || row.kebutuhan || row.requirements || row.requirement_ids || '';
      let linkedReqs = rawReqs ? parseReqLinks(rawReqs) : [];
      if (linkedReqs.length === 0) {
        for (const reqId of requirementIds) {
          if (statement.includes(reqId) && !linkedReqs.includes(reqId)) linkedReqs.push(reqId);
        }
      }
      return {
        id,
        statement,
        applies_when: row.applies_when || row['applies when'] || row.kondisi || 'always',
        requirement_ids: linkedReqs,
        scope_cases: [{ id: `CASE-${id}`, description: statement }],
      };
    });
  }

  const bullets = [...section[1].matchAll(/^[*-]\s*(?:`([^`]+)`|([A-Z0-9_.-]+))[:\s-]+([\s\S]*?)(?=(?:^[*-]\s*`|[*-]\s*[A-Z0-9_.-]+:|$))/gm)];
  return bullets.map((b, idx) => {
    const id = (b[1] || b[2] || `INV-${idx + 1}`).trim();
    const rawStatement = b[3].trim().replace(/\r?\n\s*/g, ' ');

    const linkedReqs: string[] = [];
    const linkMatch = rawStatement.match(/(?:\((?:Links|Kebutuhan(?:\s+Terkait)?|Requirements?|REQ)[:\s]+([^)]+)\)|\[(?:Links|Kebutuhan(?:\s+Terkait)?|Requirements?|REQ)[:\s]+([^\]]+)\])/i);
    if (linkMatch) {
      const foundStr = linkMatch[1] || linkMatch[2];
      for (const token of foundStr.split(/[,;\s]+/)) {
        const t = token.trim().replace(/^`|`$/g, '');
        if (t && !linkedReqs.includes(t)) linkedReqs.push(t);
      }
    }

    if (linkedReqs.length === 0) {
      for (const reqId of requirementIds) {
        if (rawStatement.includes(reqId) && !linkedReqs.includes(reqId)) linkedReqs.push(reqId);
      }
    }

    return {
      id,
      statement: rawStatement,
      applies_when: 'always',
      requirement_ids: linkedReqs,
      scope_cases: [{ id: `CASE-${id}`, description: rawStatement }],
    };
  });
}

function extractScenariosFromMarkdown(markdownBody: string, invariants: FeatureInvariant[]): FeatureScenario[] {
  const section = markdownBody.match(/##\s*(?:Skenario[^#\r\n]*|Scenarios)\r?\n+([\s\S]*?)(?=\r?\n##|$)/i);
  if (!section) return [];
  const rows = parseMarkdownTableRows(section[1]);
  if (rows.length === 0) return [];

  const invariantById = new Map(invariants.map((inv) => [inv.id, inv]));

  return rows.map((row, idx) => {
    const id = (row.id || `SCN-${String(idx + 1).padStart(2, '0')}`).trim().replace(/^`|`$/g, '');
    const rawKind = (row.tipe || row.kind || row.type || '').trim().toLowerCase();
    const kind = rawKind === 'happy' || rawKind === 'unhappy' || rawKind === 'edge' ? rawKind : undefined;
    const given = row.kondisi || row['kondisi (given/when)'] || row.given || row['initial condition'] || 'Given condition';
    const when = row.aksi || row.when || row.action || 'dieksekusi';
    const then = row['hasil yang diharapkan'] || row['hasil yang diharapkan (then)'] || row['hasil yang diharapkan (then / oracle)'] || row.then || row['expected outcome'] || row['expected result'] || 'Expected outcome';

    const rawInv = row.invariant || row['invariant terkait'] || row.invariants || row.invariant_id || '';
    const coverage: FeatureScenario['coverage'] = [];
    if (rawInv.trim()) {
      for (const token of rawInv.split(/[,;\s]+/)) {
        const invId = token.trim().replace(/^`|`$/g, '');
        if (!invId) continue;
        const matchedInv = invariantById.get(invId);
        const scopeCaseIds = matchedInv ? matchedInv.scope_cases.map((sc) => sc.id) : [`CASE-${invId}`];
        coverage.push({ invariant_id: invId, scope_case_ids: scopeCaseIds });
      }
    } else {
      for (const inv of invariants) {
        if (given.includes(inv.id) || then.includes(inv.id)) {
          coverage.push({ invariant_id: inv.id, scope_case_ids: inv.scope_cases.map((sc) => sc.id) });
        }
      }
    }

    return {
      id,
      ...(kind ? { kind } : {}),
      given,
      when,
      then,
      coverage,
      oracle: {
        reference: row.sumber || row.reference || 'docs/feature',
        expected_result_source: then,
      },
    };
  });
}

function extractImplementationLinks(markdownBody: string): { key_files: string[]; test_files: string[] } {
  const keyFiles: string[] = [];
  const testFiles: string[] = [];

  const traceMatch = markdownBody.match(/Titik penelusuran:\s*(.*?)(?=\.?\s*Bahan verifikasi:|\r?\n|$)/i);
  if (traceMatch) {
    const links = [...traceMatch[1].matchAll(/\[[^\]]+\]\(([^)#]+)(?:#[^)]*)?\)/g)];
    for (const link of links) {
      const rawPath = link[1].replace(/^\.\.\/\.\.\//, '').replace(/^\.\//, '');
      if (rawPath && !rawPath.startsWith('../') && !keyFiles.includes(rawPath)) keyFiles.push(rawPath);
    }
  }

  const verifyMatch = markdownBody.match(/Bahan verifikasi:\s*(.*?)(?=\.\s+[A-Z]|\r?\n|$)/i);
  if (verifyMatch) {
    const links = [...verifyMatch[1].matchAll(/\[[^\]]+\]\(([^)#]+)(?:#[^)]*)?\)/g)];
    for (const link of links) {
      const rawPath = link[1].replace(/^\.\.\/\.\.\//, '').replace(/^\.\//, '');
      if (rawPath && !rawPath.startsWith('../') && !testFiles.includes(rawPath)) testFiles.push(rawPath);
    }
  }

  return { key_files: keyFiles, test_files: testFiles };
}

export function parseFeatureContract(markdown: string): FeatureContract {
  const frontmatterMatch = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  let root: Record<string, unknown> = {};
  let markdownBody = markdown;

  if (frontmatterMatch) {
    const document = parseDocument(frontmatterMatch[1], { uniqueKeys: true });
    if (document.errors.length > 0) {
      throw new Error(`Invalid contract YAML: ${document.errors.map((error) => error.message).join('; ')}`);
    }
    root = requireRecord(document.toJS({ maxAliasCount: 20 }), 'frontmatter');
    markdownBody = markdown.slice(frontmatterMatch[0].length);
  } else {
    // Check if markdown contains contract identity in header
    const hasFeatureIdHeader = /Feature ID:\s*`?[a-zA-Z0-9_.-]+`?/i.test(markdown);
    if (!hasFeatureIdHeader) {
      throw new Error('Feature contract must start with a YAML frontmatter block or declare Feature ID.');
    }
  }

  const schema = root.contract_schema !== undefined
    ? requireString(root.contract_schema, 'contract_schema')
    : 'verity.feature.v2';
  if (schema !== 'verity.feature.v2') {
    throw new Error("Contract field 'contract_schema' must equal 'verity.feature.v2'.");
  }

  // Feature ID
  let featureId: string;
  if (root.feature_id !== undefined) {
    featureId = requireString(root.feature_id, 'feature_id');
  } else {
    const m = markdownBody.match(/Feature ID:\s*`?([a-zA-Z0-9_.-]+)`?/i);
    if (!m) throw new Error("Contract field 'feature_id' must be specified in frontmatter or Markdown header.");
    featureId = m[1].trim();
  }

  // Domain
  let domain: string;
  if (root.domain !== undefined) {
    domain = requireString(root.domain, 'domain');
  } else {
    const m = markdownBody.match(/Domain:\s*(?:[^(]*\(`?([a-zA-Z0-9_.-]+)`?\)?|`?([a-zA-Z0-9_.-]+)`?)/i);
    if (!m) throw new Error("Contract field 'domain' must be specified in frontmatter or Markdown header.");
    domain = (m[1] || m[2]).trim();
  }

  // Owner
  let owner: string;
  if (root.owner !== undefined) {
    owner = requireString(root.owner, 'owner');
  } else {
    const m = markdownBody.match(/Pemilik[^:]*:\s*([^\r\n;]+)/i);
    owner = m ? m[1].trim() : 'team';
  }

  // Status
  let status: 'draft' | 'approved';
  if (root.status !== undefined) {
    if (root.status !== 'draft' && root.status !== 'approved') {
      throw new Error("Contract field 'status' must be 'draft' or 'approved'.");
    }
    status = root.status;
  } else {
    const m = markdownBody.match(/Status[^:]*:\s*(draft|approved)/i);
    status = m ? (m[1].toLowerCase() as 'draft' | 'approved') : 'draft';
  }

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
    revision = 1;
  }

  // Purpose
  let purpose: string;
  if (root.purpose !== undefined) {
    purpose = requireString(root.purpose, 'purpose');
  } else {
    const m = markdownBody.match(/##\s*(?:Tujuan[^#\r\n]*|Purpose)\r?\n+([\s\S]*?)(?=\r?\n##|$)/i);
    purpose = m ? m[1].trim().replace(/\r?\n+/g, ' ') : `Business specification for ${featureId}`;
  }

  // Scope
  let scopeIncludes: string[] = [];
  let scopeExcludes: FeatureContract['scope']['excludes'] = [];
  if (root.scope !== undefined) {
    const scopeObj = requireRecord(root.scope, 'scope');
    scopeIncludes = requireStringArray(scopeObj.includes, 'scope.includes');
    scopeExcludes = readScopeExclusions(scopeObj.excludes, 'scope.excludes');
  } else {
    scopeIncludes = [`Core functionality for ${featureId}`];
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
    implementationObj = extractImplementationLinks(markdownBody);
  }

  // Requirements
  let requirements: FeatureRequirement[];
  if (root.requirements !== undefined) {
    requirements = readRequirements(root.requirements);
  } else {
    requirements = extractRequirementsFromMarkdown(markdownBody);
  }

  // Invariants
  let invariants: FeatureInvariant[];
  if (root.invariants !== undefined) {
    invariants = readInvariants(root.invariants);
  } else {
    invariants = extractInvariantsFromMarkdown(markdownBody, requirements.map((r) => r.id));
  }

  // Scenarios
  let scenarios: FeatureScenario[];
  if (root.scenarios !== undefined) {
    scenarios = readScenarios(root.scenarios);
  } else {
    scenarios = extractScenariosFromMarkdown(markdownBody, invariants);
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
