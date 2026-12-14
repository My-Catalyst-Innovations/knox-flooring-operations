import { and, eq } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { db, productsTable, quickbooksConnectionsTable, quickbooksEntityMappingsTable as mappings, quickbooksCompanyQuantityPoliciesTable as policies } from "@workspace/db";
import { audit } from "../lib/auth";
import { domainRoute, parse } from "../lib/domain-http";
import { DomainError } from "../lib/operations-rules";
import { getConnection, qboQuery } from "../lib/quickbooks";
import { loadQuickBooksCatalogEntity } from "../lib/quickbooks-catalog";
import { quantityPolicyWhere, readQuantityPolicy, withQuantityPolicyLock, type QuantityCompany } from "../lib/quickbooks-quantity-policy";
import { requireOwner } from "../middlewares/auth";

const router = Router();
const path = "/quickbooks/quantity-policy";
async function company(connectionId?: string) {
  const value = await getConnection();
  if (value?.status !== "connected" || (connectionId && value.id !== connectionId))
    throw new DomainError(409, "The QuickBooks company changed. Refresh its quantity setting before continuing.");
  return value;
}
async function mappingRows(value: QuantityCompany, reader: Pick<typeof db, "select"> = db) {
  return reader.select({ productId: productsTable.id, sku: productsTable.sku, name: productsTable.name, itemId: mappings.quickbooksId })
    .from(mappings).innerJoin(productsTable, eq(productsTable.id, mappings.localId)).where(and(
      eq(mappings.entityType, "item"), eq(mappings.status, "linked"),
      eq(mappings.realmId, value.realmId), eq(mappings.environment, value.environment)));
}
function mappingSignature(rows: Awaited<ReturnType<typeof mappingRows>>) {
  return JSON.stringify(rows.map(({ productId, sku, name, itemId }) => ({ productId, sku, name, itemId })).sort((a, b) => a.productId.localeCompare(b.productId)));
}
async function impact(value: QuantityCompany) {
  const links = await mappingRows(value);
  const catalog = links.length ? await loadQuickBooksCatalogEntity("Item", statement => qboQuery(statement, value.id)) : [];
  const byId = new Map(catalog.map(item => [item.Id, item]));
  const rows = links.map(link => {
    const item = byId.get(link.itemId);
    return { ...link, itemType: item?.Type ?? null, active: item?.Active === true,
      compatibleWithWorksOnly: item?.Active === true && ["NonInventory", "Service"].includes(item.Type ?? "") };
  });
  return { mappings: rows, inventoryMappings: rows.filter(row => row.itemType === "Inventory").length,
    unverifiedMappings: rows.filter(row => !row.active || !["Inventory", "NonInventory", "Service"].includes(row.itemType ?? "")).length };
}
async function response(value: QuantityCompany) { return { ...await readQuantityPolicy(value), ...await impact(value) }; }

router.get(path, requireOwner, domainRoute(async (_req, res) => res.json(await response(await company()))));
router.put(path, requireOwner, domainRoute(async (req, res) => {
  const input = parse(z.object({ connectionId: z.string().min(1), mode: z.enum(["works_only", "qbo_quantities"]), expectedRevision: z.number().int().nonnegative() }).strict(), req.body);
  const current = await company(input.connectionId);
  const observed = await impact(current);
  const changed = await withQuantityPolicyLock(current, async tx => {
    const [connected] = await tx.select().from(quickbooksConnectionsTable).where(eq(quickbooksConnectionsTable.id, current.id));
    if (connected?.status !== "connected" || connected.realmId !== current.realmId || connected.environment !== current.environment) throw new DomainError(409, "The QuickBooks company changed. Refresh before saving.");
    const previous = await readQuantityPolicy(current, tx);
    if (previous.revision !== input.expectedRevision) throw new DomainError(409, "Another owner changed the quantity setting. Refresh before saving.");
    if (mappingSignature(await mappingRows(current, tx)) !== mappingSignature(observed.mappings)) throw new DomainError(409, "The product links changed during review. Refresh before saving the quantity setting.");
    if (input.mode === "works_only" && observed.mappings.some(row => !row.compatibleWithWorksOnly))
      throw new DomainError(409, "Reconcile existing Inventory or unavailable QuickBooks product links to active Non-inventory or Service items before turning quantity tracking off. Nothing was converted or changed.");
    if (previous.mode === input.mode) return null;
    const now = new Date().toISOString();
    const values = { mode: input.mode, revision: previous.revision + 1, reviewedBy: req.auth!.userId, reviewedAt: now, updatedAt: now };
    await tx.insert(policies).values({ environment: current.environment, realmId: current.realmId, ...values, createdAt: now })
      .onConflictDoUpdate({ target: [policies.environment, policies.realmId], set: values });
    return { previousMode: previous.mode, revision: values.revision };
  });
  if (changed) await audit("quickbooks.quantity_policy_reviewed", { userId: req.auth!.userId, entityType: "quickbooks_company", entityId: current.realmId,
    details: { environment: current.environment, previousMode: changed.previousMode, mode: input.mode, revision: changed.revision } });
  res.json(await response(await company(input.connectionId)));
}));
export default router;
