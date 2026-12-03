import { sql } from "drizzle-orm";
import { db, productsTable, supplierProductAliasesTable } from "@workspace/db";
import { DomainError } from "./operations-rules";

/** Codes remain strings, including leading zeroes; no fuzzy identity matches. */
export async function productIdForCode(reader: Pick<typeof db, "execute">, code: string) {
  const normalized = code.trim().toLowerCase();
  if (!normalized || normalized.length > 512 || /[\p{Cc}]/u.test(normalized))
    throw new DomainError(400, "Enter a supported product code.");
  const { rows } = await reader.execute<{ productId: string }>(sql`
    SELECT ${productsTable.id} AS "productId" FROM ${productsTable}
    WHERE lower(btrim(${productsTable.sku})) = ${normalized}
    UNION
    SELECT ${supplierProductAliasesTable.productId} FROM ${supplierProductAliasesTable}
    WHERE ${supplierProductAliasesTable.supplierSkuKey} = ${normalized}
      OR lower(btrim(${supplierProductAliasesTable.manufacturerPartNumber})) = ${normalized}
    LIMIT 2
  `);
  if (rows.length > 1) throw new DomainError(409,
    "This label matches multiple products. Use the unique internal SKU or correct the catalog mapping.");
  if (!rows.length) throw new DomainError(409,
    "This label has no catalog match. Check the code and supplier mapping.");
  return rows[0].productId;
}
