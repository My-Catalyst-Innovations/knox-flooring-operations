import type { db } from "@workspace/db";
import { productsTable, supplierProductAliasesTable } from "@workspace/db";
import { sql } from "drizzle-orm";

export async function productsMatchingBarcode(
  reader: Pick<typeof db, "execute">,
  code: string,
): Promise<string[]> {
  const trimmed = code.trim();
  if (!trimmed) return [];
  const normalized = trimmed.toLowerCase();
  const { rows } = await reader.execute<{ productId: string }>(sql`
    SELECT ${productsTable.id} AS "productId"
    FROM ${productsTable}
    WHERE ${productsTable.barcode} IS NOT NULL
      AND lower(${productsTable.barcode}) = lower(${trimmed})
      OR lower(btrim(${productsTable.sku})) = ${normalized}
    UNION
    SELECT ${supplierProductAliasesTable.productId}
    FROM ${supplierProductAliasesTable}
    WHERE ${supplierProductAliasesTable.supplierSkuKey} = ${normalized}
      OR lower(btrim(${supplierProductAliasesTable.manufacturerPartNumber})) = ${normalized}
    LIMIT 2
  `);
  return rows.map(({ productId }) => productId);
}
