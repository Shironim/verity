import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { inspectContractCompleteness } from './completeness';
import { parseDomainRecord } from './domain';
import { parseFeatureContract } from './reader';
import type { AssessmentReasonCode } from '../results';
import type { ContractCompleteness, DomainRecord, FeatureContract } from './types';

export interface ContractCatalogEntry {
  file_path: string;
  contract: FeatureContract;
  completeness: ContractCompleteness;
  active: boolean;
}

export interface DomainCatalogEntry extends DomainRecord {
  file_path: string;
  active: boolean;
}

export interface ContractCatalogDiagnostic {
  code: AssessmentReasonCode;
  message: string;
  file_path?: string;
  entity_id?: string;
}

export interface ContractCatalog {
  root_dir: string;
  roots: string[];
  domains: DomainCatalogEntry[];
  domain_roots: string[];
  contracts: ContractCatalogEntry[];
  diagnostics: ContractCatalogDiagnostic[];
}

const TEMPLATE_BASENAMES = new Set(['feature-template.md', 'domain-template.md', 'readme.md', 'index.md']);
const PROJECT_CONFIG_PATH = '.verity/config.json';
const DEFAULT_CONTRACT_ROOTS = ['.verity/contracts'];
const DEFAULT_DOMAIN_ROOTS = ['.verity/domains'];

function isWithin(parent: string, candidate: string): boolean {
  const pathFromParent = relative(parent, candidate);
  return pathFromParent === '' || (pathFromParent !== '..' && !pathFromParent.startsWith(`..${sep}`) && !isAbsolute(pathFromParent));
}

function isTemplatePath(filePath: string): boolean {
  const normalized = filePath.split(sep);
  return TEMPLATE_BASENAMES.has((normalized.at(-1) ?? '').toLowerCase()) ||
    normalized.some((part) => ['examples', 'templates'].includes(part.toLowerCase()));
}

async function markdownFiles(directory: string, root: string, diagnostics: ContractCatalogDiagnostic[]): Promise<string[]> {
  const entries = (await readdir(directory, { withFileTypes: true })).sort((left, right) => left.name.localeCompare(right.name));
  const files: string[] = [];
  for (const entry of entries) {
    const filePath = resolve(directory, entry.name);
    if (entry.isSymbolicLink()) {
      diagnostics.push({ code: 'SYMLINK_EXCLUDED', file_path: filePath, message: 'Symbolic links are excluded from active contract discovery.' });
      continue;
    }
    if (entry.isDirectory()) {
      files.push(...await markdownFiles(filePath, root, diagnostics));
      continue;
    }
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
    if (isTemplatePath(relative(root, filePath))) continue;
    files.push(filePath);
  }
  return files;
}

async function configuredRoots(
  rootDir: string,
  groupName: 'contracts' | 'domains',
  defaultRoots: string[],
  requireRoots: boolean,
): Promise<{ roots: string[]; diagnostics: ContractCatalogDiagnostic[] }> {
  let source: string;
  try {
    source = await readFile(resolve(rootDir, PROJECT_CONFIG_PATH), 'utf8');
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return { roots: defaultRoots, diagnostics: [] };
    }
    return {
      roots: [],
      diagnostics: [{ code: 'CONFIG_INVALID', file_path: resolve(rootDir, PROJECT_CONFIG_PATH), message: 'Project configuration cannot be read.' }],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    return {
      roots: [],
      diagnostics: [{ code: 'CONFIG_INVALID', file_path: resolve(rootDir, PROJECT_CONFIG_PATH), message: 'Project configuration must contain valid JSON.' }],
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      roots: [],
      diagnostics: [{ code: 'CONFIG_INVALID', file_path: resolve(rootDir, PROJECT_CONFIG_PATH), message: 'Project configuration must be an object.' }],
    };
  }

  const group = (parsed as Record<string, unknown>)[groupName];
  if (group === undefined) return { roots: defaultRoots, diagnostics: [] };
  if (!group || typeof group !== 'object' || Array.isArray(group)) {
    return {
      roots: [],
      diagnostics: [{ code: 'CONFIG_INVALID', file_path: resolve(rootDir, PROJECT_CONFIG_PATH), message: `${groupName} must be an object.` }],
    };
  }
  const roots = (group as Record<string, unknown>).roots;
  if (roots === undefined && !requireRoots) return { roots: defaultRoots, diagnostics: [] };
  if (!Array.isArray(roots) || roots.length === 0 || roots.some((root) => typeof root !== 'string' || !root.trim())) {
    return {
      roots: [],
      diagnostics: [{ code: 'CONFIG_INVALID', file_path: resolve(rootDir, PROJECT_CONFIG_PATH), message: `${groupName}.roots must be a non-empty array of paths.` }],
    };
  }
  return { roots: (roots as string[]).map((root) => root.trim()), diagnostics: [] };
}

