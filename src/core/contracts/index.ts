import { inspectContractCompleteness } from './completeness';
import { readFeatureContract } from './reader';
import type { FeatureContractCheck } from './types';

export * from './types';
export { readContractCatalog } from './catalog';
export type { ContractCatalog, ContractCatalogDiagnostic, ContractCatalogEntry, DomainCatalogEntry } from './catalog';
export { parseDomainRecord } from './domain';
export { assessObligations, inspectContractCompleteness } from './completeness';
export { ContractReadError, parseFeatureContract, readFeatureContract } from './reader';
export { scaffoldFeatureContract, type ScaffoldContractOptions } from './scaffold';

export function checkFeatureContractFile(
  filePath: string,
  rootDir: string = process.cwd()
): FeatureContractCheck {
  const { filePath: resolvedPath, contract } = readFeatureContract(filePath, rootDir);
  return {
    file_path: resolvedPath,
    contract,
    completeness: inspectContractCompleteness(contract),
    verification_status: 'NOT_RUN',
  };
}
