import { describe, expect, mock, test } from 'bun:test';
import { searchCatalog, searchCatalogFromReader, type CatalogProduct } from '../src/search';

const products: CatalogProduct[] = [
  { id: 'P-1', tenantId: 'tenant-a', name: 'Green Tea' },
  { id: 'P-2', tenantId: 'tenant-a', name: 'Tea Pot' },
  { id: 'P-3', tenantId: 'tenant-b', name: 'Green Tea' },
  { id: 'P-4', tenantId: 'tenant-a', name: 'Coffee' },
];

describe('catalog search', () => {
  test('returns matching products case-insensitively', () => {
    const result = searchCatalog(products, 'tenant-a', '  tea ');
    expect(result.map((product) => product.id)).toEqual(['P-1', 'P-2']);
  });

  test('keeps results within the requested tenant', () => {
    const result = searchCatalog(products, 'tenant-a', 'green tea');
    expect(result.map((product) => product.id)).toEqual(['P-1']);
  });

  test('reads tenant products through a catalog adapter', async () => {
    const reader = { listProducts: mock(async (tenantId: string) => products.filter((product) => product.tenantId === tenantId)) };
    const result = await searchCatalogFromReader(reader, 'tenant-a', 'green tea');
    expect(result.map((product) => product.id)).toEqual(['P-1']);
    expect(reader.listProducts).toHaveBeenCalledWith('tenant-a');
  });
});
