export interface ScaffoldContractOptions {
  featureId: string;
  domain: string;
  owner?: string;
  title?: string;
  keyFiles?: string[];
  testFiles?: string[];
}

export function scaffoldFeatureContract(options: ScaffoldContractOptions): string {
  const { featureId, domain, owner = 'team', title = featureId, keyFiles = [], testFiles = [] } = options;
  const shortPrefix = featureId.split('.').at(-1)?.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4) || 'FEAT';

  const keyFilesYaml = keyFiles.length > 0 ? keyFiles.map((f) => `    - ${f}`).join('\n') : '    # - src/path/to/source.ts';
  const testFilesYaml = testFiles.length > 0 ? testFiles.map((f) => `    - ${f}`).join('\n') : '    # - tests/path/to/test.test.ts';

  return `---
contract_schema: verity.feature.v2
feature_id: ${featureId}
domain: ${domain}
owner: ${owner}
status: draft
revision: 1
purpose: Describe the intended business outcome for ${title}.
implementation:
  key_files:
${keyFilesYaml}
  test_files:
${testFilesYaml}
verifications:
  - id: VER-${shortPrefix}-01
    covers_scenarios:
      - SCN-01
      - SCN-02
      - SCN-03
    kind: junit
    test_case_ids: []
    required: true
---

# ${title}

Feature ID: \`${featureId}\`  
Domain: \`${domain}\`  
Status: draft  
Owner: ${owner}

## Tujuan dan kebutuhan bisnis

Describe why this feature exists, who the actors are, and the business problem it solves.

## Kebutuhan dan perilaku yang diharapkan

| ID | Kebutuhan | Sumber |
| --- | --- | --- |
| ${shortPrefix}-01 | Describe the core business behavior and expected outcome. | business requirements |

## Invariant yang diketahui

| ID | Kebutuhan Terkait | Invariant & Kondisi Berlaku |
| --- | --- | --- |
| ${shortPrefix}-INV-01 | ${shortPrefix}-01 | State a condition that must strictly hold true across happy, unhappy, and edge cases. |

## Skenario penerimaan

| ID | Invariant | Tipe | Kondisi | Hasil yang diharapkan |
| --- | --- | --- | --- | --- |
| SCN-01 | ${shortPrefix}-INV-01 | happy | Valid input within normal operating boundaries | Expected business outcome occurs. |
| SCN-02 | ${shortPrefix}-INV-01 | unhappy | Invalid, unauthorized, or malformed input | Actionable rejection occurs without state corruption. |
| SCN-03 | ${shortPrefix}-INV-01 | edge | Boundary limit, empty state, or concurrent mutation | System preserves invariant and reports explicit bounds. |

## Kondisi implementasi dan pekerjaan berikutnya

Describe current technical status, entry points, and verification notes.
`;
}

