import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { readFile, readdir } from "node:fs/promises";
import express from "express";
import cookieParser from "cookie-parser";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
const f = vi.hoisted(() => ({ engine: null as any, database: null as any, role: "owner", preview: null as string | null, provider: vi.fn(), query: vi.fn(), refund: {} as any, invoice: {} as any, afterRead: null as null | (() => Promise<void>), deleted: false }));
vi.mock("@workspace/db", async () => {
  const schema = await import("@workspace/db/schema"), require = createRequire(fileURLToPath(new URL("../../../../lib/db/package.json", import.meta.url)));
  const { PGlite } = require("@electric-sql/pglite"), { drizzle } = await import("drizzle-orm/pglite"); f.engine = new PGlite(); f.database = drizzle(f.engine, { schema });
  return { ...schema, db: f.database, withWorkspaceConnection: async (work: any) => work() };
});
vi.mock("@workspace/db/workspace", () => ({ workspaceEnvironment: () => ({ DEMO_MODE: "false", QUICKBOOKS_ENVIRONMENT: "sandbox" }), workspaceScopeKey: () => "refund-http" }));
vi.mock("../lib/auth", async original => ({ ...await original<any>(), getSession: async (cookie: string) => cookie === "fixture" ? ({ user: { id: "synthetic-owner", email: "owner@fixture.invalid", name: "Synthetic Owner", role: f.role }, session: { csrfToken: "csrf", previewRole: f.preview } }) : null }));
vi.mock("../lib/quickbooks", async original => ({ ...await original<any>(), qboRequest: f.provider, qboQuery: f.query }));
import { auditEventsTable, db, jobsTable, invoicesTable, quickbooksConnectionsTable as connections, quickbooksConflictsTable as conflicts, quickbooksEntityMappingsTable as mappings, quickbooksSettlementSourcesTable as sources, quickbooksSettlementVersionsTable as versions, quickbooksRefundReviewsTable as reviews, quickbooksSyncJobsTable as queue } from "@workspace/db";
import { requireAuth, enforceRoleAccess } from "../middlewares/auth";
import { SESSION_COOKIE } from "../lib/auth";
import router from "./quickbooks-customer-settlements";
import quickbooksRouter from "./quickbooks";
import invoicesRouter from "./invoices";
import { importCustomerSettlement } from "../lib/quickbooks-customer-settlements";
import { importInvoice, pollChanges, pollCustomerSettlementChanges } from "../lib/quickbooks-worker";
const app = express().use(express.json(), cookieParser(), (req, _res, next) => { req.log = { error: () => {} } as any; next(); }, requireAuth, enforceRoleAccess, router, quickbooksRouter, invoicesRouter);
const root = "/quickbooks/customer-settlements", connectionId = "a82fa5fa-3bfe-4de1-aea0-026087d05a90", jobId = "4c664eda-5f5e-4fc0-a9db-d3e3c4a73870", invoiceId = "41f5ba13-5e4a-470b-96d0-d18b3bc9d088", now = "2026-12-15T12:00:00Z";
const actor = (method: string, url: string) => (request(app) as any)[method](url).set("Cookie", `${SESSION_COOKIE}=fixture`).set("x-csrf-token", "csrf");
const read = () => db.select().from(invoicesTable).where(eq(invoicesTable.id, invoiceId)).then(rows => rows[0]);
const load = async () => (await actor("post", root + "/import-source").send({ connectionId, entityType: "RefundReceipt", providerId: "9001" }).expect(200)).body;
const draft = (amountCents = 5000) => ({ connectionId, invoiceId, amountCents, decision: "associate", reason: "Reviewed fictional refund source and exact invoice worksheet", requestKey: randomUUID() });
const preview = async (id: string, input: any) => (await actor("post", `${root}/${id}/review-preview`).send(input).expect(200)).body;
const save = async (id: string, input: any, value: any, status = 200) => actor("post", `${root}/${id}/reviews`).send({ ...input, fingerprint: value.fingerprint }).expect(status);
beforeAll(async () => {
  const directory = new URL("../../../../lib/db/migrations/", import.meta.url);
  for (const name of (await readdir(directory)).filter(name => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort()) for (const statement of (await readFile(new URL(name, directory), "utf8")).split("--> statement-breakpoint").filter(value => value.trim())) await f.engine.exec(statement);
}, 120000);
beforeEach(async () => {
  await f.engine.exec("TRUNCATE quickbooks_settlement_sources,quickbooks_settlement_versions,quickbooks_refund_reviews,quickbooks_connections,quickbooks_entity_mappings,quickbooks_sync_jobs,audit_events,jobs,quickbooks_conflicts CASCADE");
  f.role = "owner"; f.preview = null; f.afterRead = null; f.deleted = false;
  f.refund = { Id: "9001", SyncToken: "0", CustomerRef: { value: "9101" }, CurrencyRef: { value: "USD" }, TotalAmt: 50, TxnDate: "2026-12-15", DocNumber: "SYNTHETIC-RF50", DepositToAccountRef: { value: "35" }, MetaData: { LastUpdatedTime: now }, Line: [{ Id: "1", Amount: 50 }] };
  f.invoice = { Id: "8801", SyncToken: "1", CustomerRef: { value: "9101" }, CurrencyRef: { value: "USD" }, TotalAmt: 3190, Balance: 1590, Deposit: 1000, LinkedTxn: [{ TxnType: "Payment", TxnId: "8802" }, { TxnType: "Payment", TxnId: "8803" }], MetaData: { LastUpdatedTime: "2026-12-15T11:59:00Z" } };
  f.provider.mockReset().mockImplementation(async (url, options) => {
    if (options?.method && options.method !== "GET") throw Error("Provider writes forbidden");
    let value: any;
    if (url === "/refundreceipt/9001") { if (f.deleted) throw Error("Source unavailable"); value = { RefundReceipt: structuredClone(f.refund) }; const hook = f.afterRead; f.afterRead = null; await hook?.(); return value; }
    if (url === "/invoice/8801") return { Invoice: structuredClone(f.invoice) };
    if (url === "/payment/8802") return { Payment: { Id: "8802", CustomerRef: { value: "9101" }, CurrencyRef: { value: "USD" }, TotalAmt: 500, TxnDate: "2026-12-10", PaymentRefNum: "CASH500", Line: [{ Amount: 500, LinkedTxn: [{ TxnType: "Invoice", TxnId: "8801" }] }] } };
    if (url === "/payment/8803") return { Payment: { Id: "8803", CustomerRef: { value: "9101" }, CurrencyRef: { value: "USD" }, TotalAmt: 0, TxnDate: "2026-12-10", Line: [{ Amount: 100, LinkedTxn: [{ TxnType: "Invoice", TxnId: "8801" }] }, { Amount: 100, LinkedTxn: [{ TxnType: "CreditMemo", TxnId: "8810" }] }] } };
    if (url === "/creditmemo/8810") return { CreditMemo: { Id: "8810", SyncToken: "0", CustomerRef: { value: "9101" }, CurrencyRef: { value: "USD" }, TotalAmt: 100, Balance: 0, TxnDate: "2026-12-10", DocNumber: "CREDIT100" } };
    if (url === "/preferences") return { Preferences: { CurrencyPrefs: { MultiCurrencyEnabled: false } } };
    if (url === "/customer/9101") return { Customer: { Id: "9101", CurrencyRef: { value: "USD" } } };
    throw Error("Unexpected synthetic GET " + url);
  });
  f.query.mockReset().mockImplementation(async () => ({ QueryResponse: f.deleted ? {} : { RefundReceipt: [structuredClone(f.refund)] } }));
  await db.insert(connections).values({ id: connectionId, realmId: "777", environment: "sandbox", companyName: "Synthetic company", status: "connected", encryptedAccessToken: "synthetic", encryptedRefreshToken: "synthetic", accessTokenExpiresAt: "2099-01-01", refreshTokenExpiresAt: "2099-01-01", createdAt: now, updatedAt: now });
  await db.insert(jobsTable).values({ id: jobId, jobNumber: "J-RF", customerName: "Synthetic customer", flooringType: "Carpet", materialStatus: "Not Ordered", priorityLevel: "Low", riskLevel: "Low", status: "New Lead", createdAt: now, updatedAt: now });
  await db.insert(invoicesTable).values({ id: invoiceId, invoiceNumber: "INV-RF", jobId, customerName: "Synthetic customer", total: 3190, subtotal: 3000, taxAmount: 290, discountAmount: 100, depositAmount: 1000, paidAmount: 500, creditedAmount: 100, balanceAmount: 1590, status: "Partial", notes: "Original note", createdAt: now, updatedAt: now });
  await db.insert(mappings).values([{ id: randomUUID(), entityType: "invoice", localId: invoiceId, quickbooksId: "8801" }, { id: randomUUID(), entityType: "customer", localId: jobId, quickbooksId: "9101" }].map(row => ({ ...row, realmId: "777", environment: "sandbox", status: "linked", syncToken: "1", lastSyncedAt: now, createdAt: now, updatedAt: now })));
});
afterAll(async () => f.engine?.close());
it("preserves all recorded amounts on a legacy notes-only edit and rejects caller-supplied settlements", async () => {
  await db.update(invoicesTable).set({ refundedAmount: 50 }).where(eq(invoicesTable.id, invoiceId));
  const amounts = (row: Awaited<ReturnType<typeof read>>) => ({
    total: row.total, tax: row.taxAmount, discount: row.discountAmount, deposit: row.depositAmount,
    cash: row.paidAmount, credit: row.creditedAmount, refund: row.refundedAmount, balance: row.balanceAmount,
  });
  const before = await read();
  const response = await actor("patch", `/invoices/${invoiceId}`).send({ notes: "Only the owner note changed." }).expect(200);
  expect(response.body.editVersion).toMatch(/^[a-f0-9]{64}$/);
  const after = await read();
  expect(after.notes).toBe("Only the owner note changed.");
  expect(amounts(after)).toEqual(amounts(before));
  expect(await db.select().from(queue)).toEqual([]);
  await actor("patch", `/invoices/${invoiceId}`).send({ creditedAmount: 0, paidAmount: 0, refundedAmount: 0 }).expect(400);
  expect(amounts(await read())).toEqual(amounts(before));
  expect(f.provider).not.toHaveBeenCalled();
});
it.each([false, true])("imports a payment after normal Notes saves while retaining prior financial conflicts (%s)", async financialEdit => {
  const synchronizedAt = new Date(Date.now() - 300000).toISOString(), invoiceUrl = `/invoices/${invoiceId}`;
  const [company] = await db.select().from(connections);
  await db.update(invoicesTable).set({ updatedAt: synchronizedAt, paidAmount: 0, creditedAmount: 0, balanceAmount: 2190, status: "Sent" }).where(eq(invoicesTable.id, invoiceId));
  await db.update(mappings).set({ lastSyncedAt: synchronizedAt }).where(eq(mappings.localId, invoiceId));
  if (financialEdit) await actor("patch", invoiceUrl).send({ dueDate: "2027-01-30" }).expect(200);
  const first = await actor("patch", invoiceUrl).send({ notes: "First local accounting note" }).expect(200);
  const last = await actor("patch", invoiceUrl).send({ expectedEditVersion: first.body.editVersion, notes: "Verified local accounting note" }).expect(200);
  expect(last.body.editVersion).not.toBe(first.body.editVersion);
  const local = await read();
  expect(local).toMatchObject({ total: 3190, taxAmount: 290, discountAmount: 100, depositAmount: 1000, paidAmount: 0, creditedAmount: 0, balanceAmount: 2190 });
  expect(await db.select().from(queue)).toHaveLength(financialEdit ? 1 : 0);
  f.invoice = { ...f.invoice, Balance: 1690, SyncToken: "2", LinkedTxn: f.invoice.LinkedTxn.slice(0, 1),
    MetaData: { LastUpdatedTime: new Date(Date.parse(local.updatedAt) + 1000).toISOString() } };
  await importInvoice("8801", company);
  expect(await read()).toMatchObject({ notes: local.notes, total: 3190, taxAmount: 290, discountAmount: 100, depositAmount: 1000,
    paidAmount: financialEdit ? 0 : 500, creditedAmount: 0, refundedAmount: 0, balanceAmount: financialEdit ? 2190 : 1690 });
  expect(await db.select().from(conflicts)).toHaveLength(financialEdit ? 1 : 0);
});
it("enforces authentication and CSRF before any financial-source work", async () => {
  await request(app).get(root).expect(401); await request(app).post(root + "/import-source").set("Cookie", `${SESSION_COOKIE}=fixture`).send({}).expect(403); expect(f.provider).not.toHaveBeenCalled();
});
it.each(["sales", "operations", "installer"])("refuses every financial read/preview/review in effective role %s", async role => {
  f.role = role;
  for (const [method, url] of [["get", root], ["get", root + "/" + invoiceId], ["post", root + "/import-source"], ["post", root + "/" + invoiceId + "/review-preview"], ["post", root + "/" + invoiceId + "/reviews"], ["get", `/invoices/${invoiceId}/settlement-history`]]) await actor(method, url).send({}).expect(403);
  expect(f.provider).not.toHaveBeenCalled(); expect(await db.select().from(sources)).toEqual([]);
});
it.each(["owner", "sales", "operations", "installer"])("refuses financial register access while actual Owner previews %s", async role => { f.preview = role; await actor("get", root).expect(403); expect(f.provider).not.toHaveBeenCalled(); });
it("imports a standalone refund without changing invoice debt/cash/stock/queues, and replays idempotently", async () => {
  const before = await read(), first = await load(), second = await load();
  expect(first).toMatchObject({ entityType: "RefundReceipt", allocatedCents: 0, unallocatedCents: 5000, version: { customerId: "9101", currency: "USD", totalCents: 5000 } }); expect(second.id).toBe(first.id);
  expect(await read()).toEqual(before); expect(await db.select().from(versions)).toHaveLength(1); expect(await db.select().from(queue)).toEqual([]);
});
it("requires explicit normal review and records refund50 separately while native balance1590 and cash500/credit100 remain intact", async () => {
  const row = await load(), input = draft(), value = await preview(row.id, input); expect(value).toMatchObject({ invoiceGrossCashCents: 150000, creditedCents: 10000, sourceBalanceCents: 159000, nextRefundCents: 5000 });
  const response = await save(row.id, input, value); expect(response.body).toMatchObject({ reviewedBy: "synthetic-owner", amountCents: 5000, replayed: false, currentlyEffective: true });
  expect(await read()).toMatchObject({ total: 3190, paidAmount: 500, creditedAmount: 100, depositAmount: 1000, refundedAmount: 50, balanceAmount: 1590, notes: "Original note" });
  expect((await actor("get", `${root}/${row.id}`).expect(200)).body).toMatchObject({ allocatedCents: 5000, unallocatedCents: 0, reviewRequired: false });
  const calls = f.provider.mock.calls.length; await save(row.id, input, value); expect(f.provider.mock.calls.length).toBe(calls); expect(await db.select().from(reviews)).toHaveLength(1);
  await save(row.id, { ...input, amountCents: 4000 }, value, 409); await save(row.id, input, { ...value, fingerprint: "e".repeat(64) }, 409); expect((await read()).refundedAmount).toBe(50);
  await expect(f.engine.exec("update quickbooks_refund_reviews set amount_cents=1")).rejects.toThrow(/immutable/); await expect(f.engine.exec("delete from quickbooks_settlement_versions")).rejects.toThrow(/immutable/);
});
it("holds a stale source/review and preserves the original amount until explicitly reviewed again", async () => {
  const row = await load(), input = draft(), value = await preview(row.id, input); f.refund.TotalAmt = 60; f.refund.Line[0].Amount = 60; f.refund.SyncToken = "1";
  await save(row.id, input, value, 409); expect((await read()).refundedAmount).toBe(0); expect(await db.select().from(reviews)).toEqual([]); expect(await db.select().from(versions)).toHaveLength(2);
});
it("source edit/deletion retain confirmed history and never infer a bank reversal or reopen the invoice", async () => {
  const row = await load(), input = draft(); await save(row.id, input, await preview(row.id, input));
  f.refund.TotalAmt = 40; f.refund.Line[0].Amount = 40; f.refund.SyncToken = "1"; await load(); expect((await read()).refundedAmount).toBe(50); expect((await actor("get", `${root}/${row.id}`).expect(200)).body.reviewRequired).toBe(true);
  const corrected = draft(4000); await save(row.id, corrected, await preview(row.id, corrected)); expect(await read()).toMatchObject({ refundedAmount: 40, balanceAmount: 1590, paidAmount: 500, creditedAmount: 100 });
  f.deleted = true; const [company] = await db.select().from(connections); await importCustomerSettlement("RefundReceipt", "9001", company, { deleted: true, observation: "synthetic_cdc_delete" });
  expect(await read()).toMatchObject({ refundedAmount: 40, balanceAmount: 1590 }); const detail = (await actor("get", `${root}/${row.id}`).expect(200)).body; expect(detail).toMatchObject({ version: { status: "deleted" }, reviewRequired: true }); expect(detail.versions).toHaveLength(3);
});
it("ignores a delayed deletion when the exact provider record still exists", async () => { const row = await load(), [company] = await db.select().from(connections); await importCustomerSettlement("RefundReceipt", "9001", company, { deleted: true }); expect((await actor("get", `${root}/${row.id}`).expect(200)).body.version.status).toBe("recorded"); expect(await db.select().from(versions)).toHaveLength(1); });
it("a missing/malformed query response is not deletion evidence", async () => { await load(); f.query.mockResolvedValueOnce({}); const [company] = await db.select().from(connections); await expect(importCustomerSettlement("RefundReceipt", "9001", company, { deleted: true })).rejects.toThrow(/deletion lookup/); expect(await db.select().from(versions)).toHaveLength(1); });
it.each([{ CurrencyRef: { value: "CAD" } }, { CustomerRef: { value: "9999" } }])("refuses an invoice association for incompatible source %j", async change => { Object.assign(f.refund, change); const row = await load(); await actor("post", `${root}/${row.id}/review-preview`).send(draft()).expect(409); expect((await read()).refundedAmount).toBe(0); });
it("uses fresh single-currency customer evidence when HomeCurrency and transaction currency are omitted", async () => { delete f.refund.CurrencyRef; delete f.invoice.CurrencyRef; const row = await load(); expect(row.version.currency).toBe("USD"); const value = await preview(row.id, draft()); expect(value).toMatchObject({ invoiceGrossCashCents: 150000, sourceBalanceCents: 159000 }); expect(f.provider.mock.calls.some(([url]) => url === "/preferences")).toBe(true); expect(f.provider.mock.calls.some(([url]) => url === "/customer/9101")).toBe(true); });
it("disconnect/company replacement during source read cannot commit under a different company", async () => { const row = await load(); f.refund.SyncToken = "1"; f.afterRead = async () => { await db.update(connections).set({ id: randomUUID(), realmId: "888" }).where(eq(connections.id, connectionId)); }; await actor("post", root + "/import-source").send({ connectionId, entityType: "RefundReceipt", providerId: "9001" }).expect(409); expect(await db.select().from(versions)).toHaveLength(1); expect((await actor("get", `${root}/${row.id}`).expect(200)).body.realmId).toBe("777"); expect((await actor("get", root).expect(200)).body.rows).toEqual([]); });
it("protects legacy manually refunded invoices and refuses over-allocation before saving", async () => {
  const row = await load(); await actor("post", `${root}/${row.id}/review-preview`).send(draft(5001)).expect(409);
  await db.update(invoicesTable).set({ refundedAmount: 10 }).where(eq(invoicesTable.id, invoiceId)); await actor("post", `${root}/${row.id}/review-preview`).send(draft()).expect(409); expect((await read()).refundedAmount).toBe(10); expect(await db.select().from(reviews)).toEqual([]);
});
it("rejects changed financial evidence with the same version and ignores a delayed older version", async () => {
  const row = await load(); f.refund.TotalAmt = 45; f.refund.Line[0].Amount = 45;
  await actor("post", root + "/import-source").send({ connectionId, entityType: "RefundReceipt", providerId: "9001" }).expect(409); expect(await db.select().from(versions)).toHaveLength(1);
  f.refund.SyncToken = "2"; await load(); f.refund.TotalAmt = 50; f.refund.Line[0].Amount = 50; f.refund.SyncToken = "1"; await load();
  expect((await actor("get", `${root}/${row.id}`).expect(200)).body.version.totalCents).toBe(4500); expect(await db.select().from(versions)).toHaveLength(2);
});
it("does not convert failed reads into zero/deleted refunds, and missing refund account stays unreviewable", async () => {
  const row = await load(); f.provider.mockRejectedValueOnce(Error("Unavailable private transport detail"));
  const result = await actor("post", root + "/import-source").send({ connectionId, entityType: "RefundReceipt", providerId: "9001" }).expect(409); expect(JSON.stringify(result.body)).not.toContain("private transport"); expect(await db.select().from(versions)).toHaveLength(1);
  delete f.refund.DepositToAccountRef; f.refund.SyncToken = "1"; await load(); expect((await actor("get", `${root}/${row.id}`).expect(200)).body.version.status).toBe("needs_review"); await actor("post", `${root}/${row.id}/review-preview`).send(draft()).expect(409);
});
it("explicitly removes a held local association without inventing debt or reversing provider cash", async () => {
  const row = await load(), input = draft(); await save(row.id, input, await preview(row.id, input));
  f.refund.CustomerRef = { value: "9999" }; f.refund.CurrencyRef = { value: "CAD" }; f.refund.SyncToken = "1"; await load();
  expect((await actor("get", `${root}/${row.id}`).expect(200)).body.invoiceChoices).toEqual([expect.objectContaining({ id: invoiceId, previouslyAssociated: true })]);
  const revoke = { ...draft(0), decision: "revoke", reason: "The changed source no longer supports this local association" };
  await save(row.id, revoke, await preview(row.id, revoke)); expect(await read()).toMatchObject({ paidAmount: 500, creditedAmount: 100, refundedAmount: 0, balanceAmount: 1590 }); expect(await db.select().from(reviews)).toHaveLength(2);
});
it("persists standalone credit history without labeling it a cash refund or requiring an invoice association", async () => {
  const response = await actor("post", root + "/import-source").send({ connectionId, entityType: "CreditMemo", providerId: "8810" }).expect(200);
  expect(response.body).toMatchObject({ entityType: "CreditMemo", version: { totalCents: 10000 }, unallocatedCents: null }); await actor("post", `${root}/${response.body.id}/review-preview`).send(draft()).expect(409); expect(await read()).toMatchObject({ paidAmount: 500, creditedAmount: 100, refundedAmount: 0 });
});

it.each(["multicurrency", "unverified-customer"])("holds omitted invoice currency when single-currency proof is genuinely unavailable: %s", async condition => { delete f.invoice.CurrencyRef; delete f.refund.CurrencyRef; const original = f.provider.getMockImplementation()!; f.provider.mockImplementation(async (url, options) => url === "/preferences" && condition === "multicurrency" ? { Preferences: { CurrencyPrefs: { MultiCurrencyEnabled: true } } } : url === "/customer/9101" && condition === "unverified-customer" ? { Customer: { Id: "9101" } } : original(url, options)); const row = await load(); await actor("post", root + "/" + row.id + "/review-preview").send(draft()).expect(409); expect(await read()).toMatchObject({ refundedAmount: 0, paidAmount: 500, creditedAmount: 100, balanceAmount: 1590 }); });

let cdcClockSequence = 0;
const cdcCases = [
  ["top-level Fault", { CDCResponse: [{ QueryResponse: [{}] }], Fault: { Error: [{ code: "100" }] } }],
  ["CDC Fault", { CDCResponse: [{ QueryResponse: [{}], Fault: { Error: [{ code: "100" }] } }] }],
  ["Query Fault", { CDCResponse: [{ QueryResponse: [{ Fault: { Error: [{ code: "100" }] } }] }] }],
  ["mixed success/fault", { CDCResponse: [{ QueryResponse: [{ RefundReceipt: [{ Id: "9001" }] }, { Fault: { Error: [{ code: "100" }] } }] }] }],
  ["unrequested entity", { CDCResponse: [{ QueryResponse: [{ Invoice: [{ Id: "9001" }] }] }] }],
  ["known partial count", { CDCResponse: [{ QueryResponse: [{ RefundReceipt: [{ Id: "9001" }], maxResults: 1, totalCount: 2 }] }] }],
] as const;
it.each(cdcCases)("actual Owner HTTP read retains the refund checkpoint after %s", async (_label, envelope) => { const baseline = new Date(Date.now() - 15 * 60_000).toISOString(); await db.update(connections).set({ lastSettlementCdcAt: baseline }).where(eq(connections.id, connectionId)); const original = f.provider.getMockImplementation()!; f.provider.mockImplementation(async (url, options) => url.startsWith("/cdc?") ? envelope : original(url, options)); const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + ++cdcClockSequence * 6 * 60_000); let failure: unknown; try { await pollCustomerSettlementChanges(); } catch (error) { failure = error; } finally { clock.mockRestore(); } expect(f.provider.mock.calls.filter(([url]) => url.startsWith("/cdc?"))).toHaveLength(1); const readback = await actor("get", root).expect(200); expect(readback.body.coverageSince).toBe(baseline); expect(failure).toBeInstanceOf(Error); expect(await db.select().from(sources)).toEqual([]); });
it("actual Owner HTTP read sees checkpoint advancement for documented blank CDC only", async () => { const baseline = new Date(Date.now() - 15 * 60_000).toISOString(); await db.update(connections).set({ lastSettlementCdcAt: baseline }).where(eq(connections.id, connectionId)); const original = f.provider.getMockImplementation()!; f.provider.mockImplementation(async (url, options) => url.startsWith("/cdc?") ? { CDCResponse: [{ QueryResponse: [{}] }], time: "2026-12-15T12:00:00Z" } : original(url, options)); const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + ++cdcClockSequence * 6 * 60_000); try { await pollCustomerSettlementChanges(); } finally { clock.mockRestore(); } const readback = await actor("get", root).expect(200); expect(readback.body.coverageSince).not.toBe(baseline); expect(await db.select().from(sources)).toEqual([]); });

