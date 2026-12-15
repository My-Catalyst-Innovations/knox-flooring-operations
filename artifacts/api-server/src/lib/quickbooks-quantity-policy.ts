import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db, quickbooksConnectionsTable, quickbooksCompanyQuantityPoliciesTable as policies } from "@workspace/db";
import { DomainError } from "./operations-rules";

export const quantityPolicyRecord = "quickBooksQuantityPolicyApproval";
export const quantityPolicyModes = ["unreviewed", "works_only", "qbo_quantities"] as const;
export type QuantityCompany = { id: string; realmId: string; environment: string; status: string };
export type QuantityPolicyMode = typeof quantityPolicyModes[number];
export const quantityPolicyApproval = z.object({
  connectionId: z.string().min(1), realmId: z.string().min(1),
  environment: z.enum(["sandbox", "production"]),
  mode: z.enum(["works_only", "qbo_quantities"]), revision: z.number().int().positive(),
}).strict();
export type QuantityPolicyApproval = z.infer<typeof quantityPolicyApproval>;
type Reader = Pick<typeof db, "select">;

export function quantityPolicyWhere(company: Pick<QuantityCompany, "realmId" | "environment">) {
  return and(eq(policies.realmId, company.realmId), eq(policies.environment, company.environment));
}

export async function readQuantityPolicy(company: QuantityCompany, reader: Reader = db) {
  const [row] = await reader.select().from(policies).where(quantityPolicyWhere(company));
  return { connectionId: company.id, realmId: company.realmId, environment: company.environment,
    mode: row?.mode ?? "unreviewed" as QuantityPolicyMode, revision: row?.revision ?? 0,
    reviewedAt: row?.reviewedAt ?? null };
}

export async function reviewedQuantityPolicy(company: QuantityCompany, reader: Reader = db): Promise<QuantityPolicyApproval> {
  const { reviewedAt: _reviewedAt, ...snapshot } = await readQuantityPolicy(company, reader);
  const value = quantityPolicyApproval.safeParse(snapshot);
  if (!value.success) throw new DomainError(409, "Review whether this QuickBooks company tracks item quantities in QuickBooks settings before approving item-based accounting. Existing records have not been changed.");
  return value.data;
}

export async function reviewedQboQuantityPolicy(company: QuantityCompany, reader: Reader = db) {
  const policy = await reviewedQuantityPolicy(company, reader);
  if (policy.mode !== "qbo_quantities") throw new DomainError(409, "QuickBooks quantity tracking is off for this company. Works manages physical stock; no inventory item or quantity adjustment was approved.");
  return policy;
}

export async function assertQuantityPolicyApproval(company: QuantityCompany, saved: unknown, reader: Reader = db) {
  const parsed = quantityPolicyApproval.safeParse(saved);
  if (!parsed.success) throw new DomainError(409, "This earlier accounting approval predates the stock tracking setting. Reconcile any uncertain submission without sending it again before starting a separate owner review.");
  const current = await reviewedQuantityPolicy(company, reader);
  if (JSON.stringify(current) !== JSON.stringify(parsed.data))
    throw new DomainError(409, "The QuickBooks quantity setting or company changed after approval. This earlier approval stays held and cannot be reused. Reconcile its original document before starting a separate accounting review.");
  return current;
}

export function assertQuantityPolicyItem(policy: Pick<QuantityPolicyApproval, "mode">, item: unknown, itemId: string, serviceOnly = false) {
  const value = item as { Id?: unknown; Active?: unknown; Type?: unknown } | null;
  const allowed = serviceOnly ? ["Service"] : policy.mode === "works_only" ? ["NonInventory", "Service"] : ["Inventory", "NonInventory", "Service"];
  if (!value || value.Id !== itemId || value.Active !== true || !allowed.includes(String(value.Type)))
    throw new DomainError(409, policy.mode === "works_only"
      ? `Item ${itemId} must be an active Non-inventory or Service item while Works manages physical stock. Reconcile its existing QuickBooks link; no item was converted.`
      : `Item ${itemId} is not an active compatible QuickBooks sales or purchase item. Reconcile its existing link.`);
}

