import { beforeEach, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ company: null as any, source: null as any, queue: [] as any[], links: [] as any[], query: vi.fn(), request: vi.fn() }));
vi.mock("@workspace/db/workspace", () => ({ workspaceEnvironment: () => ({ QUICKBOOKS_ENVIRONMENT: "sandbox", DEMO_MODE: "false" }) }));
vi.mock("@workspace/db", async () => {
  const schema = await import("../../../../lib/db/src/schema/index");
  const { getTableName } = await import("drizzle-orm");
  const { PgDialect } = await import("drizzle-orm/pg-core");
  const dialect = new PgDialect();
  const db: any = {
    select: () => ({ from: (table: any) => {
      let params: unknown[] = [];
      const rows = () => {
        switch (getTableName(table)) {
          case "invoices": return [structuredClone(state.source)];
          case "quickbooks_connections": return [structuredClone(state.company)];
          case "quickbooks_sync_jobs": return state.queue.filter(row => params.includes(row.status)).map(row => structuredClone(row));
          case "quickbooks_entity_mappings": return state.links.filter(row => params.includes(row.entityType) && params.includes(row.localId)).map(row => structuredClone(row));
          default: return [];
        }
      };
      const chain: any = { where: (condition: any) => { params = dialect.sqlToQuery(condition).params; return chain; }, orderBy: () => chain, limit: async () => rows(), for: async () => rows(), then: (resolve: any) => Promise.resolve(rows()).then(resolve) };
      return chain;
    } }),
    update: (table: any) => ({ set: (values: any) => ({ where: (condition: any) => {
      const params = dialect.sqlToQuery(condition).params;
      const apply = () => {
        const rows = (getTableName(table) === "quickbooks_sync_jobs" ? state.queue : state.links).filter(row => params.includes(row.id));
        rows.forEach(row => Object.assign(row, structuredClone(values))); return rows;
      };
      return { returning: async () => apply(), then: (resolve: any) => Promise.resolve(apply()).then(resolve) };
    } }) }),
    insert: () => ({ values: (values: any) => ({ onConflictDoNothing: () => ({ returning: async () => {
      if (state.links.some(row => row.entityType === values.entityType && row.localId === values.localId)) return [];
      state.links.push(structuredClone(values)); return [{ id: values.id }];
    } }) }) }),
  };
  db.transaction = (work: any) => work(db);
  return { ...schema, db };
});
vi.mock("./auth", () => ({ audit: vi.fn() }));
vi.mock("./logger", () => ({ logger: { error: vi.fn() } }));
vi.mock("./quickbooks", () => ({ getConnection: async () => state.company, qboQuery: state.query, qboRequest: state.request, QuickBooksRequestError: class extends Error {} }));
import { processQuickBooksQueue } from "./quickbooks-worker";
import { invoiceCreateRecord, prepareQuickBooksInvoiceCreate } from "./quickbooks-invoice-create";
import { reviewedInvoiceRecord } from "./quickbooks-invoice-review";
beforeEach(() => {
  vi.clearAllMocks();
  state.company = { id: "test-company", realmId: "123", environment: "sandbox", status: "connected" };
  state.source = { id: "invoice", jobId: "job", invoiceNumber: "PLAIN-6", updatedAt: "2026-11-30T12:00:00Z", taxAmount: 0, discountAmount: 0, depositAmount: 0, paidAmount: 0, total: 96, balanceAmount: 96 };
  state.queue = [{ id: "queued", entityType: "invoice", localId: "invoice", action: "create", status: "approved", attempts: 0, payload: { updatedAt: state.source.updatedAt }, updatedAt: state.source.updatedAt }];
  state.links = [];
  state.query.mockResolvedValue({ QueryResponse: {} });
  state.request.mockImplementation(() => { throw new Error("A legacy invoice must never call a provider request"); });
});
function addSnapshot() {
  const snapshot = prepareQuickBooksInvoiceCreate(state.company, "invoice", { DocNumber: "PLAIN-6", CustomerRef: { value: "8" }, Line: [{ DetailType: "SalesItemLineDetail", Amount: 96, Description: "Test LVP", SalesItemLineDetail: { ItemRef: { value: "9" }, Qty: 2, UnitPrice: 48 } }] });
  state.queue[0].payload[invoiceCreateRecord] = snapshot;
  return { ...snapshot.document, Id: "42", SyncToken: "0", TotalAmt: 96 };
}
function addMapping() { state.links.push({ id: "saved-link", entityType: "invoice", localId: "invoice", quickbooksId: "42", realmId: "123", environment: "sandbox", status: "linked", syncToken: "0" }); }

