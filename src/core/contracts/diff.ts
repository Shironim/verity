import { createHash } from 'node:crypto';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { parseDocument } from 'yaml';
import { parseDomainRecord } from './domain';
import { parseFeatureContract } from './reader';
import type { FeatureContract } from './types';

export type DocumentKind = 'contract' | 'domain';

export type DocumentDiffClassification =
  | 'NORMATIVE_CHANGED'
  | 'CONTEXT_PROSE_CHANGED'
  | 'FORMAT_ONLY_CHANGED';

export interface DocumentSectionLines {
  section: string;
  zone: 'normative' | 'context';
  lines: string[];
}

export interface DocumentSectionDiff {
  section: string;
  zone: 'normative' | 'context';
  added: string[];
  removed: string[];
}

export interface ContractDocumentDiff {
  file_path: string;
  doc_kind: DocumentKind;
  classification: DocumentDiffClassification;
  normative_changed: boolean;
  context_changed: boolean;
  requires_reverification: boolean;
  changed_sections: DocumentSectionDiff[];
  notes_in_normative_sections?: Array<{ section: string; lines: string[] }>;
  baseline_text_unavailable?: boolean;
}

export interface DocumentZoneAnalysis {
  kind: DocumentKind;
  raw_sha256: string;
  normative_sha256: string;
  context_sha256: string;
  sections: DocumentSectionLines[];
  notes_in_normative_sections: Array<{ section: string; lines: string[] }>;
}

export interface AdvisorySignal {
  code: 'PROSE_CONTEXT_CHANGED' | 'SECTION_NOTES_OUTSIDE_TABLE';
  path: string;
  message: string;
}

type MdNode = {
  type: string;
  value?: string;
  depth?: number;
  children?: MdNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
};

const NORMATIVE_SECTION_HEADINGS = [
  /^(?:Kebutuhan\b.*|Requirements)$/i,
  /^(?:Invariant\b.*|Invariants)$/i,
  /^(?:Skenario\b.*|Scenarios)$/i,
];

function nodeText(node: MdNode): string {
  return node.value ?? (node.children ?? []).map(nodeText).join('');
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
    : item);
}

function normalizeSectionLines(snippet: string): string[] {
  return snippet
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/\s+$/g, ''))
    .filter((line) => line.trim().length > 0);
}