// Use the same lock for setting changes and the final provider dispatch. The
// transaction holds no connection row lock: token renewal has its own transaction.
// Database isolation is tenant isolation; the key also separates realms/environments.
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
export async function lockQuantityPolicy(tx: Pick<Transaction, "execute">, company: Pick<QuantityCompany, "realmId" | "environment">) {
  // Same ordering as OAuth replacement and existing accounting approval: global
  // lifecycle, then company policy. Try-locks leave a tenant pool slot available
  // for token renewal instead of waiting while occupying both connections.
  const lifecycle = await tx.execute<{ locked: boolean }>(sql`select pg_try_advisory_xact_lock(1959031411) as locked`);
  if (lifecycle.rows[0]?.locked !== true) throw new DomainError(409, "QuickBooks accounting or its connection is busy. Wait for it to finish, then review again.");
  const key = `qbo-quantity-policy:${company.environment}:${company.realmId}`;
  const result = await tx.execute<{ locked: boolean }>(sql`select pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) as locked`);
  if (result.rows[0]?.locked !== true) throw new DomainError(409, "This company's stock tracking setting or accounting submission is busy. Wait for it to finish, then review again.");
}
export async function withQuantityPolicyLock<T>(company: Pick<QuantityCompany, "realmId" | "environment">, action: (tx: Transaction) => Promise<T>) {
  return db.transaction(async tx => {
    await lockQuantityPolicy(tx, company);
    return action(tx);
  });
}

export function quantityWriteKind(path: string, init: RequestInit) {
  const method = (init.method ?? "GET").toUpperCase();
  if (method === "GET") return null;
  let decoded: string;
  try { decoded = decodeURIComponent(path.split("?")[0]); } catch { throw new DomainError(409, "Use the reviewed canonical QuickBooks accounting endpoint."); }
  const name = /^\/(invoice|bill|item|inventoryadjustment)(?:\/|$)/i.exec(decoded)?.[1].toLowerCase();
  if (!name) return null;
  if (method !== "POST" || path.split("?")[0] !== `/${name}`) throw new DomainError(409, "Use the reviewed canonical QuickBooks accounting endpoint. No accounting write was sent.");
  return name;
}

function documentItems(document: Record<string, any>) {
  const ids = new Set<string>();
  for (const line of Array.isArray(document.Line) ? document.Line : []) {
    if (line?.GroupLineDetail || line?.Line || /Group/.test(String(line?.DetailType)))
      throw new DomainError(409, "Reconcile grouped QuickBooks document lines before updating this transaction. Their quantity effects were not assumed safe.");
    for (const key of ["SalesItemLineDetail", "ItemBasedExpenseLineDetail", "ItemAdjustmentLineDetail"])
      if (line?.[key]?.ItemRef?.value) ids.add(String(line[key].ItemRef.value));
  }
  return ids;
}

export async function guardQuantityPolicyWrite<T>(company: QuantityCompany, path: string, init: RequestInit, saved: unknown,
  read: (path: string) => Promise<any>, send: () => Promise<T>, serviceOnlyItemIds: readonly string[] = []) {
  const kind = quantityWriteKind(path, init);
  if (!kind) return send();
  let document: Record<string, any>;
  try { document = JSON.parse(String(init.body)); } catch { throw new DomainError(409, "A reviewed QuickBooks accounting document is required."); }
  if (!document || typeof document !== "object" || Array.isArray(document)) throw new DomainError(409, "A reviewed QuickBooks accounting document is required.");
  // A new account-only expense bill has no item or quantity effect. It keeps its
  // existing accounting approval path, including for a legacy unreviewed company.
  if (kind === "bill" && !document.Id && documentItems(document).size === 0) return send();
  const ids = documentItems(document);
  // Provider reads/credential renewal use another pool checkout. Finish them
  // before taking lifecycle/policy locks so a two-connection workspace cannot
  // deadlock behind an OAuth transaction waiting for our lifecycle lock.
  if (document.Id && (kind === "invoice" || kind === "bill")) {
    const previous = (await read(`/${kind}/${encodeURIComponent(String(document.Id))}`))[kind === "invoice" ? "Invoice" : "Bill"];
    if (!previous || previous.Id !== String(document.Id)) throw new DomainError(409, "Reconcile the existing QuickBooks document before updating it.");
    for (const id of documentItems(previous)) ids.add(id);
  }
  const items = new Map<string, unknown>();
  for (const id of ids) items.set(id, (await read(`/item/${encodeURIComponent(id)}`)).Item);
  return withQuantityPolicyLock(company, async tx => {
    const [connected] = await tx.select().from(quickbooksConnectionsTable).where(eq(quickbooksConnectionsTable.id, company.id));
    if (!connected || connected.status !== "connected" || connected.realmId !== company.realmId || connected.environment !== company.environment)
      throw new DomainError(409, "The approved QuickBooks connection changed before submission. Reconcile its original company.");
    const policy = await assertQuantityPolicyApproval(company, saved, tx);
    if ((kind === "item" || kind === "inventoryadjustment") && policy.mode !== "qbo_quantities")
      throw new DomainError(409, "QuickBooks quantity tracking is off. Inventory item creation and quantity adjustments are disabled; Works physical stock is unchanged.");
    // Old references are included: replacing an Inventory line can reverse its
    // earlier quantity effect even if the new reference is NonInventory.
    for (const id of ids) assertQuantityPolicyItem(policy, items.get(id), id, serviceOnlyItemIds.includes(id));
    return send();
  });
}
