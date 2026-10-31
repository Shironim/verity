export interface CatalogProduct {
  id: string;
  tenantId: string;
  name: string;
}

export interface CatalogReader {
  listProducts(tenantId: string): Promise<CatalogProduct[]>;
}

export function searchCatalog(products: CatalogProduct[], tenantId: string, query: string): CatalogProduct[] {
  const normalizedQuery = query.trim().toLocaleLowerCase('en');
  if (!tenantId || !normalizedQuery) return [];
  return products.filter((product) =>
    product.tenantId === tenantId && product.name.toLocaleLowerCase('en').includes(normalizedQuery)
  );
}

export async function searchCatalogFromReader(reader: CatalogReader, tenantId: string, query: string): Promise<CatalogProduct[]> {
  const normalizedQuery = query.trim();
  if (!tenantId || !normalizedQuery) return [];
  return searchCatalog(await reader.listProducts(tenantId), tenantId, normalizedQuery);
}