async function loadDomains(
  workspaceRoot: string,
  configuredDomainRoots: string[],
  diagnostics: ContractCatalogDiagnostic[],
): Promise<{ domains: DomainCatalogEntry[]; roots: string[] }> {
  const domains: DomainCatalogEntry[] = [];
  const resolvedRoots: string[] = [];
  const visitedRoots = new Set<string>();
  const visitedFiles = new Set<string>();

  for (const configuredRoot of configuredDomainRoots) {
    const requestedRoot = isAbsolute(configuredRoot) ? resolve(configuredRoot) : resolve(workspaceRoot, configuredRoot);
    let actualRoot: string;
    try {
      actualRoot = await realpath(requestedRoot);
    } catch {
      diagnostics.push({ code: 'DOMAIN_ROOT_MISSING', file_path: requestedRoot, message: `Domain root '${configuredRoot}' does not exist or cannot be read.` });
      continue;
    }
    if (!isWithin(workspaceRoot, actualRoot)) {
      diagnostics.push({ code: 'ROOT_OUTSIDE_WORKSPACE', file_path: actualRoot, message: `Domain root '${configuredRoot}' resolves outside the workspace.` });
      continue;
    }
    if (visitedRoots.has(actualRoot)) continue;
    visitedRoots.add(actualRoot);
    resolvedRoots.push(actualRoot);

    let files: string[];
    try {
      files = await markdownFiles(actualRoot, actualRoot, diagnostics);
    } catch {
      diagnostics.push({ code: 'DOMAIN_ROOT_MISSING', file_path: actualRoot, message: `Domain root '${configuredRoot}' cannot be inventoried.` });
      continue;
    }
    for (const filePath of files) {
      let actualFile: string;
      try {
        actualFile = await realpath(filePath);
      } catch (error) {
        diagnostics.push({ code: 'CONTRACT_READ_FAILED', file_path: filePath, message: error instanceof Error ? error.message : String(error) });
        continue;
      }
      if (!isWithin(actualRoot, actualFile)) {
        diagnostics.push({ code: 'FILE_OUTSIDE_ROOT', file_path: filePath, message: 'Domain file resolves outside its configured root.' });
        continue;
      }
      if (visitedFiles.has(actualFile)) continue;
      visitedFiles.add(actualFile);
      let source: string;
      try {
        source = await readFile(actualFile, 'utf8');
      } catch (error) {
        diagnostics.push({
          code: 'CONTRACT_READ_FAILED',
          file_path: actualFile,
          message: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      try {
        const domain = parseDomainRecord(source);
        domains.push({ ...domain, file_path: actualFile, active: true });
      } catch (error) {
        diagnostics.push({
          code: 'DOMAIN_INVALID',
          file_path: actualFile,
          message: `${error instanceof Error ? error.message : String(error)} Use the domain template at .verity/domains/domain-template.md (created by verity init).`,
        });
      }
    }
  }

  const domainsById = new Map<string, DomainCatalogEntry[]>();
  for (const domain of domains) {
    const matches = domainsById.get(domain.domain_id) ?? [];
    matches.push(domain);
    domainsById.set(domain.domain_id, matches);
    for (const field of [
      { label: 'term', ids: domain.terms.map((term) => term.id) },
      { label: 'feature', ids: domain.features },
      { label: 'shared rule', ids: domain.shared_rules.map((rule) => rule.id) },
    ]) {
      const seen = new Set<string>();
      for (const id of field.ids) {
        if (seen.has(id)) {
          domain.active = false;
          diagnostics.push({
            code: 'DUPLICATE_DOMAIN_REFERENCE',
            entity_id: `${domain.domain_id}:${id}`,
            file_path: domain.file_path,
            message: `Duplicate ${field.label} reference '${id}' in domain '${domain.domain_id}'.`,
          });
        }
        seen.add(id);
      }
    }
  }
  for (const [domainId, matches] of domainsById) {
    if (matches.length < 2) continue;
    for (const domain of matches) domain.active = false;
    diagnostics.push({
      code: 'DUPLICATE_DOMAIN_ID',
      entity_id: domainId,
      message: `Domain ID '${domainId}' is active in multiple domain files: ${matches.map((domain) => domain.file_path).join(', ')}.`,
    });
  }
  return { domains, roots: resolvedRoots };
}

async function validateContractFiles(
  workspaceRoot: string,
  entry: ContractCatalogEntry,
  diagnostics: ContractCatalogDiagnostic[],
): Promise<boolean> {
  let valid = true;
  for (const [kind, paths] of [
    ['key', entry.contract.implementation.key_files],
    ['test', entry.contract.implementation.test_files],
  ] as const) {
    for (const path of paths) {
      const requestedPath = isAbsolute(path) ? resolve(path) : resolve(workspaceRoot, path);
      if (isAbsolute(path) || !isWithin(workspaceRoot, requestedPath)) {
        valid = false;
        diagnostics.push({
          code: 'REFERENCE_PATH_OUTSIDE_ROOT',
          entity_id: `${entry.contract.feature_id}:${kind}:${path}`,
          file_path: entry.file_path,
          message: `${kind} file reference '${path}' must resolve inside the workspace root.`,
        });
        continue;
      }
      let actualPath: string;
      try {
        actualPath = await realpath(requestedPath);
      } catch {
        valid = false;
        diagnostics.push({
          code: 'REFERENCE_FILE_NOT_FOUND',
          entity_id: `${entry.contract.feature_id}:${kind}:${path}`,
          file_path: entry.file_path,
          message: `${kind} file reference '${path}' does not exist or cannot be read.`,
        });
        continue;
      }
      if (!isWithin(workspaceRoot, actualPath)) {
        valid = false;
        diagnostics.push({
          code: 'REFERENCE_PATH_OUTSIDE_ROOT',
          entity_id: `${entry.contract.feature_id}:${kind}:${path}`,
          file_path: entry.file_path,
          message: `${kind} file reference '${path}' resolves outside the workspace root.`,
        });
        continue;
      }
      let isFile: boolean;
      try {
        isFile = (await stat(actualPath)).isFile();
      } catch {
        valid = false;
        diagnostics.push({
          code: 'REFERENCE_FILE_NOT_FOUND',
          entity_id: `${entry.contract.feature_id}:${kind}:${path}`,
          file_path: entry.file_path,
          message: `${kind} file reference '${path}' does not exist or cannot be read.`,
        });
        continue;
      }
      if (!isFile) {
        valid = false;
        diagnostics.push({
          code: 'REFERENCE_NOT_FILE',
          entity_id: `${entry.contract.feature_id}:${kind}:${path}`,
          file_path: entry.file_path,
          message: `${kind} file reference '${path}' does not point to a file.`,
        });
      }
    }
  }
  return valid;
}

function validateDomainReferences(
  entry: ContractCatalogEntry,
  domains: DomainCatalogEntry[],
  diagnostics: ContractCatalogDiagnostic[],
): boolean {
  let valid = true;
  const matchingDomains = domains.filter((domain) => domain.domain_id === entry.contract.domain && domain.active);
  const domain = matchingDomains.length === 1 ? matchingDomains[0] : undefined;
  if (!domain) {
    valid = false;
    diagnostics.push({
      code: 'DOMAIN_NOT_FOUND',
      entity_id: entry.contract.feature_id,
      file_path: entry.file_path,
      message: `Feature contract refers to domain '${entry.contract.domain}', which has no unique active domain record. Inspect catalog_diagnostics for rejected domain files and their parser errors.`,
    });
  } else if (!domain.features.includes(entry.contract.feature_id)) {
    valid = false;
    diagnostics.push({
      code: 'FEATURE_NOT_IN_DOMAIN',
      entity_id: entry.contract.feature_id,
      file_path: entry.file_path,
      message: `Feature ID '${entry.contract.feature_id}' is not listed by its owning domain '${domain.domain_id}'.`,
    });
  }

  for (const reference of entry.contract.integrations.shared_rules) {
    const separator = reference.indexOf('#');
    const ruleDomainId = separator > 0 ? reference.slice(0, separator) : '';
    const ruleId = separator > 0 ? reference.slice(separator + 1) : '';
    const ruleDomain = domains.find((candidate) => candidate.active && candidate.domain_id === ruleDomainId);
    if (!ruleDomain || !ruleId || !ruleDomain.shared_rules.some((rule) => rule.id === ruleId)) {
      valid = false;
      diagnostics.push({
        code: 'SHARED_RULE_NOT_FOUND',
        entity_id: `${entry.contract.feature_id}:${reference}`,
        file_path: entry.file_path,
        message: `Shared rule reference '${reference}' must use 'domain-id#rule-id' and resolve to one active domain-owned rule.`,
      });
    }
  }
  return valid;
}

export async function readContractCatalog(
  rootDir: string = process.cwd(),
  roots?: readonly string[],
  domainRoots?: readonly string[],
): Promise<ContractCatalog> {
  const workspaceRoot = await realpath(rootDir);
  const configuredContracts = roots
    ? { roots: [...roots], diagnostics: [] }
    : await configuredRoots(workspaceRoot, 'contracts', DEFAULT_CONTRACT_ROOTS, true);
  const configuredDomains = domainRoots
    ? { roots: [...domainRoots], diagnostics: [] }
    : await configuredRoots(workspaceRoot, 'domains', DEFAULT_DOMAIN_ROOTS, false);
  const diagnostics: ContractCatalogDiagnostic[] = [
    ...configuredContracts.diagnostics,
    ...configuredDomains.diagnostics,
  ];
  const contracts: ContractCatalogEntry[] = [];
  const resolvedRoots: string[] = [];
  const visitedRoots = new Set<string>();
  const visitedFiles = new Set<string>();

  for (const configuredRoot of configuredContracts.roots) {
    const requestedRoot = isAbsolute(configuredRoot) ? resolve(configuredRoot) : resolve(workspaceRoot, configuredRoot);
    let actualRoot: string;
    try {
      actualRoot = await realpath(requestedRoot);
    } catch {
      diagnostics.push({ code: 'ROOT_MISSING', file_path: requestedRoot, message: `Contract root '${configuredRoot}' does not exist or cannot be read.` });
      continue;
    }
    if (!isWithin(workspaceRoot, actualRoot)) {
      diagnostics.push({ code: 'ROOT_OUTSIDE_WORKSPACE', file_path: actualRoot, message: `Contract root '${configuredRoot}' resolves outside the workspace.` });
      continue;
    }
    if (visitedRoots.has(actualRoot)) continue;
    visitedRoots.add(actualRoot);
    resolvedRoots.push(actualRoot);

    let files: string[];
    try {
      files = await markdownFiles(actualRoot, actualRoot, diagnostics);
    } catch {
      diagnostics.push({ code: 'ROOT_MISSING', file_path: actualRoot, message: `Contract root '${configuredRoot}' cannot be inventoried.` });
      continue;
    }
    for (const filePath of files) {
      let actualFile: string;
      try {
        actualFile = await realpath(filePath);
      } catch (error) {
        diagnostics.push({
          code: 'CONTRACT_READ_FAILED',
          file_path: filePath,
          message: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      try {
        if (!isWithin(actualRoot, actualFile)) {
          diagnostics.push({ code: 'FILE_OUTSIDE_ROOT', file_path: filePath, message: 'Contract file resolves outside its configured root.' });
          continue;
        }
        if (visitedFiles.has(actualFile)) continue;
        visitedFiles.add(actualFile);
        let source: string;
        try {
          source = await readFile(actualFile, 'utf8');
        } catch (error) {
          diagnostics.push({
            code: 'CONTRACT_READ_FAILED',
            file_path: actualFile,
            message: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
        const contract = parseFeatureContract(source);
        contracts.push({
          file_path: actualFile,
          contract,
          completeness: inspectContractCompleteness(contract),
          active: true,
        });
      } catch (error) {
        diagnostics.push({
          code: 'CONTRACT_INVALID',
          file_path: filePath,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  const domainCatalog = await loadDomains(workspaceRoot, configuredDomains.roots, diagnostics);
  for (const entry of contracts) {
    if (!await validateContractFiles(workspaceRoot, entry, diagnostics)) entry.active = false;
    if (!validateDomainReferences(entry, domainCatalog.domains, diagnostics)) entry.active = false;
  }

  const ownersByFeatureId = new Map<string, ContractCatalogEntry[]>();
  for (const entry of contracts) {
    const owners = ownersByFeatureId.get(entry.contract.feature_id) ?? [];
    owners.push(entry);
    ownersByFeatureId.set(entry.contract.feature_id, owners);
  }
  for (const [featureId, owners] of ownersByFeatureId) {
    if (owners.length > 1) {
      for (const owner of owners) owner.active = false;
      diagnostics.push({
        code: 'DUPLICATE_FEATURE_ID',
        entity_id: featureId,
        message: `Feature ID '${featureId}' is active in multiple contract files: ${owners.map((owner) => owner.file_path).join(', ')}.`,
      });
    }
  }

  contracts.sort((left, right) => left.file_path.localeCompare(right.file_path));
  domainCatalog.domains.sort((left, right) => left.file_path.localeCompare(right.file_path));
  return {
    root_dir: workspaceRoot,
    roots: resolvedRoots,
    domains: domainCatalog.domains,
    domain_roots: domainCatalog.roots,
    contracts,
    diagnostics,
  };
}
