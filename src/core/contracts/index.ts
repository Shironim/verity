export * from './types';
export { readContractCatalog } from './catalog';
export type { ContractCatalog, ContractCatalogDiagnostic, ContractCatalogEntry, DomainCatalogEntry } from './catalog';
export { parseDomainRecord } from './domain';
export { assessObligations, inspectContractCompleteness } from './completeness';
export {
  analyzeContractDocumentZones,
  analyzeDomainDocumentZones,
  analyzeDocumentZonesSafe,
  computeDocumentDiff,
  type AdvisorySignal,
  type ContractDocumentDiff,
  type DocumentDiffClassification,
  type DocumentKind,
  type DocumentSectionDiff,
  type DocumentSectionLines,
  type DocumentZoneAnalysis,
} from './diff';
export { ContractReadError, parseFeatureContract, readFeatureContract } from './reader';
export { scaffoldFeatureContract, type ScaffoldContractOptions } from './scaffold';

export { checkFeatureContractFile, checkFeatureContractWithAudit } from './check';