function formatContractNormativeSections(contract: FeatureContract, yamlPurpose?: string): DocumentSectionLines[] {
  const yamlLines: string[] = [
    `contract_schema: ${contract.contract_schema}`,
    `feature_id: ${contract.feature_id}`,
    `domain: ${contract.domain}`,
    `owner: ${contract.owner}`,
    `status: ${contract.status}`,
    `revision: ${JSON.stringify(contract.revision)}`,
  ];
  if (yamlPurpose !== undefined) {
    yamlLines.push(`purpose: ${JSON.stringify(yamlPurpose)}`);
  }
  if (contract.approval_review) {
    yamlLines.push(`approval_review: ${JSON.stringify(contract.approval_review)}`);
  }
  if (contract.scope.includes.length > 0 || contract.scope.excludes.length > 0) {
    yamlLines.push(`scope.includes: ${JSON.stringify(contract.scope.includes)}`);
    for (const ex of contract.scope.excludes) {
      yamlLines.push(`scope.exclude[${ex.id}]: ${ex.statement} (source: ${ex.source})`);
    }
  }
  if (contract.preconditions.length > 0) yamlLines.push(`preconditions: ${JSON.stringify(contract.preconditions)}`);
  if (contract.postconditions.length > 0) yamlLines.push(`postconditions: ${JSON.stringify(contract.postconditions)}`);
  if (contract.failure_effects.length > 0) yamlLines.push(`failure_effects: ${JSON.stringify(contract.failure_effects)}`);
  yamlLines.push(`integrations.entry_points: ${JSON.stringify(contract.integrations.entry_points)}`);
  yamlLines.push(`integrations.dependencies: ${JSON.stringify(contract.integrations.dependencies)}`);
  yamlLines.push(`integrations.shared_rules: ${JSON.stringify(contract.integrations.shared_rules)}`);
  yamlLines.push(`implementation.key_files: ${JSON.stringify(contract.implementation.key_files)}`);
  yamlLines.push(`implementation.test_files: ${JSON.stringify(contract.implementation.test_files)}`);
  for (const v of contract.verifications) {
    yamlLines.push(
      `verification[${v.id}]: kind=${v.kind} required=${v.required} covers=${JSON.stringify(v.covers_scenarios)} test_case_ids=${JSON.stringify(v.test_case_ids)}`,
    );
  }
  for (const q of contract.open_questions) {
    yamlLines.push(`open_question[${q.id}]: blocks_verification=${q.blocks_verification} question=${JSON.stringify(q.question)}`);
  }

  const reqLines = contract.requirements.map((req) => {
    const nonApp = req.non_applicability
      ? ` | non_applicability=${JSON.stringify(req.non_applicability)}`
      : '';
    return `${req.id} | ${req.statement} | ${req.source}${nonApp}`;
  });

  const invLines = contract.invariants.map((inv) => {
    const cases = inv.scope_cases.map((c) => `${c.id}:${c.description}`).join('; ');
    return `${inv.id} | reqs=[${inv.requirement_ids.join(', ')}] | ${inv.statement} | when=${inv.applies_when} | cases=[${cases}]`;
  });

  const scnLines = contract.scenarios.map((scn) => {
    const cov = scn.coverage.map((c) => `${c.invariant_id}->[${c.scope_case_ids.join(',')}]`).join('; ');
    const oracle = scn.oracle
      ? `ref=${scn.oracle.reference ?? ''} expected=${scn.oracle.expected_result_source ?? ''}`
      : 'none';
    return `${scn.id} | ${scn.kind ?? 'unspecified'} | cov=[${cov}] | given=${scn.given} | when=${scn.when} | then=${scn.then} | oracle=${oracle}`;
  });

  const sections: DocumentSectionLines[] = [
    { section: 'YAML Frontmatter', zone: 'normative', lines: yamlLines },
    { section: 'Table: Requirements', zone: 'normative', lines: reqLines },
    { section: 'Table: Invariants', zone: 'normative', lines: invLines },
    { section: 'Table: Scenarios', zone: 'normative', lines: scnLines },
  ];
  return sections;
}

function extractContextSectionsFromBody(
  body: string,
  skipTablesInNormativeSections: boolean,
): {
  contextSections: DocumentSectionLines[];
  notesInNormativeSections: Array<{ section: string; lines: string[] }>;
} {
  const tree = fromMarkdown(body, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  const order: string[] = [];
  const bySection = new Map<string, string[]>();
  const notesByNormSection = new Map<string, string[]>();

  let currentSection = 'Preamble';
  let insideNormativeTableSection = false;

  const pushLines = (target: Map<string, string[]>, key: string, lines: string[], trackOrder = false) => {
    if (lines.length === 0) return;
    if (trackOrder && !target.has(key)) order.push(key);
    const existing = target.get(key) ?? [];
    existing.push(...lines);
    target.set(key, existing);
  };

  for (const node of tree.children as MdNode[]) {
    if (node.type === 'heading' && (node.depth ?? 6) <= 2) {
      const heading = nodeText(node).trim() || 'Untitled Section';
      currentSection = heading;
      insideNormativeTableSection = skipTablesInNormativeSections
        && node.depth === 2
        && NORMATIVE_SECTION_HEADINGS.some((pattern) => pattern.test(heading));
      continue;
    }

    if (node.type === 'table' && insideNormativeTableSection) {
      continue;
    }

    const startOffset = node.position?.start.offset;
    const endOffset = node.position?.end.offset;
    if (startOffset === undefined || endOffset === undefined) continue;
    const rawSlice = body.slice(startOffset, endOffset);
    const lines = normalizeSectionLines(rawSlice);
    if (lines.length === 0) continue;

    pushLines(bySection, currentSection, lines, true);
    if (insideNormativeTableSection) {
      pushLines(notesByNormSection, currentSection, lines);
    }
  }

  return {
    contextSections: order.map((section) => ({
      section,
      zone: 'context' as const,
      lines: bySection.get(section) ?? [],
    })),
    notesInNormativeSections: [...notesByNormSection.entries()].map(([section, lines]) => ({ section, lines })),
  };
}

export function analyzeContractDocumentZones(rawMarkdown: string): DocumentZoneAnalysis {
  const frontmatterMatch = rawMarkdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!frontmatterMatch) {
    throw new Error('Feature contract must start with a YAML frontmatter block.');
  }
  const doc = parseDocument(frontmatterMatch[1], { uniqueKeys: true });
  const frontmatterRoot = (doc.toJS({ maxAliasCount: 20 }) ?? {}) as Record<string, unknown>;
  const yamlPurpose = typeof frontmatterRoot.purpose === 'string' ? frontmatterRoot.purpose.trim() : undefined;

  const contract = parseFeatureContract(rawMarkdown);
  const { purpose: _prosePurpose, ...normative } = contract;
  const normativeSections = formatContractNormativeSections(contract, yamlPurpose);
  const body = rawMarkdown.slice(frontmatterMatch[0].length);
  const { contextSections, notesInNormativeSections } = extractContextSectionsFromBody(body, true);

  return {
    kind: 'contract',
    raw_sha256: sha256(rawMarkdown),
    normative_sha256: sha256(canonicalJson({ ...normative, purpose: yamlPurpose })),
    context_sha256: sha256(JSON.stringify(contextSections)),
    sections: [...normativeSections, ...contextSections],
    notes_in_normative_sections: notesInNormativeSections,
  };
}

