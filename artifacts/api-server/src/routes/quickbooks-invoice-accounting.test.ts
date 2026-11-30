import express from "express";
import request from "supertest";
import { beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ company: null as any, source: null as any, queue: [] as any[], links: [] as any[], role: "owner", env: {} as Record<string, string>, process: vi.fn(), provider: vi.fn() }));
vi.mock("@workspace/db/workspace", () => ({ workspaceEnvironment: () => state.env }));
vi.mock("@workspace/db", async () => {
  const schema = await import("../../../../lib/db/src/schema/index");
  const { getTableName } = await import("drizzle-orm");
  const { PgDialect } = await import("drizzle-orm/pg-core");
  const dialect = new PgDialect();
  const db: any = {
    select: (selection: any) => ({ from: (table: any) => {
      let params: unknown[] = []; let sql = "";
      const rows = () => {
        switch (getTableName(table)) {
          case "invoices": return state.source && params.includes(state.source.id) ? [structuredClone(state.source)] : [];
          case "quickbooks_connections": return [state.company];
          case "quickbooks_sync_jobs": return state.queue.filter(row => !params.length || params.includes(row.id) || params.includes(row.localId)).filter(row => !sql.includes("not (") || row.entityType !== "invoice").map(row => ({ ...structuredClone(row), ...(selection ? { accountingReviewRequired: row.entityType === "invoice", invoiceNumber: state.source?.invoiceNumber, customerName: state.source?.customerName } : {}) }));
          case "quickbooks_entity_mappings": return state.links.filter(row => params.includes(row.entityType) && params.includes(row.localId)).map(row => selection ? { ...row, itemId: row.quickbooksId } : row);
          default: return [];
        }
      };
      const chain: any = { where: (condition: any) => { const query = dialect.sqlToQuery(condition); params = query.params; sql = query.sql; return chain; }, leftJoin: () => chain, orderBy: () => chain, limit: async () => rows(), for: async () => rows(), then: (resolve: any) => Promise.resolve(rows()).then(resolve) };
      return chain;
    } }),
    execute: async () => {},
    update: () => ({ set: (values: any) => ({ where: (condition: any) => ({ returning: async () => {
      const params = dialect.sqlToQuery(condition).params;
      const row = state.queue.find(row => params.includes(row.id) && params.includes(row.updatedAt));
      if (!row) return []; Object.assign(row, values); return [structuredClone(row)];
    } }) }) }),
  };
  db.transaction = (work: any) => work(db);
  return { ...schema, db };
});
vi.mock("../lib/auth", () => ({ audit: vi.fn() }));
vi.mock("../lib/quickbooks", () => ({ getConnection: async () => state.company, qboRequest: state.provider }));
vi.mock("../lib/job-cutover-invoices", () => ({ assertCutoverInvoiceSubmission: async () => undefined }));
vi.mock("../lib/quickbooks-projects", () => ({ verifiedProjectForJob: async () => undefined }));
vi.mock("../lib/quickbooks-worker", async (original) => ({ ...await original<any>(), processQuickBooksQueue: state.process }));
import router from "./quickbooks";
const app = express().use(express.json(), (req, _res, next) => {
  req.auth = { userId: "owner", actualRole: state.role, role: state.role, previewRole: null } as any;
  req.log = { error: vi.fn() } as any; next();
}, router);
beforeEach(() => {
  vi.clearAllMocks(); state.role = "owner";
  state.env = { DEMO_MODE: "false", QUICKBOOKS_ENVIRONMENT: "sandbox" };
  state.company = { id: "company", realmId: "123", environment: "sandbox", companyName: "Fictional test books", status: "connected" };
  state.source = { id: "invoice", jobId: "job", invoiceNumber: "INV-PLAIN-6", customerName: "Fictional customer", status: "Sent", issueDate: "2026-11-29", dueDate: "2026-12-10", updatedAt: "2026-11-30T12:00:00Z", notes: "", taxAmount: 0, discountAmount: 0, depositAmount: 0, paidAmount: 0, refundedAmount: 0, total: 96, balanceAmount: 96, lineItems: [{ id: "line", productId: "product", description: "Test LVP", category: "Materials", quantity: 2, unitPrice: 48 }] };
  state.queue = [{ id: "queued", entityType: "invoice", localId: "invoice", action: "create", status: "pending_approval", payload: {}, warnings: [], updatedAt: "2026-11-30T12:00:00Z" }];
  state.links = [{ entityType: "customer", localId: "job", quickbooksId: "8", realmId: "123", environment: "sandbox", status: "linked" }, { entityType: "item", localId: "product", quickbooksId: "9", realmId: "123", environment: "sandbox", status: "linked" }];
  state.provider.mockImplementation(async (path: string, init?: RequestInit) => {
    if (init?.method) throw new Error("Test forbids provider writes");
    if (path === "/preferences") return { Preferences: { CurrencyPrefs: { HomeCurrency: { value: "USD" } }, SalesFormsPrefs: { CustomTxnNumbers: true } } };
    if (path === "/customer/8") return { Customer: { Id: "8", DisplayName: "Fictional mapped customer", Active: true } };
    if (path === "/item/9") return { Item: { Id: "9", Name: "Test LVP", Type: "Inventory", Active: true } };
    throw new Error(`Unexpected fixture provider read: ${path}`);
  });
});
const path = "/quickbooks/queue/queued/accounting";

