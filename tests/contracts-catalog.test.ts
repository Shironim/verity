import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readContractCatalog } from '../src/core/contracts';

const temporaryRoots: string[] = [];

async function createWorkspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'verity-catalog-'));
  temporaryRoots.push(root);
  await mkdir(join(root, '.verity/domains'), { recursive: true });
  await mkdir(join(root, 'src/catalog'), { recursive: true });
  await mkdir(join(root, 'tests/catalog'), { recursive: true });
  await writeFile(join(root, 'src/catalog/search.ts'), 'export const search = () => [];');
  await writeFile(join(root, 'tests/catalog/search.test.ts'), 'test("search", () => {});');
  return root;
}

function contractSource(template: string, featureId: string): string {
  return template
    .replace('replace.with.stable-feature-id', featureId)
    .replace('replace-with-domain-id', 'catalog')
    .replace('domain-id#rule-id', 'catalog#tenant-visibility')
    .replace('Identify files that implement this behavior.', 'src/catalog/search.ts')
    .replace('Identify relevant existing test files.', 'tests/catalog/search.test.ts');
}

async function writeCatalogDomain(root: string, featureIds: string[], domainRoot = '.verity/domains'): Promise<void> {
  const source = `---
domain_schema: verity.domain.v1
domain_id: catalog
owner: catalog-team
terms:
  - id: tenant
    definition: A tenant is an isolated customer boundary.
features:
${featureIds.map((id) => `  - ${id}`).join('\n')}
shared_rules:
  - id: tenant-visibility
    statement: A caller can only access records from its tenant.
    source: Approved tenant isolation policy.
---
`;
  await mkdir(join(root, domainRoot), { recursive: true });
  await writeFile(join(root, domainRoot, 'catalog.md'), source);
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('active contract catalog', () => {
  it('uses configured roots, excludes templates, and reports duplicate active feature IDs', async () => {
    const root = await createWorkspace();
    const contractsRoot = join(root, '.verity/contracts');
    const alternateRoot = join(root, 'specifications/features');
    await mkdir(contractsRoot, { recursive: true });
    await mkdir(alternateRoot, { recursive: true });
    await writeCatalogDomain(root, ['CART-CHECKOUT']);
    const template = await readFile(new URL('../templates/contracts/feature-template.md', import.meta.url), 'utf8');
    const first = contractSource(template, 'CART-CHECKOUT');
    await writeFile(join(contractsRoot, 'checkout.md'), first);
    await writeFile(join(alternateRoot, 'checkout-copy.md'), first);
    await writeFile(join(contractsRoot, 'feature-template.md'), template);
    await mkdir(join(contractsRoot, 'examples'), { recursive: true });
    await writeFile(join(contractsRoot, 'examples/sample.md'), template);

    const catalog = await readContractCatalog(root, ['.verity/contracts', 'specifications/features']);

    expect(catalog.contracts.map((entry) => entry.contract.feature_id)).toEqual(['CART-CHECKOUT', 'CART-CHECKOUT']);
    expect(catalog.contracts.every((entry) => !entry.active)).toBe(true);
    expect(catalog.diagnostics.filter((item) => item.code === 'DUPLICATE_FEATURE_ID').map((item) => item.entity_id))
      .toEqual(['CART-CHECKOUT']);
    expect(catalog.contracts.some((entry) => entry.file_path.includes('/examples/'))).toBe(false);
  });

  it('does not follow contract symlinks', async () => {
    const root = await createWorkspace();
    const contractsRoot = join(root, '.verity/contracts');
    await mkdir(contractsRoot, { recursive: true });
    const externalFile = join(root, 'outside.md');
    const template = await readFile(new URL('../templates/contracts/feature-template.md', import.meta.url), 'utf8');
    await writeFile(externalFile, contractSource(template, 'OUTSIDE'));
    await symlink(externalFile, join(contractsRoot, 'linked.md'));

    const catalog = await readContractCatalog(root);

    expect(catalog.contracts).toHaveLength(0);
    expect(catalog.diagnostics.some((item) => item.code === 'SYMLINK_EXCLUDED')).toBe(true);
  });

  it('rejects configured roots outside the workspace before discovering files', async () => {
    const root = await createWorkspace();
    const outsideRoot = await mkdtemp(join(tmpdir(), 'verity-outside-'));
    temporaryRoots.push(outsideRoot);
    await mkdir(outsideRoot, { recursive: true });
    const template = await readFile(new URL('../templates/contracts/feature-template.md', import.meta.url), 'utf8');
    await writeFile(join(outsideRoot, 'external.md'), contractSource(template, 'EXTERNAL'));

    const catalog = await readContractCatalog(root, [outsideRoot]);

    expect(catalog.contracts).toHaveLength(0);
    expect(catalog.diagnostics.some((item) => item.code === 'ROOT_OUTSIDE_WORKSPACE')).toBe(true);
  });

  it('reads contract roots from the project configuration when no override is supplied', async () => {
    const root = await createWorkspace();
    const contractsRoot = join(root, 'specs/business-features');
    await mkdir(join(root, '.verity'), { recursive: true });
    await mkdir(contractsRoot, { recursive: true });
    await writeCatalogDomain(root, ['CART'], 'specs/domains');
    const template = await readFile(new URL('../templates/contracts/feature-template.md', import.meta.url), 'utf8');
    await writeFile(join(root, '.verity/config.json'), JSON.stringify({
      contracts: { roots: ['specs/business-features'] },
      domains: { roots: ['specs/domains'] },
    }));
    await writeFile(join(contractsRoot, 'cart.md'), contractSource(template, 'CART'));

    const catalog = await readContractCatalog(root);

    expect(catalog.contracts.map((entry) => entry.contract.feature_id)).toEqual(['CART']);
    expect(catalog.contracts[0].active).toBe(true);
    expect(catalog.roots).toEqual([contractsRoot]);
    expect(catalog.domains.map((domain) => domain.domain_id)).toEqual(['catalog']);
    expect(catalog.domain_roots).toEqual([join(root, 'specs/domains')]);
  });

  it('reports dangling domain, shared-rule, and file references as invalid without parser claims', async () => {
    const root = await createWorkspace();
    const contractsRoot = join(root, '.verity/contracts');
    await mkdir(contractsRoot, { recursive: true });
    await writeCatalogDomain(root, ['SEARCH']);
    const template = await readFile(new URL('../templates/contracts/feature-template.md', import.meta.url), 'utf8');
    const source = contractSource(template, 'SEARCH')
      .replace('domain: catalog', 'domain: unknown-domain')
      .replace('catalog#tenant-visibility', 'catalog#missing-rule')
      .replace('src/catalog/search.ts', 'src/catalog/missing.ts')
      .replace('tests/catalog/search.test.ts', '../outside.test.ts');
    await writeFile(join(contractsRoot, 'search.md'), source);
    await writeFile(join(contractsRoot, 'orphan.md'), contractSource(template, 'ORPHAN'));
    await writeFile(join(root, 'outside.test.ts'), 'test("outside", () => {});');

    const catalog = await readContractCatalog(root);
    const codes = catalog.diagnostics.map((diagnostic) => diagnostic.code);

    expect(catalog.contracts[0].active).toBe(false);
    expect(codes).toEqual(expect.arrayContaining([
      'DOMAIN_NOT_FOUND',
      'FEATURE_NOT_IN_DOMAIN',
      'SHARED_RULE_NOT_FOUND',
      'REFERENCE_FILE_NOT_FOUND',
      'REFERENCE_PATH_OUTSIDE_ROOT',
    ]));
    expect(codes).not.toContain('DISCOVERY_UNSUPPORTED');
  });

  it('keeps one revised file as the active owner for its feature ID', async () => {
    const root = await createWorkspace();
    const contractsRoot = join(root, '.verity/contracts');
    await mkdir(contractsRoot, { recursive: true });
    await writeCatalogDomain(root, ['SEARCH']);
    const template = await readFile(new URL('../templates/contracts/feature-template.md', import.meta.url), 'utf8');
    await writeFile(join(root, 'src/catalog/search.unknown'), 'implementation placeholder');
    await writeFile(join(contractsRoot, 'search.md'), contractSource(template, 'SEARCH')
      .replace('revision: 1', 'revision: 2')
      .replace('src/catalog/search.ts', 'src/catalog/search.unknown'));

    const catalog = await readContractCatalog(root);

    expect(catalog.contracts).toHaveLength(1);
    expect(catalog.contracts[0].active).toBe(true);
    expect(catalog.contracts[0].contract.revision).toBe(2);
    expect(catalog.diagnostics).toHaveLength(0);
    expect(catalog.diagnostics.some((diagnostic) => diagnostic.code === 'DISCOVERY_UNSUPPORTED')).toBe(false);
  });
});