export function analyzeDomainDocumentZones(rawMarkdown: string): DocumentZoneAnalysis {
  const frontmatterMatch = rawMarkdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!frontmatterMatch) {
    throw new Error('Domain record must start with a YAML frontmatter block.');
  }
  const domain = parseDomainRecord(rawMarkdown);
  const yamlLines: string[] = [
    `domain_schema: ${domain.domain_schema}`,
    `domain_id: ${domain.domain_id}`,
    `owner: ${domain.owner}`,
    `features: ${JSON.stringify(domain.features)}`,
    ...domain.terms.map((t) => `term[${t.id}]: ${t.definition}`),
    ...domain.shared_rules.map((r) => `shared_rule[${r.id}]: ${r.statement} (source: ${r.source})`),
  ];
  const normativeSections: DocumentSectionLines[] = [
    { section: 'Domain YAML', zone: 'normative', lines: yamlLines },
  ];
  const body = rawMarkdown.slice(frontmatterMatch[0].length);
  const { contextSections } = extractContextSectionsFromBody(body, false);

  return {
    kind: 'domain',
    raw_sha256: sha256(rawMarkdown),
    normative_sha256: sha256(canonicalJson(domain)),
    context_sha256: sha256(JSON.stringify(contextSections)),
    sections: [...normativeSections, ...contextSections],
    notes_in_normative_sections: [],
  };
}