it("previews and explicitly approves a zero-adjustment invoice with human-readable mapped accounting", async () => {
  const metadata = await request(app).get(path).expect(200);
  expect(metadata.body).toMatchObject({ invoiceNumber: "INV-PLAIN-6", company: "Fictional test books", environment: "sandbox", tax: 0, discount: 0, deposit: 0, paid: 0 });
  const preview = await request(app).post(`${path}/preview`).send({ taxableLineIds: [] }).expect(200);
  expect(preview.body).toMatchObject({ total: 96, balance: 96, environment: "sandbox", evidence: { customer: { DisplayName: "Fictional mapped customer" } }, attempt: { document: { DocNumber: "INV-PLAIN-6", Line: [{ Description: "Test LVP", Amount: 96, SalesItemLineDetail: { ItemRef: { value: "9" }, Qty: 2, UnitPrice: 48 } }] } } });
  expect(state.queue[0].status).toBe("pending_approval"); expect(state.process).not.toHaveBeenCalled();
  await request(app).post(`${path}/approve`).send({ request: { taxableLineIds: [] }, fingerprint: preview.body.fingerprint }).expect(200);
  expect(state.queue[0].status).toBe("approved"); expect(state.process).toHaveBeenCalledOnce();
  expect(state.provider.mock.calls.every(([, init]) => !init?.method)).toBe(true);
});

it("keeps plain invoices out of generic batch approval", async () => {
  await request(app).post("/quickbooks/queue/approve").send({ ids: ["queued"] }).expect(200);
  expect(state.queue[0].status).toBe("pending_approval");
});

it("rejects stale previews and preserves owner, company, and mapping readiness checks", async () => {
  const preview = await request(app).post(`${path}/preview`).send({ taxableLineIds: [] }).expect(200);
  state.source.updatedAt = "2026-11-30T12:01:00Z";
  await request(app).post(`${path}/approve`).send({ request: { taxableLineIds: [] }, fingerprint: preview.body.fingerprint }).expect(409);
  expect(state.process).not.toHaveBeenCalled();
  state.role = "sales"; await request(app).get(path).expect(403); state.role = "owner";
  state.company.environment = "production"; await request(app).get(path).expect(409); state.company.environment = "sandbox";
  state.links = state.links.filter(row => row.entityType !== "customer");
  const missing = await request(app).post(`${path}/preview`).send({ taxableLineIds: [] }).expect(409);
  expect(missing.body.error).toMatch(/Customer mapping/); expect(state.queue[0].status).toBe("pending_approval");
});

it("returns scoped queue errors, status and linked provider destination without provider calls", async () => {
  state.queue[0].status = "failed"; state.queue[0].lastError = "Correct customer mapping";
  state.links.push({ entityType: "invoice", localId: "invoice", quickbooksId: "42", realmId: "123", environment: "sandbox", status: "linked", lastSyncedAt: "2026-11-30T12:02:00Z" });
  const result = await request(app).get("/quickbooks/invoices/invoice/accounting").expect(200);
  expect(result.body).toMatchObject({ invoiceNumber: "INV-PLAIN-6", enabled: true, providerUrl: "https://sandbox.qbo.intuit.com/app/invoice?txnId=42", queue: [{ id: "queued", status: "failed", lastError: "Correct customer mapping" }] });
  expect(state.provider).not.toHaveBeenCalled();
  await request(app).get("/quickbooks/invoices/missing/accounting").expect(404);
  state.role = "sales"; await request(app).get("/quickbooks/invoices/invoice/accounting").expect(403);
});