it.each(["approved", "retry"])("pauses legacy %s plain invoices without a reviewed snapshot before any provider access", async status => {
  state.queue[0].status = status;
  await processQuickBooksQueue();
  expect(state.queue[0]).toMatchObject({ status: "pending_approval", lastError: expect.stringContaining("owner accounting preview and approval") });
  expect(state.query).not.toHaveBeenCalled(); expect(state.request).not.toHaveBeenCalled();
});
it("never updates a successful remote invoice using a legacy generic upsert", async () => {
  state.queue[0].action = "upsert"; addMapping(); const original = structuredClone(state.links);
  await processQuickBooksQueue();
  expect(state.queue[0].status).toBe("pending_approval"); expect(state.links).toEqual(original);
  expect(state.query).not.toHaveBeenCalled(); expect(state.request).not.toHaveBeenCalled();
});
it("recovers the exact saved create with read-only reconciliation and preserves its remote ID", async () => {
  const remote = addSnapshot(); state.query.mockResolvedValue({ QueryResponse: { Invoice: [remote] } });
  await processQuickBooksQueue();
  expect(state.queue[0].status).toBe("completed");
  expect(state.links).toEqual([expect.objectContaining({ quickbooksId: "42", localId: "invoice", realmId: "123", environment: "sandbox" })]);
  expect(state.query).toHaveBeenCalledOnce(); expect(state.request).not.toHaveBeenCalled();
});
it("preserves already-reviewed duplicate recovery without another provider write", async () => {
  const remote = addSnapshot(); addMapping(); state.queue[0].payload[reviewedInvoiceRecord] = { request: { taxableLineIds: [] }, fingerprint: "a".repeat(64) };
  state.query.mockResolvedValue({ QueryResponse: { Invoice: [remote] } });
  const original = structuredClone(state.links); await processQuickBooksQueue();
  expect(state.queue[0].status).toBe("completed"); expect(state.links).toEqual(original); expect(state.request).not.toHaveBeenCalled();
});
it("does not recreate an unconfirmed legacy snapshot or overwrite a different remote invoice", async () => {
  addSnapshot(); await processQuickBooksQueue();
  expect(state.queue[0].status).toBe("failed"); expect(state.links).toEqual([]); expect(state.request).not.toHaveBeenCalled();
  const remote = addSnapshot(); state.queue[0].status = "retry";
  state.query.mockResolvedValue({ QueryResponse: { Invoice: [{ ...remote, TotalAmt: 100 }] } });
  await processQuickBooksQueue(); expect(state.queue[0].status).toBe("failed"); expect(state.links).toEqual([]); expect(state.request).not.toHaveBeenCalled();
});
it("blocks cross-company recovery and pauses changed local invoices after recovering the original link", async () => {
  const remote = addSnapshot(); state.company.realmId = "other-company";
  await processQuickBooksQueue(); expect(state.queue[0].status).toBe("pending_approval"); expect(state.query).not.toHaveBeenCalled();
  state.company.realmId = "123"; state.source.updatedAt = "2026-11-30T12:01:00Z"; state.queue[0].status = "retry";
  state.query.mockResolvedValue({ QueryResponse: { Invoice: [remote] } });
  await processQuickBooksQueue(); expect(state.queue[0].status).toBe("pending_approval");
  expect(state.queue[0].lastError).toContain("Recovered the earlier QuickBooks invoice without changing it");
  expect(state.links[0].quickbooksId).toBe("42"); expect(state.request).not.toHaveBeenCalled();
});
