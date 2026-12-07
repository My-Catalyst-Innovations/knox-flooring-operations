import express from "express";
import request from "supertest";
import { beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ row: null as any, audits: [] as any[], auditFailure: false, queue: vi.fn() }));
vi.mock("@workspace/db", () => {
  const proposalsTable = { id: "proposal.id" }, auditEventsTable = { name: "audit" };
  const tx: any = {
    select: () => ({ from: () => ({ where: () => ({ for: async () => state.row ? [structuredClone(state.row)] : [] }) }) }),
    update: () => ({ set: (values: any) => ({ where: () => ({ returning: async () => { state.row = { ...state.row, ...values }; return [structuredClone(state.row)]; } }) }) }),
    insert: (table: any) => ({ values: (values: any) => {
      if (table === auditEventsTable) {
        if (state.auditFailure) throw new Error("Synthetic audit failure");
        state.audits.push(values); return Promise.resolve();
      }
      return { returning: async () => { state.row = { ...state.row, ...values }; return [structuredClone(state.row)]; } };
    } }),
  };
  return { proposalsTable, auditEventsTable, jobsTable: {}, jobMaterialsTable: {}, materialsTable: {}, invoicesTable: {},
    db: { transaction: async (action: any) => {
      const before = structuredClone(state.row), audits = state.audits.slice();
      try { return await action(tx); } catch (error) { state.row = before; state.audits = audits; throw error; }
    } },
  };
});
vi.mock("../lib/quickbooks-queue", () => ({ queueQuickBooksReview: state.queue }));
vi.mock("../lib/conversions", () => ({ convertProposal: vi.fn() }));
vi.mock("../lib/job-cutover", () => ({ jobCutoverMoneyKeys: [], jobMigrationCutover: vi.fn() }));
vi.mock("../lib/job-cutover-invoices", () => ({ presentCutoverInvoice: vi.fn() }));
vi.mock("../lib/estimate-service", () => ({ ensureCustomer: async () => "customer-1", validateCustomerLinks: vi.fn() }));
import router from "./proposals";

const app = express();
app.use(express.json());
app.use((req: any, _res, next) => { req.auth = { userId: req.get("x-test-actor") ?? "owner-a", role: "owner", actualRole: "owner", email: "owner@example.invalid", previewRole: null }; req.log = { warn: vi.fn(), error: vi.fn() }; next(); });
app.use(router);
app.use((error: any, _req: any, res: any, _next: any) => res.status(error.status ?? 500).json({ error: error.message }));
const line = { id: "line-1", productId: "product-1", name: "Fictional tile", unit: "box", quantity: 1, unitPrice: 80 };
beforeEach(() => {
  state.row = { id: "proposal-1", customerName: "Fictional customer", projectLocation: "Knoxville", flooringType: "Tile", roomList: [], lineItems: [line],
    totalSqFt: 100, scopeOfWork: "Practice installation", estimatedPrice: 800, expectedTimeline: "One day", materialAssumptions: "", exclusions: "", warrantyNote: "",
    depositType: "none", depositValue: 0, paymentTerms: "Net 30", status: "Draft", shareToken: "fictional-token", signature: "", revision: 4, createdAt: "2026-12-07T12:00:00Z" };
  state.audits = []; state.auditFailure = false; state.queue.mockReset();
});
it.each([undefined, 0, -1, 1.5])("rejects missing/invalid opened revision %s before any write or queue", async revision => {
  await request(app).patch("/proposals/proposal-1").send({ revision, status: "Sent" }).expect(428);
  expect(state.row.status).toBe("Draft"); expect(state.row.revision).toBe(4); expect(state.audits).toHaveLength(0); expect(state.queue).not.toHaveBeenCalled();
});
it.each([0, -1, null, "2"])("rejects invalid quantity %s on create and edit without changing saved data", async quantity => {
  const { id, revision, createdAt, signature, shareToken, ...input } = state.row;
  await request(app).post("/proposals").send({ ...input, lineItems: [{ ...line, quantity }] }).expect(400);
  await request(app).patch("/proposals/proposal-1").send({ revision: 4, lineItems: [{ ...line, quantity }] }).expect(400);
  expect(state.row.lineItems).toEqual([line]); expect(state.row.revision).toBe(4); expect(state.audits).toHaveLength(0); expect(state.queue).not.toHaveBeenCalled();
});
it("records the actor and exact before/after changes atomically, and rejects a competing stale line or status edit", async () => {
  const winner = await request(app).patch("/proposals/proposal-1").set("x-test-actor", "owner-a").send({ revision: 4, lineItems: [{ ...line, quantity: 2 }], status: "Sent" }).expect(200);
  expect(winner.body.revision).toBe(5);
  await request(app).patch("/proposals/proposal-1").set("x-test-actor", "owner-b").send({ revision: 4, lineItems: [line, { ...line, id: "line-2", unitPrice: 50 }], status: "Expired" }).expect(409);
  expect(state.row.lineItems[0].quantity).toBe(2); expect(state.row.status).toBe("Sent");
  expect(state.queue).toHaveBeenCalledOnce();
  expect(state.audits).toHaveLength(1);
  expect(state.audits[0]).toMatchObject({ actorUserId: "owner-a", action: "proposal.updated", entityId: "proposal-1", details: { beforeRevision: 4, afterRevision: 5, changes: { lineItems: { before: [line], after: [{ ...line, quantity: 2 }] }, status: { before: "Draft", after: "Sent" } } } });
  await request(app).patch("/proposals/proposal-1").set("x-test-actor", "owner-b").send({ revision: 5, lineItems: [{ ...line, quantity: 2 }, { ...line, id: "line-2", unitPrice: 50 }] }).expect(200);
  expect(state.row.lineItems.reduce((sum: number, item: any) => sum + item.quantity * item.unitPrice, 0)).toBe(210);
  expect(state.audits[1].actorUserId).toBe("owner-b");
});
it.each(["Accepted", "Declined"])("keeps %s proposals read-only", async status => {
  state.row.status = status;
  await request(app).patch("/proposals/proposal-1").send({ revision: 4, lineItems: [{ ...line, quantity: 2 }] }).expect(409);
  expect(state.row.lineItems).toEqual([line]); expect(state.audits).toHaveLength(0);
});
it("keeps snapshot pricing read-only even with a current revision", async () => {
  state.row.estimateSnapshot = { version: 1 };
  await request(app).patch("/proposals/proposal-1").send({ revision: 4, lineItems: [{ ...line, quantity: 2 }] }).expect(409);
  expect(state.row.lineItems).toEqual([line]); expect(state.queue).not.toHaveBeenCalled();
});
it("rolls back the edit and does not queue it if the audit cannot be saved", async () => {
  state.auditFailure = true;
  await request(app).patch("/proposals/proposal-1").send({ revision: 4, paymentTerms: "Net 15" }).expect(500);
  expect(state.row.paymentTerms).toBe("Net 30"); expect(state.row.revision).toBe(4); expect(state.queue).not.toHaveBeenCalled();
});
