import { relative, sep } from 'node:path';
import type { ContractCatalog } from '../contracts/catalog';
import type { FeatureContract } from '../contracts/types';

/** Domain documents are verification inputs even when they are not implementation files. */
export function domainInputPaths(contract: FeatureContract, catalog: ContractCatalog): string[] {
  const domainIds = new Set([
    contract.domain,
    ...contract.integrations.shared_rules.map((reference) => reference.split('#')[0]!),
  ]);
  return [...new Set(catalog.domains
    .filter((domain) => domain.active && domainIds.has(domain.domain_id))
    .map((domain) => relative(catalog.root_dir, domain.file_path).split(sep).join('/')))].sort();
}