let invoiceCdcClockSequence = 0;
const invoiceCdcCases = [
 ["top-level Fault", { CDCResponse: [{ QueryResponse: [{}] }], Fault: { Error: [{ code: "100" }] } }],
 ["CDC Fault", { CDCResponse: [{ QueryResponse: [{}], Fault: { Error: [{ code: "100" }] } }] }],
 ["Query Fault", { CDCResponse: [{ QueryResponse: [{ Fault: { Error: [{ code: "100" }] } }] }] }],
 ["mixed success/fault", { CDCResponse: [{ QueryResponse: [{ Invoice: [{ Id: "8801" }] }, { Fault: { Error: [{ code: "100" }] } }] }] }],
 ["unrequested entity", { CDCResponse: [{ QueryResponse: [{ RefundReceipt: [{ Id: "9001" }] }] }] }],
 ["known partial count", { CDCResponse: [{ QueryResponse: [{ Invoice: [{ Id: "8801" }], maxResults: 1, totalCount: 2 }] }] }],
] as const;
it.each(invoiceCdcCases)("actual Owner status HTTP retains invoice/payment checkpoint and cash after %s", async (_label, envelope) => { const baseline = new Date(Date.now() - 15 * 60_000).toISOString(); await db.update(connections).set({ lastCdcAt: baseline }).where(eq(connections.id, connectionId)); const before = await read(), original = f.provider.getMockImplementation()!; f.provider.mockImplementation(async (url, options) => url.startsWith("/cdc?") ? envelope : original(url, options)); const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + ++invoiceCdcClockSequence * 6 * 60_000); let failure: unknown; try { await pollChanges(); } catch (error) { failure = error; } finally { clock.mockRestore(); } expect(f.provider.mock.calls.filter(([url]) => url.startsWith("/cdc?"))).toHaveLength(1); const status = await actor("get", "/quickbooks/status").expect(200); expect(status.body.connection.lastCdcAt).toBe(baseline); expect(failure).toBeInstanceOf(Error); expect(await read()).toEqual(before); });
it("actual Owner status HTTP accepts documented empty invoice/payment CDC", async () => { const baseline = new Date(Date.now() - 15 * 60_000).toISOString(); await db.update(connections).set({ lastCdcAt: baseline }).where(eq(connections.id, connectionId)); const original = f.provider.getMockImplementation()!; f.provider.mockImplementation(async (url, options) => url.startsWith("/cdc?") ? { CDCResponse: [{ QueryResponse: [{}] }], time: "2026-12-15T12:00:00Z" } : original(url, options)); const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + ++invoiceCdcClockSequence * 6 * 60_000); try { await pollChanges(); } finally { clock.mockRestore(); } expect((await actor("get", "/quickbooks/status").expect(200)).body.connection.lastCdcAt).not.toBe(baseline); });