export function analyzeDocumentZonesSafe(
  kind: DocumentKind,
  rawMarkdown: string,
): { ok: true; analysis: DocumentZoneAnalysis } | { ok: false; error: string } {
  try {
    const analysis = kind === 'contract'
      ? analyzeContractDocumentZones(rawMarkdown)
      : analyzeDomainDocumentZones(rawMarkdown);
    return { ok: true, analysis };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function diffLines(beforeLines: string[], afterLines: string[]): { added: string[]; removed: string[] } {
  if (beforeLines.length === 0) return { added: [...afterLines], removed: [] };
  if (afterLines.length === 0) return { added: [], removed: [...beforeLines] };

  if (beforeLines.length * afterLines.length <= 40_000) {
    const m = beforeLines.length;
    const n = afterLines.length;
    const dp: number[][] = Array.from({ length: m + 1 }, () => Array<number>(n + 1).fill(0));
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        dp[i]![j] = beforeLines[i] === afterLines[j]
          ? dp[i + 1]![j + 1]! + 1
          : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
      }
    }
    const removed: string[] = [];
    const added: string[] = [];
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (beforeLines[i] === afterLines[j]) {
        i += 1;
        j += 1;
      } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
        removed.push(beforeLines[i]!);
        i += 1;
      } else {
        added.push(afterLines[j]!);
        j += 1;
      }
    }
    while (i < m) removed.push(beforeLines[i++]!);
    while (j < n) added.push(afterLines[j++]!);
    return { added, removed };
  }

  // Bounded multiset fallback for unexpectedly huge prose sections
  const afterCounts = new Map<string, number>();
  for (const line of afterLines) afterCounts.set(line, (afterCounts.get(line) ?? 0) + 1);
  const removed: string[] = [];
  for (const line of beforeLines) {
    const count = afterCounts.get(line) ?? 0;
    if (count > 0) afterCounts.set(line, count - 1);
    else removed.push(line);
  }
  const beforeCounts = new Map<string, number>();
  for (const line of beforeLines) beforeCounts.set(line, (beforeCounts.get(line) ?? 0) + 1);
  const added: string[] = [];
  for (const line of afterLines) {
    const count = beforeCounts.get(line) ?? 0;
    if (count > 0) beforeCounts.set(line, count - 1);
    else added.push(line);
  }
  return { added, removed };
}

export function computeDocumentDiff(
  filePath: string,
  kind: DocumentKind,
  baselineMarkdown: string,
  currentMarkdown: string,
): ContractDocumentDiff {
  const baseline = analyzeDocumentZonesSafe(kind, baselineMarkdown);
  const current = analyzeDocumentZonesSafe(kind, currentMarkdown);

  if (!baseline.ok || !current.ok) {
    return {
      file_path: filePath,
      doc_kind: kind,
      classification: 'NORMATIVE_CHANGED',
      normative_changed: true,
      context_changed: false,
      requires_reverification: true,
      changed_sections: [
        {
          section: kind === 'contract' ? 'YAML Frontmatter / Markdown' : 'Domain YAML',
          zone: 'normative',
          removed: baseline.ok ? [] : [`Parse error: ${baseline.error}`],
          added: current.ok ? [] : [`Parse error: ${current.error}`],
        },
      ],
    };
  }

  const normativeChanged = baseline.analysis.normative_sha256 !== current.analysis.normative_sha256;
  const contextChanged = baseline.analysis.context_sha256 !== current.analysis.context_sha256;
  const classification: DocumentDiffClassification = normativeChanged
    ? 'NORMATIVE_CHANGED'
    : contextChanged
      ? 'CONTEXT_PROSE_CHANGED'
      : 'FORMAT_ONLY_CHANGED';

  const sectionOrder: string[] = [];
  const baselineMap = new Map<string, DocumentSectionLines>();
  const currentMap = new Map<string, DocumentSectionLines>();

  for (const s of baseline.analysis.sections) {
    const key = `${s.zone}::${s.section}`;
    if (!baselineMap.has(key)) sectionOrder.push(key);
    baselineMap.set(key, s);
  }
  for (const s of current.analysis.sections) {
    const key = `${s.zone}::${s.section}`;
    if (!baselineMap.has(key) && !currentMap.has(key)) sectionOrder.push(key);
    currentMap.set(key, s);
  }

  const changedSections: DocumentSectionDiff[] = [];
  for (const key of sectionOrder) {
    const before = baselineMap.get(key);
    const after = currentMap.get(key);
    const beforeLines = before?.lines ?? [];
    const afterLines = after?.lines ?? [];
    const { added, removed } = diffLines(beforeLines, afterLines);
    if (added.length > 0 || removed.length > 0) {
      changedSections.push({
        section: after?.section ?? before!.section,
        zone: after?.zone ?? before!.zone,
        added,
        removed,
      });
    }
  }

  return {
    file_path: filePath,
    doc_kind: kind,
    classification,
    normative_changed: normativeChanged,
    context_changed: contextChanged,
    requires_reverification: normativeChanged,
    changed_sections: changedSections,
    ...(current.analysis.notes_in_normative_sections.length > 0
      ? { notes_in_normative_sections: current.analysis.notes_in_normative_sections }
      : {}),
  };
}
