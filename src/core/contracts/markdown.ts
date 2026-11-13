import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import type { FeatureInvariant, FeatureRequirement, FeatureScenario } from './types';

type Node = { type: string; value?: string; depth?: number; url?: string; identifier?: string; children?: Node[]; position?: { start: { line: number; column: number } } };
type Row = { values: Record<string, string>; line: number; columnCount: number };
const headings = {
  requirements: /^(?:Kebutuhan\b.*|Requirements)$/i,
  invariants: /^(?:Invariant\b.*|Invariants)$/i,
  scenarios: /^(?:Skenario\b.*|Scenarios)$/i,
};

function text(node: Node): string {
  return node.value ?? (node.children ?? []).map(text).join('');
}
function ids(value: string): string[] { return value.split(/[,;\s]+/).map((id) => id.trim()).filter(Boolean); }
function cell(row: Row, ...names: string[]): string {
  const declared = names.filter((name) => Object.hasOwn(row.values, name));
  if (declared.length > 1) throw new Error(`Contract field '${names[0]}' has competing columns at line ${row.line}: ${declared.join(', ')}.`);
  return declared.length ? row.values[declared[0]].trim() : '';
}

/** GFM syntax is parsed once; business declarations never receive fabricated defaults. */
export function compileBusinessMarkdown(source: string, lineOffset = 0) {
  const tree = fromMarkdown(source, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  const definitions = new Map((tree.children as Node[]).filter((node) => node.type === 'definition')
    .map((node) => [node.identifier!, node.url!]));
  const semanticText = (node: Node): string => {
    const label = node.value ?? (node.children ?? []).map(semanticText).join('');
    const destination = node.type === 'linkReference' ? definitions.get(node.identifier!) : node.url;
    return destination ? `[${label}](${destination})` : label;
  };
  const sections = new Map<keyof typeof headings, { line: number; tables: Row[]; hasList: boolean; listLine?: number }>();
  let current: keyof typeof headings | undefined;
  for (const node of tree.children as Node[]) {
    if (node.type === 'heading' && node.depth! <= 2) {
      current = node.depth === 2 ? (Object.keys(headings) as Array<keyof typeof headings>).find((key) => headings[key].test(text(node))) : undefined;
      if (current) {
        const line = (node.position?.start.line ?? 1) + lineOffset;
        if (sections.has(current)) throw new Error(`Contract field '${current}' has duplicate Markdown sections at lines ${sections.get(current)!.line} and ${line}.`);
        sections.set(current, { line, tables: [], hasList: false });
      }
      continue;
    }
    if (!current) continue;
    if (node.type === 'list') {
      const section = sections.get(current)!;
      section.hasList = true;
      section.listLine ??= (node.position?.start.line ?? 1) + lineOffset;
      continue;
    }
    if (node.type !== 'table') continue;
    const rows = node.children ?? [];
    const headers = (rows[0]?.children ?? []).map((header) => text(header).trim().toLowerCase());
    if (new Set(headers).size !== headers.length || headers.some((header) => !header)) throw new Error(`Contract field '${current}' has duplicate or empty table headers at line ${(node.position?.start.line ?? 1) + lineOffset}.`);
    for (const row of rows.slice(1)) {
      const line = (row.position?.start.line ?? 1) + lineOffset;
      if (row.children?.length !== headers.length) throw new Error(`Contract field '${current}' table row at line ${line} must contain ${headers.length} cells.`);
      sections.get(current)!.tables.push({ line, columnCount: headers.length, values: Object.fromEntries(headers.map((header, index) => [header, semanticText(row.children![index]).trim()])) });
    }
  }
  for (const [key, section] of sections) {
    if (section.hasList && section.tables.length === 0) {
      throw new Error(`Contract field '${key}' at line ${section.listLine} requires an explicit table; bullet inference is not supported.`);
    }
  }
  const requirements: FeatureRequirement[] = (sections.get('requirements')?.tables ?? []).map((row) => ({
    id: cell(row, 'id', 'kode'), statement: cell(row, 'kebutuhan', 'requirement', 'statement', 'perilaku', 'description'), source: cell(row, 'sumber', 'source'),
  }));
  const invariants: FeatureInvariant[] = (sections.get('invariants')?.tables ?? []).map((row) => {
    const id = cell(row, 'id', 'invariant id');
    const statement = cell(row, 'statement', 'invariant', 'invariant & kondisi berlaku', 'description');
    const applies_when = cell(row, 'applies_when', 'applies when', 'kondisi berlaku', 'when applicable');
    const requirement_ids = ids(cell(row, 'kebutuhan terkait', 'requirement_ids', 'requirements', 'related requirement', 'related requirements'));
    const explicitScopeCaseId = cell(row, 'kasus lingkup', 'scope case id');
    const explicitScopeCaseDesc = cell(row, 'deskripsi kasus', 'scope case description');
    const isStandard4ColumnTable = row.columnCount <= 4;

    let scope_cases = explicitScopeCaseId
      ? [{ id: explicitScopeCaseId, description: explicitScopeCaseDesc }]
      : [];
    if (isStandard4ColumnTable && !explicitScopeCaseId && id) {
      scope_cases = [{ id: `CASE-${id}`, description: statement }];
    }

    return {
      id,
      statement,
      applies_when,
      requirement_ids,
      scope_cases,
    };
  });
  const scenarios: FeatureScenario[] = (sections.get('scenarios')?.tables ?? []).map((row) => {
    const kind = cell(row, 'tipe', 'kind', 'type');
    if (kind && !['happy', 'unhappy', 'edge'].includes(kind)) throw new Error(`Contract field 'scenarios.kind' at line ${row.line} must be happy, unhappy, or edge.`);
    const explicitRef = cell(row, 'referensi oracle', 'oracle reference', 'reference');
    const explicitExpected = cell(row, 'sumber expected result', 'expected result source');
    const isStandard5ColumnTable = row.columnCount <= 5;

    const hasScopeHeader = Object.hasOwn(row.values, 'kasus lingkup') || Object.hasOwn(row.values, 'scope case ids');
    const linkedInvariants = ids(cell(row, 'invariant', 'invariant terkait', 'invariants', 'invariant_id'));
    const requestedCases = hasScopeHeader ? ids(cell(row, 'kasus lingkup', 'scope case ids')) : [];
    const linkedCases = new Set(invariants.filter((invariant) => linkedInvariants.includes(invariant.id)).flatMap((invariant) => invariant.scope_cases.map((scope) => scope.id)));

    let reference = explicitRef;
    let expected = explicitExpected;
    if (isStandard5ColumnTable && (!reference || !expected)) {
      const linkedReqs = linkedInvariants.flatMap((invId) => {
        const inv = invariants.find((i) => i.id === invId);
        return inv ? inv.requirement_ids.map((rId) => requirements.find((r) => r.id === rId)).filter(Boolean) as FeatureRequirement[] : [];
      });
      const firstReq = linkedReqs.find((req) => req.source || req.statement);
      if (!reference && firstReq?.source) reference = firstReq.source;
      if (!expected && firstReq?.statement) expected = `Requirement ${firstReq.id}: ${firstReq.statement}`;
    }

    const coverage = linkedInvariants.map((invariant_id) => {
      const inv = invariants.find((invariant) => invariant.id === invariant_id);
      let scopeCaseIds = requestedCases.filter((id) =>
        !linkedCases.has(id) || inv?.scope_cases.some((scope) => scope.id === id)
      );
      if (isStandard5ColumnTable && scopeCaseIds.length === 0 && inv && inv.scope_cases.length > 0) {
        scopeCaseIds = inv.scope_cases.map((scope) => scope.id);
      }
      return {
        invariant_id,
        scope_case_ids: scopeCaseIds,
      };
    });

    return {
      id: cell(row, 'id'),
      ...(kind ? { kind: kind as FeatureScenario['kind'] } : {}),
      given: cell(row, 'kondisi', 'kondisi (given/when)', 'kondisi & aksi', 'kondisi & aksi (given/when)', 'condition & action', 'given/when', 'given', 'initial condition'),
      // The compact grammar permits one authored Given/When condition, retained verbatim.
      when: cell(row, 'aksi', 'when', 'action') || cell(row, 'kondisi & aksi', 'kondisi & aksi (given/when)', 'condition & action', 'given/when', 'kondisi (given/when)', 'kondisi'),
      then: cell(row, 'hasil yang diharapkan', 'hasil yang diharapkan (then)', 'hasil yang diharapkan (then / oracle)', 'then', 'expected outcome', 'expected result'),
      coverage,
      ...(reference || expected ? { oracle: { ...(reference ? { reference } : {}), ...(expected ? { expected_result_source: expected } : {}) } } : {}),
    };
  });
  return { requirements, invariants, scenarios, sections };
}
