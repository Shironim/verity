import { stringify } from 'yaml';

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

  const frontmatter = stringify({
    contract_schema: 'verity.feature.v2',
    feature_id: featureId,
    domain,
    owner,
    status: 'draft',
    revision: 1,
    implementation: { key_files: keyFiles, test_files: testFiles },
    verifications: [{ id: `VER-${shortPrefix}-01`, covers_scenarios: ['SCN-01', 'SCN-02'], kind: 'junit', test_case_ids: [], required: true }],
  });
  return `---
${frontmatter}---

# ${title}

Feature ID: \`${featureId}\`  
Domain: \`${domain}\`  
Status: draft  
Owner: ${owner}

## Tujuan dan kebutuhan bisnis

Describe why this feature exists, who the actors are, and the business problem it solves.

## Ruang lingkup dan batasan

Describe scope boundaries, cross-domain dependencies, and explicit non-goals.

## Kebutuhan dan perilaku yang diharapkan

| ID | Kebutuhan | Sumber |
| --- | --- | --- |
| ${shortPrefix}-01 | Describe the core business behavior and expected outcome. | business requirements |

## Invariant yang diketahui

| ID | Kebutuhan Terkait | Invariant | Kondisi Berlaku |
| --- | --- | --- | --- |
| ${shortPrefix}-INV-01 | ${shortPrefix}-01 | State a condition that must strictly hold true. | State when the invariant applies. |

## Skenario penerimaan

| ID | Invariant | Tipe | Kondisi & Aksi | Hasil yang diharapkan |
| --- | --- | --- | --- | --- |
| SCN-01 | ${shortPrefix}-INV-01 | happy | Valid input within normal operating boundaries | Expected business outcome occurs. |
| SCN-02 | ${shortPrefix}-INV-01 | unhappy | Invalid, unauthorized, or malformed input | Actionable rejection occurs without state corruption. |

## Pertanyaan terbuka dan catatan implementasi

Describe current technical status, entry points, and verification notes.
`;
}

