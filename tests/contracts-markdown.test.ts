import { afterEach, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  analyzeContractDocumentZones,
  analyzeDomainDocumentZones,
  checkFeatureContractWithAudit,
  computeDocumentDiff,
  inspectContractCompleteness,
  parseFeatureContract,
  scaffoldFeatureContract,
} from '../src/core/contracts';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function document() {
  return readFileSync(new URL('./fixtures/contracts/explicit-markdown.md', import.meta.url), 'utf8');
}
describe('explicit Markdown contract compiler', () => {
  it('compiles a hand-authored fixture to the explicit accepted rule and scenario identity', () => {
    const contract = parseFeatureContract(document());
    expect(contract.requirements).toEqual([{ id: 'SAMP-01', statement: 'Accepted samples preserve input identity.', source: 'sample-decision.md' }]);
    expect(contract.invariants[0]).toEqual({ id: 'SAMP-INV-01', statement: 'The accepted identity is unchanged.', applies_when: 'A sample is accepted.', requirement_ids: ['SAMP-01'], scope_cases: [{ id: 'CASE-SAMPLE', description: 'A sample contains an identity.' }] });
    expect(contract.scenarios[0]).toEqual({ id: 'SCN-01', kind: 'happy', given: 'Accept sample A.', when: 'Accept sample A.', then: 'Identity remains A.', coverage: [{ invariant_id: 'SAMP-INV-01', scope_case_ids: ['CASE-SAMPLE'] }], oracle: { reference: 'sample-decision.md', expected_result_source: 'Accepted sample examples.' } });
  });
  it('does not fabricate expected outcomes, oracle provenance or applicability when columns disappear', () => {
    const original = document();
    expect(inspectContractCompleteness(parseFeatureContract(original)).status).toBe('COMPLETE');
    for (const header of ['Hasil yang diharapkan', 'Referensi Oracle', 'Sumber Expected Result', 'Kondisi Berlaku', 'Kasus Lingkup', 'Deskripsi Kasus', 'Sumber']) {
      const contract = parseFeatureContract(original.replaceAll(`| ${header} |`, '| Missing column |'));
      expect(inspectContractCompleteness(contract).status).toBe('INCOMPLETE');
    }
    const contract = parseFeatureContract(original.replace('| Hasil yang diharapkan |', '| Unsupported header |'));
    expect(contract.scenarios[0]!.then).toBe('');
  });
  it('rejects two owners even when YAML and Markdown reuse the same requirement ID', () => {
    const conflicting = document().replace('revision: 1', 'revision: 1\nrequirements:\n  - id: SAMP-01\n    statement: Different behavior\n    source: other-decision');
    expect(() => parseFeatureContract(conflicting)).toThrow(/requirements.*YAML and Markdown at line/);
  });
  it('parses escaped pipes, inline code and emphasis without shifting decision sources', () => {
    const source = document().replace('Accepted samples preserve input identity.', 'Accept **either** `a\\|b` value.');
    expect(parseFeatureContract(source).requirements[0]).toEqual({ id: 'SAMP-01', statement: 'Accept either a|b value.', source: 'sample-decision.md' });
  });
  it('ignores fenced examples and rejects duplicate sections and malformed table rows with locations', () => {
    const source = document();
    expect(parseFeatureContract(source + '\n```md\n## Requirements\n| ID | Statement |\n| -- | -- |\n| fake | fake |\n```').requirements).toHaveLength(1);
    expect(() => parseFeatureContract(source + '\n## Requirements\n')).toThrow(/duplicate Markdown sections at lines/);
    expect(() => parseFeatureContract(source.replace('| sample-decision.md |', '| sample-decision.md | extra |'))).toThrow(/table row at line/);
  });
  it('keeps explicit links only and detects missing IDs and invalid scenario types', () => {
    const source = document();
    expect(inspectContractCompleteness(parseFeatureContract(source.replace('| SAMP-INV-01 | SAMP-01 |', '| SAMP-INV-01 | |'))).issues.map((issue) => issue.code)).toContain('INVARIANT_WITHOUT_REQUIREMENT');
    expect(inspectContractCompleteness(parseFeatureContract(source.replace('| SCN-01 |', '| |'))).issues.map((issue) => issue.code)).toContain('DECLARATION_MISSING');
    expect(() => parseFeatureContract(source.replace('| happy |', '| guessed |'))).toThrow('must be happy, unhappy, or edge');
  });
  it('scaffolds empty file lists as arrays and safely serializes YAML identity values', () => {
    const source = scaffoldFeatureContract({ featureId: 'audit: value', domain: 'audit', owner: 'team\nstatus: approved' });
    const contract = parseFeatureContract(source);
    expect(contract.implementation).toEqual({ key_files: [], test_files: [] });
    expect(contract.status).toBe('draft');
    expect(contract.owner).toBe('team\nstatus: approved');
  });
  it('parses streamlined 4-column invariant and 5-column scenario tables with synthesized scope cases and derived oracles', () => {
    const modernMarkdown = `---
contract_schema: verity.feature.v2
feature_id: modern.feature
domain: modern
owner: modern-team
status: draft
revision: 1
purpose: Modern 4-column and 5-column hybrid test.
implementation:
  key_files: []
  test_files: []
verifications:
  - id: VER-MOD-01
    covers_scenarios: [SCN-01, SCN-02]
    kind: junit
    test_case_ids: ["Suite::case"]
    required: true
---

# Modern Feature

## Kebutuhan dan perilaku yang diharapkan

| ID | Kebutuhan | Sumber |
| --- | --- | --- |
| MOD-01 | Preserves input data integrity. | decision-spec.md |

## Invariant yang diketahui

| ID | Kebutuhan Terkait | Invariant | Kondisi Berlaku |
| --- | --- | --- | --- |
| MOD-INV-01 | MOD-01 | Data cannot be corrupted. | On mutation |

## Skenario penerimaan

| ID | Invariant | Tipe | Kondisi & Aksi | Hasil yang diharapkan |
| --- | --- | --- | --- | --- |
| SCN-01 | MOD-INV-01 | happy | Valid mutation payload | Data successfully saved. |
| SCN-02 | MOD-INV-01 | unhappy | Malformed payload | Mutation rejected cleanly. |
`;
    const contract = parseFeatureContract(modernMarkdown);
    expect(contract.invariants[0].scope_cases).toEqual([
      { id: 'CASE-MOD-INV-01', description: 'Data cannot be corrupted.' },
    ]);
    expect(contract.scenarios[0].coverage).toEqual([
      { invariant_id: 'MOD-INV-01', scope_case_ids: ['CASE-MOD-INV-01'] },
    ]);
    expect(contract.scenarios[0].oracle).toEqual({
      reference: 'decision-spec.md',
      expected_result_source: 'Requirement MOD-01: Preserves input data integrity.',
    });
    const completeness = inspectContractCompleteness(contract);
    expect(completeness.status).toBe('COMPLETE');
  });

  it('does not fabricate oracle provenance for 5-column scenarios when linked requirement is missing', () => {
    const dangling = `---
contract_schema: verity.feature.v2
feature_id: dangling.feature
domain: modern
owner: team
status: draft
revision: 1
verifications:
  - id: VER-01
    covers_scenarios: [SCN-01]
    kind: junit
    test_case_ids: ["Suite::case"]
    required: true
---

# Dangling Feature

## Kebutuhan dan perilaku yang diharapkan

| ID | Kebutuhan | Sumber |
| --- | --- | --- |
| REQ-01 | Real requirement. | decision.md |

## Invariant yang diketahui

| ID | Kebutuhan Terkait | Invariant | Kondisi Berlaku |
| --- | --- | --- | --- |
| INV-01 | REQ-MISSING | Invariant without valid requirement. | Always |

## Skenario penerimaan

| ID | Invariant | Tipe | Kondisi & Aksi | Hasil yang diharapkan |
| --- | --- | --- | --- | --- |
| SCN-01 | INV-01 | happy | Action occurs | Expected outcome |
`;
    const parsed = parseFeatureContract(dangling);
    expect(parsed.scenarios[0].oracle).toBeUndefined();
    const completeness = inspectContractCompleteness(parsed);
    expect(completeness.status).toBe('INCOMPLETE');
    expect(completeness.issues.map((i) => i.code)).toContain('SCENARIO_ORACLE_MISSING');
  });

  it('scaffoldFeatureContract stores purpose in Markdown section without frontmatter duplication', () => {
    const raw = scaffoldFeatureContract({ featureId: 'scaffold.check', domain: 'modern', title: 'Scaffold Check' });
    expect(raw).not.toMatch(/^purpose:/m);
    const parsed = parseFeatureContract(raw.replace('Describe why this feature exists, who the actors are, and the business problem it solves.', 'Owned markdown purpose.'));
    expect(parsed.purpose).toBe('Owned markdown purpose.');
  });
  it('requires explicit machine identity and rejects competing semantic column aliases', () => {
    const source = document();
    expect(() => parseFeatureContract('Feature ID: audit.sample')).toThrow('must start with a YAML frontmatter');
    for (const field of ['contract_schema', 'feature_id', 'domain', 'owner', 'status', 'revision']) {
      expect(() => parseFeatureContract(source.replace(new RegExp(`^${field}:.*\\n`, 'm'), ''))).toThrow();
    }
    const ambiguous = source.replace('| Sumber |', '| Sumber | Source |').replace('| --- | --- | --- |\n| SAMP-01', '| --- | --- | --- | --- |\n| SAMP-01').replace('| sample-decision.md |', '| sample-decision.md | conflicting-source |');
    expect(() => parseFeatureContract(ambiguous)).toThrow(/competing columns at line/);
  });

  it('rejects bullet-only lists with no table in Requirements, while permitting clarifying notes alongside an explicit table', async () => {
    const bulletOnly = document().replace(
      '| ID | Kebutuhan | Sumber |\n| --- | --- | --- |\n| SAMP-01 | Accepted samples preserve input identity. | sample-decision.md |',
      '- SAMP-01: Bullet without table should be rejected.',
    );
    expect(() => parseFeatureContract(bulletOnly)).toThrow(/requires an explicit table; bullet inference is not supported/);

    const withClarifyingBullet = document().replace(
      '## Invariants',
      '- Clarifying note after requirements table.\n\n## Invariants',
    );
    expect(withClarifyingBullet).not.toBe(document());
    const parsed = parseFeatureContract(withClarifyingBullet);
    expect(parsed.requirements).toHaveLength(1);
    expect(inspectContractCompleteness(parsed).status).toBe('COMPLETE');

    const zones = analyzeContractDocumentZones(withClarifyingBullet);
    expect(zones.notes_in_normative_sections).toEqual([
      {
        section: 'Requirements',
        lines: ['- Clarifying note after requirements table.'],
      },
    ]);

    const root = await mkdtemp(join(tmpdir(), 'verity-md-notes-'));
    roots.push(root);
    await mkdir(join(root, '.verity/contracts'), { recursive: true });
    const contractFile = join(root, '.verity/contracts/notes.md');
    await writeFile(contractFile, withClarifyingBullet);
    const audit = await checkFeatureContractWithAudit(contractFile, root);
    expect(audit.completeness.status).toBe('COMPLETE');
    expect(audit.warnings).toContainEqual(
      expect.objectContaining({
        code: 'SECTION_NOTES_OUTSIDE_TABLE',
        entity_id: parsed.feature_id,
      }),
    );
  });

  it('separates normative_sha256 from context_sha256 and classifies FORMAT_ONLY_CHANGED, CONTEXT_PROSE_CHANGED, and NORMATIVE_CHANGED', () => {
    const base = document();
    const reformatted = base
      .replace('| ID | Kebutuhan | Sumber |', '|  ID   |   Kebutuhan   |  Sumber   |')
      .replace('| --- | --- | --- |', '| ----- | ------------- | --------- |')
      + '\n\n   \n';
    const formatDiff = computeDocumentDiff('contract.md', 'contract', base, reformatted);
    expect(formatDiff.classification).toBe('FORMAT_ONLY_CHANGED');
    expect(formatDiff.normative_changed).toBe(false);
    expect(formatDiff.context_changed).toBe(false);
    expect(formatDiff.requires_reverification).toBe(false);

    const proseEdited = base + '\n## Catatan Tambahan\n\nNarrative context added by human reviewer.\n';
    const proseDiff = computeDocumentDiff('contract.md', 'contract', base, proseEdited);
    expect(proseDiff.classification).toBe('CONTEXT_PROSE_CHANGED');
    expect(proseDiff.normative_changed).toBe(false);
    expect(proseDiff.context_changed).toBe(true);
    expect(proseDiff.requires_reverification).toBe(false);
    expect(proseDiff.changed_sections).toEqual([
      {
        section: 'Catatan Tambahan',
        zone: 'context',
        added: ['Narrative context added by human reviewer.'],
        removed: [],
      },
    ]);

    const normativeEdited = base.replace(
      'Accepted samples preserve input identity.',
      'Accepted samples preserve input identity and normalize whitespace.',
    );
    const normDiff = computeDocumentDiff('contract.md', 'contract', base, normativeEdited);
    expect(normDiff.classification).toBe('NORMATIVE_CHANGED');
    expect(normDiff.normative_changed).toBe(true);
    expect(normDiff.context_changed).toBe(false);
    expect(normDiff.requires_reverification).toBe(true);
    expect(normDiff.changed_sections.some((s) => s.section === 'Table: Requirements' && s.zone === 'normative')).toBe(true);

    const domainBase = `---\ndomain_schema: verity.domain.v1\ndomain_id: sample\nowner: team\nterms: []\nfeatures: [audit.sample]\nshared_rules: []\n---\n\n# Domain Sample\n`;
    const domainProse = domainBase + '\nHuman context under domain heading.\n';
    const domZoneBase = analyzeDomainDocumentZones(domainBase);
    const domZoneProse = analyzeDomainDocumentZones(domainProse);
    expect(domZoneProse.normative_sha256).toBe(domZoneBase.normative_sha256);
    expect(domZoneProse.context_sha256).not.toBe(domZoneBase.context_sha256);
    expect(computeDocumentDiff('domain.md', 'domain', domainBase, domainProse).classification).toBe('CONTEXT_PROSE_CHANGED');
  });
});
