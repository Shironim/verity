import { parseDocument } from 'yaml';
import type { DomainRecord, DomainSharedRule, DomainTerm } from './types';

function requireRecord(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Domain field '${field}' must be an object.`);
  }
  return value as Record<string, unknown>;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`Domain field '${field}' must be a non-empty string.`);
  }
  return value.trim();
}

function requireStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new Error(`Domain field '${field}' must be an array of non-empty strings.`);
  }
  return value.map((item) => item.trim());
}

function readTerms(value: unknown): DomainTerm[] {
  if (!Array.isArray(value)) throw new Error("Domain field 'terms' must be an array.");
  return value.map((item, index) => {
    const term = requireRecord(item, `terms[${index}]`);
    return {
      id: requireString(term.id, `terms[${index}].id`),
      definition: requireString(term.definition, `terms[${index}].definition`),
    };
  });
}

function readSharedRules(value: unknown): DomainSharedRule[] {
  if (!Array.isArray(value)) throw new Error("Domain field 'shared_rules' must be an array.");
  return value.map((item, index) => {
    const rule = requireRecord(item, `shared_rules[${index}]`);
    return {
      id: requireString(rule.id, `shared_rules[${index}].id`),
      statement: requireString(rule.statement, `shared_rules[${index}].statement`),
      source: requireString(rule.source, `shared_rules[${index}].source`),
    };
  });
}

export function parseDomainRecord(markdown: string): DomainRecord {
  const frontmatter = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!frontmatter) throw new Error('Domain record must start with a YAML frontmatter block.');

  const document = parseDocument(frontmatter[1], { uniqueKeys: true });
  if (document.errors.length > 0) {
    throw new Error(`Invalid domain YAML: ${document.errors.map((error) => error.message).join('; ')}`);
  }
  const root = requireRecord(document.toJS({ maxAliasCount: 20 }), 'frontmatter');
  if (root.domain_schema !== 'verity.domain.v1') {
    throw new Error("Domain field 'domain_schema' must equal 'verity.domain.v1'.");
  }
  return {
    domain_schema: 'verity.domain.v1',
    domain_id: requireString(root.domain_id, 'domain_id'),
    owner: requireString(root.owner, 'owner'),
    terms: readTerms(root.terms),
    features: requireStringArray(root.features, 'features'),
    shared_rules: readSharedRules(root.shared_rules),
  };
}
