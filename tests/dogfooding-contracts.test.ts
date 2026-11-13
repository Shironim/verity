import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createDogfoodingWorkspace, internalFeatureFiles, plannedFeatureFiles } from './dogfooding-workspace';
import { checkFeatureContractFile, parseFeatureContract, readContractCatalog, readFeatureContract, scaffoldFeatureContract } from '../src/core/contracts';

describe('Verity internal feature contracts (dogfooding)', () => {
  const featureFiles = internalFeatureFiles;
  const allDocs = [...internalFeatureFiles, ...plannedFeatureFiles];
  const hasFeatureDocs = allDocs.every((f) => existsSync(f));
  let root: string;
  beforeAll(async () => { if (hasFeatureDocs) root = await createDogfoodingWorkspace(); });
  afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

  it.if(hasFeatureDocs)('parses all internal feature markdown specifications directly into feature contracts', () => {
    for (const filePath of allDocs) {
      const { contract } = readFeatureContract(filePath);
      expect(contract.contract_schema).toBe('verity.feature.v2');
      expect(contract.feature_id).toBeDefined();
      expect(contract.domain).toBeDefined();
      expect(contract.requirements.length).toBeGreaterThan(0);
      expect(contract.invariants.length).toBeGreaterThan(0);
      expect(contract.scenarios.length).toBeGreaterThan(0);
      expect(contract.implementation.key_files.length).toBeGreaterThan(0);
      if (featureFiles.includes(filePath)) {
        expect(contract.implementation.test_files.length).toBeGreaterThan(0);
      }
      expect(contract.scenarios.some((s) => s.kind === 'happy')).toBe(true);
      expect(contract.scenarios.some((s) => s.kind === 'unhappy')).toBe(true);
      expect(contract.scenarios.some((s) => s.kind === 'edge')).toBe(true);
      expect(contract.purpose).toBeDefined();
    }
  });

  it.if(hasFeatureDocs)('discovers all contracts in catalog under docs/feature roots', async () => {
    const catalog = await readContractCatalog(root);
    expect(catalog.contracts).toHaveLength(allDocs.length);
    expect(catalog.contracts.every((c) => c.active)).toBe(true);
    expect(catalog.diagnostics).toEqual([]);
  });

  it('scaffolds a valid parseable skeleton via scaffoldFeatureContract with happy and unhappy defaults', () => {
    const skeleton = scaffoldFeatureContract({
      featureId: 'sample.test-feature',
      domain: 'sample',
      owner: 'team-verity',
      title: 'Sample Test Feature',
      keyFiles: ['src/core/sample.ts'],
      testFiles: ['tests/sample.test.ts'],
    });

    const contract = parseFeatureContract(skeleton);
    expect(contract.feature_id).toBe('sample.test-feature');
    expect(contract.domain).toBe('sample');
    expect(contract.implementation.key_files).toEqual(['src/core/sample.ts']);
    expect(contract.implementation.test_files).toEqual(['tests/sample.test.ts']);
    expect(contract.verifications).toHaveLength(1);
    expect(contract.requirements).toHaveLength(1);
    expect(contract.invariants).toHaveLength(1);
    expect(contract.scenarios).toHaveLength(2);
    expect(contract.scenarios.map((s) => s.kind)).toEqual(['happy', 'unhappy']);
  });

  it('detects missing invariant and missing scenario relations without silent modulo auto-linking', () => {
    const incompleteMarkdown = `---
contract_schema: verity.feature.v2
feature_id: sample.incomplete
domain: sample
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

# Sample Incomplete

## Kebutuhan dan perilaku yang diharapkan
| ID | Kebutuhan | Sumber |
| --- | --- | --- |
| REQ-01 | First requirement | spec |
| REQ-02 | Orphan requirement without invariant | spec |

## Invariant yang diketahui
| ID | Kebutuhan Terkait | Invariant | Kondisi Berlaku | Kasus Lingkup | Deskripsi Kasus |
| --- | --- | --- | --- | --- | --- |
| INV-01 | REQ-01 | First invariant | For this feature | CASE-01 | First case |
| INV-02 | REQ-01 | Second invariant without scenario | For this feature | CASE-02 | Unrepresented case |

## Skenario penerimaan
| ID | Invariant | Tipe | Kondisi | Hasil yang diharapkan | Kasus Lingkup |
| --- | --- | --- | --- | --- | --- |
| SCN-01 | INV-01 | happy | Valid input | Passes | CASE-01 |
`;
    const contract = parseFeatureContract(incompleteMarkdown);
    const { inspectContractCompleteness } = require('../src/core/contracts');
    const completeness = inspectContractCompleteness(contract);
    expect(completeness.status).toBe('INCOMPLETE');
    const codes = completeness.issues.map((i: { code: string }) => i.code);
    expect(codes).toContain('REQUIREMENT_WITHOUT_INVARIANT');
    expect(codes).toContain('SCENARIO_MISSING');
  });

  it.if(hasFeatureDocs)('completes contract check on all implemented feature files and keeps planned drafts blocked by open questions', () => {
    for (const filePath of featureFiles) {
      const check = checkFeatureContractFile(filePath);
      expect(check.file_path).toContain(filePath);
      expect(check.contract.feature_id).toBeDefined();
      expect(check.completeness.status).toBe('COMPLETE');
      expect(check.completeness.issues).toEqual([]);
    }
    for (const filePath of plannedFeatureFiles) {
      const check = checkFeatureContractFile(filePath);
      expect(check.completeness.status).toBe('INCOMPLETE');
    }
  });

  it.if(hasFeatureDocs)('provides scenario_summary with happy, unhappy, and edge counts in review_context during workspace discovery', async () => {
    const { discoverWorkspaceTests } = await import('../src/core/discovery');
    const report = await discoverWorkspaceTests(root);
    expect(report.review_context.features).toHaveLength(allDocs.length);
    for (const feature of report.review_context.features) {
      expect(feature.scenario_summary).toBeDefined();
      expect(feature.scenario_summary!.happy).toBeGreaterThan(0);
      expect(feature.scenario_summary!.unhappy).toBeGreaterThan(0);
      expect(feature.scenario_summary!.edge).toBeGreaterThan(0);
      expect(feature.scenario_summary!.missing_happy).toBe(false);
      expect(feature.scenario_summary!.missing_unhappy).toBe(false);
      expect(feature.scenario_summary!.missing_edge).toBe(false);
      if (feature.business_context.feature_id !== 'workspace.lifecycle-hooks') {
        expect(feature.test_candidates.length).toBeGreaterThan(0);
      }
    }
  });
});
