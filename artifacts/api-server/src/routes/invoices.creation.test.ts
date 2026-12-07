import express from "express";
import request from "supertest";
import { beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ once: vi.fn(), legacyReplay: vi.fn(), consume: vi.fn(), queued: [] as unknown[], inserted: [] as any[], replayed: false, queueFailure: false }));
vi.mock("@workspace/db", () => {
  const invoicesTable = { id: "invoice.id" }, quickbooksSyncJobsTable = { name: "queue" };
  return { invoicesTable, quickbooksSyncJobsTable, jobCutoversTable: {}, auditEventsTable: {}, db: {} };
});
vi.mock("@workspace/api-zod", () => {
  const schema = { parse: (v: unknown) => v, safeParse: (v: unknown) => ({ success: true, data: v }) };
  return Object.fromEntries(["ListInvoicesResponse", "CreateInvoiceBody", "UpdateInvoiceParams", "UpdateInvoiceBody", "UpdateInvoiceResponse", "DeleteInvoiceParams"].map(name => [name, schema]));
});
vi.mock("../lib/creation-request", () => ({ createOnce: state.once }));
vi.mock("../lib/conversions", () => ({ nextDocumentNumber: async () => "I-TEST" }));
vi.mock("../lib/job-cutover", () => ({ lockedCutoverJob: async () => ({ id: "job-one", customerId: "customer-one" }) }));
vi.mock("../lib/job-cutover-invoices", () => ({ replayCutoverInvoice: state.legacyReplay, assertCutoverInvoiceCreate: vi.fn(), consumeCutoverInvoice: state.consume, presentCutoverInvoice: async (_tx: unknown, invoice: unknown) => invoice, cutoverInvoiceFingerprint: vi.fn(), updateCutoverInvoiceClaim: vi.fn(), assertCutoverInvoiceReadback: vi.fn() }));
vi.mock("../lib/quickbooks-queue", () => ({ queueQuickBooksReview: vi.fn(), quickBooksReviewRow: (entityType: string, localId: string, action: string, payload: unknown) => ({ entityType, localId, action, status: "pending_approval", payload }) }));
import { invoicesTable } from "@workspace/db";
import router from "./invoices";
const app = express(); app.use(express.json()); app.use((req: any, _res, next) => { req.auth = { userId: "owner-one" }; req.log = { warn: vi.fn(), error: vi.fn() }; next(); }); app.use(router);
const body = { requestKey: "fictional-invoice-request-one", jobId: "job-one", customerName: "Fictional customer", status: "Draft", lineItems: [{ id: "line-one", description: "Fictional work", quantity: 1, unitPrice: 37.25, category: "Labor" }] };
const tx = { insert: (table: unknown) => ({ values: (row: any) => table === invoicesTable ? { returning: async () => { state.inserted.push(row); return [row]; } } : { onConflictDoNothing: async () => { if (state.queueFailure) throw Error("Synthetic queue failure"); state.queued.push(row); } } }) };
beforeEach(() => {
  vi.clearAllMocks(); state.inserted = []; state.queued = []; state.replayed = false; state.queueFailure = false; state.legacyReplay.mockResolvedValue(null);
  state.once.mockImplementation(async options => ({ record: state.replayed ? state.inserted[0] : await options.create(tx), replayed: state.replayed, protected: true }));
});
it("registers the authenticated invoice creation and queues its exact record inside the same transaction callback", async () => {
  const result = await request(app).post("/invoices").send(body).expect(201);
  expect(state.once).toHaveBeenCalledWith(expect.objectContaining({ operation: "invoice.create", requestKey: body.requestKey, actorUserId: "owner-one", payload: expect.not.objectContaining({ requestKey: expect.anything() }) }));
  expect(state.inserted).toHaveLength(1); expect(state.inserted[0]).not.toHaveProperty("requestKey");
  expect(state.queued).toEqual([expect.objectContaining({ localId: result.body.id, status: "pending_approval", payload: expect.objectContaining({ id: result.body.id, total: 37.25 }) })]);
  state.replayed = true;
  const replay = await request(app).post("/invoices").send(body).expect(200);
  expect(replay.body.id).toBe(result.body.id); expect(replay.headers["idempotency-status"]).toBe("replayed"); expect(state.inserted).toHaveLength(1); expect(state.queued).toHaveLength(1);
});
it("propagates queue insertion failure out of the creation callback so the durable transaction cannot commit", async () => {
  state.queueFailure = true;
  await request(app).post("/invoices").send(body).expect(500);
  expect(state.queued).toHaveLength(0);
  expect(state.once).toHaveBeenCalledOnce();
});
it("keeps preexisting imported invoice replay and the original fingerprint shape without a new queue entry", async () => {
  state.legacyReplay.mockResolvedValue({ id: "legacy-imported", total: 37.25 });
  const replay = await request(app).post("/invoices").send({ ...body, expectedCutoverRevision: 8 }).expect(200);
  expect(replay.body.id).toBe("legacy-imported"); expect(state.inserted).toHaveLength(0); expect(state.queued).toHaveLength(0);
  expect(state.legacyReplay.mock.calls[0][3]).not.toHaveProperty("requestKey"); expect(state.consume).not.toHaveBeenCalled();
});
