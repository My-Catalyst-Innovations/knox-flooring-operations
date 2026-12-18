import express from "express";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  engine: null as any, database: null as any,
  remote: [] as any[], posts: [] as any[], queries: [] as string[], countryReads: 0,
  preflight: [] as (() => void)[], pausePreferences: false, audits: vi.fn(), errors: vi.fn(),
  deferred: [] as (()=>void)[],
  existingReadsUntilHold: 0,
  reply: "success", customNumbers: true, request: vi.fn(), query: vi.fn(),
}));
vi.mock("@workspace/db", async () => {
  const schema = await import("@workspace/db/schema");
  if (!fixture.engine) {
    const require = createRequire(fileURLToPath(new URL("../../../../lib/db/package.json", import.meta.url)));
    const nativeUrl = process.env.QBO_INVOICE_RECOVERY_TEST_DATABASE_URL;
    if (nativeUrl) {
      const url = new URL(nativeUrl);
      if (url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || !/^\/qbo_invoice_recovery_[a-f0-9]{32}$/.test(url.pathname)) throw new Error("Disposable native recovery database boundary refused");
      const { Pool } = require("pg");
      const { drizzle } = await import("drizzle-orm/node-postgres");
      const pool = new Pool({ connectionString: nativeUrl });
      fixture.engine = { exec: (sql: string) => pool.query(sql), close: () => pool.end() };
      fixture.database = drizzle(pool, { schema });
    } else {
      const { PGlite } = require("@electric-sql/pglite");
      const { drizzle } = await import("drizzle-orm/pglite");
      fixture.engine = new PGlite();
      fixture.database = drizzle(fixture.engine, { schema });
    }
  }
  return { ...schema, db: fixture.database, withWorkspaceConnection: async (_workspace: unknown, work: () => unknown) => work() };
});
vi.mock("@workspace/db/workspace", () => ({ workspaceEnvironment: () => ({ QUICKBOOKS_ENVIRONMENT: "sandbox", DEMO_MODE: "false" }), workspaceScopeKey: () => "recovery-fixture" }));
vi.mock("./auth", () => ({ audit: fixture.audits, getSession: vi.fn(), SESSION_COOKIE: "test-session" }));
vi.mock("./logger", () => ({ logger: { error: fixture.errors } }));
vi.mock("./quickbooks-projects", () => ({ verifiedProjectForJob: async () => undefined, projectsCapability: async () => ({ available: false }) }));
vi.mock("./quickbooks", async original => ({ ...await original<any>(), qboRequest: fixture.request, qboQuery: fixture.query }));

import { db, jobsTable, invoicesTable, quickbooksConnectionsTable as companies, quickbooksConflictsTable as conflicts, quickbooksEntityMappingsTable as mappings, quickbooksSyncJobsTable as queue } from "@workspace/db";
import { processQuickBooksQueue } from "./quickbooks-worker";
import { invoiceCreateRecord, invoiceCreateStateRecord, invoiceRetryDispositionRecord, prepareQuickBooksInvoiceCreate } from "./quickbooks-invoice-create";
import { quickBooksInvoiceLines } from "./quickbooks-invoice";
import { QuickBooksRequestError } from "./quickbooks";
import { genericExportRecord, prepareGenericExport } from "./quickbooks-generic-export";
import quickbooksRouter from "../routes/quickbooks";

const app = express().use(express.json(), (req, _res, next) => {
  req.auth = { userId: "owner", email: "owner@fixture.invalid", name: "Fictional Owner", role: "owner", actualRole: "owner", previewRole: null, csrfToken: "fixture" };
  req.log = { error: vi.fn() } as any;
  next();
}, quickbooksRouter);
const now = "2026-12-11T12:00:00.000Z";
let source: typeof invoicesTable.$inferSelect;
let jobId: string;
let queueId: string;
const row = async () => (await db.select().from(queue).where(eq(queue.id, queueId)))[0];
const invoiceLinks = () => db.select().from(mappings).where(eq(mappings.entityType, "invoice"));
async function retry() {
  const saved = await row();
  if (saved.nextAttemptAt && Date.parse(saved.nextAttemptAt) > Date.now()) vi.setSystemTime(new Date(Date.parse(saved.nextAttemptAt) + 1));
  const body = saved.payload[invoiceRetryDispositionRecord] === "corrected_validation" ? { confirmCorrection: true } : {};
  await request(app).post(`/quickbooks/queue/${queueId}/retry`).send(body).expect(200);
  await vi.waitFor(async () => expect((await row()).status).toMatch(/^(completed|failed)$/));
}
async function heldRetry() {
  const saved = await row();
  expect(saved.payload[invoiceRetryDispositionRecord]).toBe("hold");
  await request(app).post(`/quickbooks/queue/${queueId}/retry`).send({}).expect(409);
  expect((await row()).attempts).toBe(saved.attempts);
}
async function frozenAttempt(state: unknown = "unconfirmed") {
  const attempt = prepareQuickBooksInvoiceCreate({ realmId: "99999", environment: "sandbox" }, source.id, {
    CustomerRef: { value: "21" }, DocNumber: source.invoiceNumber, TxnDate: source.issueDate, DueDate: source.dueDate,
    PrivateNote: source.notes,
    Line: quickBooksInvoiceLines(source, new Map(), new Map([["Labor", "7"]])),
  });
  await db.update(queue).set({ payload: { [invoiceCreateRecord]: attempt, ...(state === null ? {} : { [invoiceCreateStateRecord]: state }) } }).where(eq(queue.id, queueId));
  return attempt;
}
beforeAll(async () => {
  const dir = new URL("../../../../lib/db/migrations/", import.meta.url);
  for (const name of (await readdir(dir)).filter(n => /^\d{4}_[a-z0-9_]+\.sql$/.test(n)).sort()) {
    const sql = await readFile(new URL(name, dir), "utf8");
    for (const statement of sql.split("--> statement-breakpoint").map(s => s.trim()).filter(Boolean)) await fixture.engine.exec(statement);
  }
}, 120_000);
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(now);
  await fixture.engine.exec("TRUNCATE quickbooks_conflicts,quickbooks_sync_jobs,quickbooks_entity_mappings,quickbooks_connections,invoices,jobs CASCADE");
  fixture.remote = []; fixture.posts = []; fixture.queries = []; fixture.countryReads = 0; fixture.reply = "success"; fixture.customNumbers = true;
  fixture.preflight = []; fixture.pausePreferences = false; fixture.audits.mockClear(); fixture.errors.mockClear();
  fixture.deferred=[];
  fixture.existingReadsUntilHold=0;
  jobId = randomUUID(); queueId = randomUUID();
  await db.insert(companies).values({ id: "company-a", realmId: "99999", environment: "sandbox", companyName: "Fictional only", encryptedAccessToken: "not-real", encryptedRefreshToken: "not-real", accessTokenExpiresAt: "2099-01-01", refreshTokenExpiresAt: "2099-01-01", status: "connected", createdAt: now, updatedAt: now });
  await db.insert(jobsTable).values({ id: jobId, jobNumber: "J-RECOVERY", customerName: "Fictional only", flooringType: "Tile", materialStatus: "Not Ordered", priorityLevel: "Low", riskLevel: "Low", status: "Approved", createdAt: now, updatedAt: now });
  [source] = await db.insert(invoicesTable).values({ id: randomUUID(), invoiceNumber: "INV-RECOVERY", jobId, jobNumber: "J-RECOVERY", customerName: "Fictional only", status: "Sent", issueDate: "2026-12-11", dueDate: "2027-01-10", total: 100, balanceAmount: 100, lineItems: [{ id: "labor", description: "Fictional labor", category: "Labor", quantity: 1, unitPrice: 100 }], notes: "Original approved note", createdAt: now, updatedAt: now }).returning();
  await db.insert(mappings).values([{ id: randomUUID(), entityType: "customer", localId: jobId, quickbooksId: "21", realmId: "99999", environment: "sandbox", status: "linked", createdAt: now, updatedAt: now }, { id: randomUUID(), entityType: "invoice-service", localId: JSON.stringify(["sandbox", "99999", "Labor"]), quickbooksId: "7", realmId: "99999", environment: "sandbox", status: "linked", createdAt: now, updatedAt: now }]);
  await db.insert(queue).values({ id: queueId, idempotencyKey: randomUUID(), entityType: "invoice", localId: source.id, action: "create", status: "approved", attempts: 0, payload: {}, approvedBy: "owner", approvedAt: now, nextAttemptAt: now, createdAt: now, updatedAt: now });
  fixture.query.mockReset().mockImplementation(async (statement, id) => { expect(id).toBe("company-a"); fixture.queries.push(statement); return { QueryResponse: { Invoice: structuredClone(fixture.remote) } }; });
  fixture.request.mockReset().mockImplementation(async (path, init, id) => {
    expect(id).toBe("company-a");
    if (path === "/preferences") {
      if (fixture.pausePreferences) await new Promise<void>(resolve => fixture.preflight.push(resolve));
      return { Preferences: { SalesFormsPrefs: { CustomTxnNumbers: fixture.customNumbers }, CurrencyPrefs: {HomeCurrency:{value:"USD"},MultiCurrencyEnabled:false} } };
    }
    if (path === "/customer/21") return { Customer: {Id:"21",Active:true,DisplayName:"Fictional only",CurrencyRef:{value:"USD"}} };
    if (path === "/companyinfo/99999") { fixture.countryReads++; return { CompanyInfo: { Country: "US" } }; }
    if (path === "/invoice/8001") {
      const response={Invoice:structuredClone(fixture.remote.find(invoice=>invoice.Id==="8001"))};
      if(fixture.existingReadsUntilHold>0&&--fixture.existingReadsUntilHold===0)
        return new Promise(resolve=>fixture.deferred.push(()=>resolve(response)));
      return response;
    }
    if ((path.startsWith("/invoice?") || path === "/invoice") && init?.method === "POST") {
      const document = JSON.parse(String(init.body));
      expect((await db.select().from(queue)).some(entry => entry.payload[invoiceCreateStateRecord] === "unconfirmed" &&
        (document.Id === "8001" || isDeepStrictEqual((entry.payload[invoiceCreateRecord] as any)?.document, document)))).toBe(true);
      fixture.posts.push({ path, document });
      if (fixture.reply === "stale") throw new QuickBooksRequestError("Synthetic stale object", 400, "ValidationFault", "5010");
      if (fixture.reply === "late_stale") return new Promise((_resolve,reject)=>fixture.deferred.push(()=>reject(new QuickBooksRequestError("Synthetic stale object",400,"ValidationFault","5010"))));
      if (fixture.reply === "validation") throw new QuickBooksRequestError("Synthetic invalid amount", 400, "ValidationFault", "2140");
      const remote = { ...document, Id: "8001", SyncToken: document.Id ? String(Number(document.SyncToken)+1) : "0", TotalAmt: 100, Balance: 100 };
      if (document.Id === "8001") fixture.remote = [remote]; else fixture.remote.push(remote);
      if(fixture.reply==="late_success")return new Promise(resolve=>fixture.deferred.push(()=>resolve({Invoice:remote})));
      if (fixture.reply === "hold") return new Promise(() => {});
      if (fixture.reply === "lost") throw new Error("network reply lost after provider accepted");
      return { Invoice: remote };
    }
    throw new Error(`Unexpected synthetic provider request: ${path}`);
  });
});
afterEach(() => { vi.useRealTimers(); });
afterAll(async () => { await fixture.engine.close(); });

describe("ordinary invoice worker interrupted-send recovery", () => {
  it("persists the uncertain boundary before send and recovers a lost accepted reply without another POST", async () => {
    fixture.reply = "lost";
    await processQuickBooksQueue();
    const failed = await row();
    expect(failed.payload[invoiceRetryDispositionRecord]).toBe("reconcile");
    await request(app).post(`/quickbooks/queue/${queueId}/retry`).send({}).expect(409);
    expect((await row()).nextAttemptAt).toBe(failed.nextAttemptAt);
    expect(failed.status).toBe("retry"); expect(fixture.posts).toHaveLength(1); expect(await invoiceLinks()).toHaveLength(0);
    const saved = structuredClone(failed.payload[invoiceCreateRecord]);
    await retry();
    expect((await row()).status).toBe("completed");
    expect((await row()).payload[invoiceCreateRecord]).toEqual(saved);
    expect(await invoiceLinks()).toMatchObject([{ quickbooksId: "8001", realmId: "99999" }]);
    expect(fixture.posts).toHaveLength(1);
    expect(fixture.remote).toHaveLength(1);
    expect(fixture.countryReads).toBe(0);
    expect(fixture.posts[0].document.Line[0].SalesItemLineDetail).not.toHaveProperty("TaxCodeRef");
  });

  it("recovers a stale processing invoice after a fresh worker module and accepts the ordinary HTTP Retry control", async () => {
    fixture.reply = "hold";
    void processQuickBooksQueue();
    await vi.waitFor(() => expect(fixture.posts).toHaveLength(1));
    const before = await row(); expect(before.status).toBe("processing");
    const frozen = structuredClone(before.payload[invoiceCreateRecord]);
    vi.setSystemTime(new Date(Date.parse(now) + 125_000));
    vi.resetModules();
    const restarted = await import("./quickbooks-worker");
    await restarted.processQuickBooksQueue();
    expect((await row()).status).toBe("failed");
    expect((await row()).lastError).toContain("Retry to check for the original invoice");
    await retry();
    expect((await row()).status).toBe("completed");
    expect((await row()).payload[invoiceCreateRecord]).toEqual(frozen);
    expect(fixture.posts).toHaveLength(1); expect(fixture.remote).toHaveLength(1);
    expect(await invoiceLinks()).toHaveLength(1);
  });

  it("does not steal a fresh active processing invoice", async () => {
    await db.update(queue).set({ status: "processing", startedAt: now }).where(eq(queue.id, queueId));
    await processQuickBooksQueue();
    expect((await row()).status).toBe("processing"); expect(fixture.request).not.toHaveBeenCalled();
  });

  it("keeps a stale known-never-submitted approval retryable and posts its saved document once", async () => {
    const original = await frozenAttempt("prepared");
    await db.update(queue).set({ status: "processing", startedAt: "2026-12-11T11:55:00.000Z" }).where(eq(queue.id, queueId));
    await processQuickBooksQueue();
    expect((await row()).status).toBe("failed"); expect((await row()).payload[invoiceCreateStateRecord]).toBe("prepared");
    expect((await row()).lastError).toContain("stopped before submission");
    await retry();
    expect((await row()).status).toBe("completed"); expect(fixture.posts).toHaveLength(1);
    expect((await row()).payload[invoiceCreateRecord]).toEqual(original); expect(fixture.remote).toHaveLength(1);
  });

  it("allows at most one POST when an old preflight resumes against a new retry claim", async () => {
    fixture.pausePreferences = true;
    const originalWorker = processQuickBooksQueue();
    await vi.waitFor(() => expect(fixture.preflight).toHaveLength(1));
    expect((await row()).payload[invoiceCreateStateRecord]).toBe("prepared");
    vi.setSystemTime(new Date(Date.parse(now) + 125_000));
    await processQuickBooksQueue(); expect((await row()).status).toBe("failed");
    await request(app).post(`/quickbooks/queue/${queueId}/retry`).send({}).expect(200);
    await vi.waitFor(() => expect(fixture.preflight).toHaveLength(2));
    fixture.pausePreferences = false; fixture.preflight.splice(0).forEach(resume => resume());
    await originalWorker;
    await vi.waitFor(() => expect(fixture.audits.mock.calls.length + fixture.errors.mock.calls.length).toBe(2));
    expect(fixture.posts).toHaveLength(1); expect(fixture.remote).toHaveLength(1); expect(await invoiceLinks()).toHaveLength(1);
    expect((await row()).status).toBe("completed"); expect(fixture.posts).toHaveLength(1);
  });

  it("recovers the existing generic queue API's default upsert create after a lost accepted reply", async () => {
    await db.delete(queue).where(eq(queue.id, queueId));
    await request(app).post("/quickbooks/queue").send({ entityType: "invoice", localId: source.id, payload: { [invoiceCreateStateRecord]: "prepared" } }).expect(400);
    await request(app).post("/quickbooks/queue").send({ entityType: "invoice", localId: source.id, payload: { [invoiceRetryDispositionRecord]: "reconcile" } }).expect(400);
    const queued = await request(app).post("/quickbooks/queue").send({ entityType: "invoice", localId: source.id, payload: {} }).expect(201);
    queueId = queued.body.id; expect(queued.body.action).toBe("upsert");
    fixture.reply = "lost";
    await request(app).post("/quickbooks/queue/approve").send({ ids: [queueId] }).expect(200);
    await vi.waitFor(async () => expect((await row()).status).toBe("retry"));
    expect(fixture.posts).toHaveLength(1); expect(await invoiceLinks()).toHaveLength(0);
    await retry(); expect((await row()).status).toBe("completed");
    expect(fixture.posts).toHaveLength(1); expect(await invoiceLinks()).toHaveLength(1);
  });

  it("discovers a persisted accepted create as failed and exposes supported retry after restart", async () => {
    const original = await frozenAttempt(null);
    fixture.remote = [{ ...original.document, Id: "8001", SyncToken: "0", TotalAmt: 100, Balance: 100 }];
    await db.update(queue).set({ status: "processing", attempts: 1, startedAt: "2026-12-11T11:55:00.000Z" }).where(eq(queue.id, queueId));
    await processQuickBooksQueue();
    expect((await row()).status).toBe("failed");
    await retry(); expect((await row()).status).toBe("completed");
    expect(await invoiceLinks()).toHaveLength(1); expect(fixture.posts).toHaveLength(0);
    expect((await row()).payload[invoiceCreateRecord]).toEqual(original);
  });

  it("allows only one provider write under competing worker claims", async () => {
    await Promise.all([processQuickBooksQueue(), processQuickBooksQueue()]);
    expect(fixture.posts).toHaveLength(1); expect(await invoiceLinks()).toHaveLength(1);
    expect((await row()).status).toBe("completed"); expect((await row()).attempts).toBe(1);
  });

  it("reconciles an uncertain attempt concurrently without duplicating a mapping or invoice", async () => {
    const frozen = await frozenAttempt(); fixture.remote = [{ ...frozen.document, Id: "8001", SyncToken: "0", TotalAmt: 100, Balance: 100 }];
    await db.update(queue).set({ status: "retry" }).where(eq(queue.id, queueId));
    await Promise.all([processQuickBooksQueue(), processQuickBooksQueue()]);
    expect((await row()).status).toBe("completed"); expect(await invoiceLinks()).toHaveLength(1); expect(fixture.posts).toHaveLength(0);
  });

  it("does not post two creates when distinct approved queue rows target one invoice", async () => {
    await db.insert(queue).values({ id: randomUUID(), idempotencyKey: randomUUID(), entityType: "invoice", localId: source.id, action: "create", status: "approved", attempts: 0, payload: {}, approvedBy: "owner", approvedAt: now, nextAttemptAt: now, createdAt: now, updatedAt: now });
    await Promise.all([processQuickBooksQueue(), processQuickBooksQueue()]);
    expect(fixture.posts).toHaveLength(1); expect(fixture.remote).toHaveLength(1); expect(await invoiceLinks()).toHaveLength(1);
    expect((await db.select().from(queue)).filter(entry => entry.payload[invoiceCreateRecord])).toHaveLength(1);
  });

  it("refuses to repeat an uncertain create when the provider lookup is empty", async () => {
    const original = await frozenAttempt(); await processQuickBooksQueue();
    expect((await row()).status).toBe("failed"); expect((await row()).lastError).toContain("unconfirmed result");
    expect((await row()).payload[invoiceCreateRecord]).toEqual(original);
    expect(fixture.request).not.toHaveBeenCalled(); expect(fixture.queries).toHaveLength(1); expect(await invoiceLinks()).toHaveLength(0);
  });

  it("treats a legacy immutable attempt without send-state as read-only recovery", async () => {
    const original = await frozenAttempt(null); await processQuickBooksQueue();
    expect((await row()).status).toBe("failed"); expect(fixture.request).not.toHaveBeenCalled();
    expect((await row()).payload[invoiceCreateRecord]).toEqual(original);
  });

  it.each([{}, { requestId: "bad", document: {} }, { unexpected: true }])("fails safely for a stale row without a valid frozen attempt: %j", async attempt => {
    await db.update(queue).set({ status: "processing", startedAt: "2026-12-11T11:55:00.000Z", payload: { [invoiceCreateRecord]: attempt } }).where(eq(queue.id, queueId));
    await processQuickBooksQueue(); expect((await row()).status).toBe("failed");
    await heldRetry(); expect((await row()).status).toBe("failed");
    expect((await row()).lastError).toContain("no verified original create attempt"); expect(fixture.request).not.toHaveBeenCalled(); expect(fixture.queries).toHaveLength(0);
  });

  it("preserves a later source edit while reconciling only the frozen accepted invoice", async () => {
    const original = await frozenAttempt(); fixture.remote = [{ ...original.document, Id: "8001", SyncToken: "0", TotalAmt: 100, Balance: 100 }];
    await db.update(invoicesTable).set({ notes: "Later unapproved note", updatedAt: "2026-12-11T12:00:01.000Z" }).where(eq(invoicesTable.id, source.id));
    await processQuickBooksQueue();
    expect((await row()).status).toBe("failed"); expect((await row()).lastError).toContain("Recovered the original QuickBooks invoice link");
    expect((await db.select().from(invoicesTable).where(eq(invoicesTable.id, source.id)))[0].notes).toBe("Later unapproved note");
    expect(await invoiceLinks()).toHaveLength(1); expect(fixture.request).not.toHaveBeenCalled();
  });

  it("does not reconcile a different company against the saved approval", async () => {
    await frozenAttempt(); await db.update(companies).set({ realmId: "88888" }).where(eq(companies.id, "company-a"));
    await processQuickBooksQueue(); expect((await row()).status).toBe("failed");
    expect(fixture.request).not.toHaveBeenCalled(); expect(fixture.queries).toHaveLength(0); expect(await invoiceLinks()).toHaveLength(0);
  });

  it("rejects a same-number provider record with different approved details", async () => {
    const original = await frozenAttempt(); fixture.remote = [{ ...original.document, Id: "8001", SyncToken: "0", TotalAmt: 101, Balance: 101 }];
    await processQuickBooksQueue(); expect((await row()).status).toBe("failed");
    expect((await row()).lastError).toContain("already has an invoice"); expect(await invoiceLinks()).toHaveLength(0); expect(fixture.request).not.toHaveBeenCalled();
  });

  it("retains safe retry for a known pre-send preference rejection", async () => {
    fixture.customNumbers = false; await processQuickBooksQueue();
    expect((await row()).status).toBe("failed"); expect((await row()).payload[invoiceCreateStateRecord]).toBe("prepared"); expect(fixture.posts).toHaveLength(0);
    fixture.customNumbers = true; await retry();
    expect((await row()).status).toBe("completed"); expect(fixture.posts).toHaveLength(1);
  });

  it("clears the held attempt only after a definitive provider validation rejection", async () => {
    fixture.reply = "validation"; await processQuickBooksQueue();
    expect((await row()).status).toBe("failed");
    expect((await row()).payload).not.toHaveProperty(invoiceCreateRecord);
    expect((await row()).payload).not.toHaveProperty(invoiceCreateStateRecord);
    expect((await row()).payload[invoiceRetryDispositionRecord]).toBe("corrected_validation");
    await request(app).post(`/quickbooks/queue/${queueId}/retry`).send({}).expect(409);
    expect(fixture.remote).toHaveLength(0);
    fixture.reply = "success"; await retry();
    expect((await row()).status).toBe("completed"); expect(fixture.posts).toHaveLength(2); expect(fixture.remote).toHaveLength(1);
  });

  it("refuses a malformed durable recovery state without querying or sending", async () => {
    await frozenAttempt({ mode: "send-again" }); await processQuickBooksQueue();
    expect((await row()).status).toBe("failed"); expect((await row()).lastError).toContain("recovery state is invalid");
    expect(fixture.queries).toHaveLength(0); expect(fixture.request).not.toHaveBeenCalled();
  });

  it("does not repeat an interrupted invoice update without an immutable create attempt", async () => {
    await db.update(queue).set({ action: "update", status: "processing", startedAt: "2026-12-11T11:55:00.000Z" }).where(eq(queue.id, queueId));
    await processQuickBooksQueue(); await heldRetry();
    expect((await row()).status).toBe("failed"); expect((await row()).lastError).toContain("no verified original create attempt"); expect(fixture.request).not.toHaveBeenCalled();
  });

  it("requires manual existing-invoice review after an actual linked update loses its reply", async () => {
    await db.insert(mappings).values({ id: randomUUID(), entityType: "invoice", localId: source.id, quickbooksId: "8001", realmId: "99999", environment: "sandbox", status: "linked", createdAt: now, updatedAt: now });
    await db.update(queue).set({ action: "update" }).where(eq(queue.id, queueId));
    fixture.reply = "lost"; await processQuickBooksQueue();
    expect((await row()).status).toBe("failed"); expect(fixture.posts).toHaveLength(1); expect(fixture.remote).toHaveLength(1);
    expect((await row()).payload).not.toHaveProperty(invoiceCreateRecord);
    expect((await row()).payload[invoiceCreateStateRecord]).toBe("unconfirmed");
    await heldRetry();
    expect((await row()).status).toBe("failed"); expect(fixture.posts).toHaveLength(1); expect(fixture.queries).toHaveLength(0);
  });
  it("retains the exact stale-token conflict and blocks another update", async () => {
    await db.insert(mappings).values({ id: "mapping-conflict", entityType: "invoice", localId: source.id, quickbooksId: "8001", syncToken: "0", realmId: "99999", environment: "sandbox", status: "linked", createdAt: now, updatedAt: now });
    await db.update(queue).set({ action: "update" }).where(eq(queue.id, queueId));
    const remote = { Id: "8001", SyncToken: "1", TotalAmt: 101, CustomerRef: {value: "21"} };
    fixture.remote = [remote];
    fixture.reply = "stale";
    await processQuickBooksQueue();
    expect((await row()).status).toBe("failed"); await heldRetry();
    expect(fixture.posts).toHaveLength(1);
    expect((await db.select().from(conflicts))).toMatchObject([{status:"open",localSnapshot:{id:source.id,total:100},quickbooksSnapshot:{...remote,_worksConflictScope:{connectionId:"company-a",realmId:"99999",environment:"sandbox",mappingId:"mapping-conflict"}}}]);
    expect(await invoiceLinks()).toMatchObject([{quickbooksId:"8001",syncToken:"0"}]);
    expect(fixture.remote).toEqual([remote]);
    expect(fixture.audits).toHaveBeenCalledWith("quickbooks.invoice_update_conflict",expect.anything(),expect.anything());
  });

  it("does not repeat a legacy interrupted update lacking an immutable send boundary", async () => {
    await db.insert(mappings).values({ id: randomUUID(), entityType: "invoice", localId: source.id, quickbooksId: "8001", realmId: "99999", environment: "sandbox", status: "linked", createdAt: now, updatedAt: now });
    await db.update(queue).set({ action: "update", status:"retry", attempts:1 }).where(eq(queue.id,queueId));
    await processQuickBooksQueue();
    expect((await row()).status).toBe("failed"); await heldRetry();
    expect(fixture.posts).toHaveLength(0);
  });

  it("keeps the newer recovered mapping and queue result when an old create response finally arrives", async()=>{
    fixture.reply="late_success";
    const old=processQuickBooksQueue();
    await vi.waitFor(()=>expect(fixture.deferred).toHaveLength(1));
    vi.setSystemTime(new Date(Date.parse(now)+125000));
    await processQuickBooksQueue(); expect((await row()).status).toBe("failed");
    await retry(); expect((await row()).status).toBe("completed");
    const [link]=await invoiceLinks();
    await db.update(mappings).set({syncToken:"2",lastError:"Newer retained review"}).where(eq(mappings.id,link.id));
    const completed=await row(),newer=await invoiceLinks();
    fixture.deferred[0](); await old;
    expect(await row()).toEqual(completed);expect(await invoiceLinks()).toEqual(newer);
    expect(fixture.posts).toHaveLength(1);
  });

  it.each(["late_success","late_stale"])("cannot mutate a newer mapping or add a conflict when an old linked update replies %s",async(reply)=>{
    await db.insert(mappings).values({id:"mapping-late",entityType:"invoice",localId:source.id,quickbooksId:"8001",syncToken:"0",realmId:"99999",environment:"sandbox",status:"linked",createdAt:now,updatedAt:now});
    await db.update(queue).set({action:"update"}).where(eq(queue.id,queueId));
    fixture.remote=[{Id:"8001",SyncToken:"1",TotalAmt:101}]; fixture.reply=reply;
    const old=processQuickBooksQueue();await vi.waitFor(()=>expect(fixture.deferred).toHaveLength(1));
    vi.setSystemTime(new Date(Date.parse(now)+125000));
    await processQuickBooksQueue();expect((await row()).status).toBe("failed");
    await db.update(mappings).set({syncToken:"2",lastError:"Newer retained review"}).where(eq(mappings.id,"mapping-late"));
    const held=await row(),newer=await invoiceLinks();
    fixture.deferred[0]();await old;
    expect(await row()).toEqual(held);expect(await invoiceLinks()).toEqual(newer);
    expect(await db.select().from(conflicts)).toHaveLength(0);
    expect(fixture.posts).toHaveLength(1);
  });

  it("recovers a stale generic approval and preserves the newer link against a late original reply",async()=>{
    await db.delete(mappings).where(eq(mappings.localId,jobId));
    const attempt=prepareGenericExport(queueId,"customer",jobId,{id:"company-a",realmId:"99999",environment:"sandbox"},{DisplayName:"Fictional customer"});
    await db.update(queue).set({entityType:"customer",localId:jobId,payload:{[genericExportRecord]:attempt}}).where(eq(queue.id,queueId));
    fixture.query.mockImplementation(async()=>({QueryResponse:{Customer:structuredClone(fixture.remote)}}));
    fixture.request.mockImplementation(async(path,init)=>{
      expect(path).toContain("/customer?requestid=");
      const document=JSON.parse(String(init.body)),remote={...document,Id:"9001",SyncToken:"0"};
      fixture.posts.push(document);fixture.remote=[remote];
      return new Promise(resolve=>fixture.deferred.push(()=>resolve({Customer:remote})));
    });
    const old=processQuickBooksQueue();await vi.waitFor(()=>expect(fixture.deferred).toHaveLength(1));
    vi.setSystemTime(new Date(Date.parse(now)+125000));
    await processQuickBooksQueue();expect((await row()).payload[invoiceRetryDispositionRecord]).toBe("reconcile");
    await retry();expect((await row()).status).toBe("completed");
    const [link]=await db.select().from(mappings).where(eq(mappings.localId,jobId));
    expect(link.quickbooksId).toBe("9001");
    await db.update(mappings).set({syncToken:"1"}).where(eq(mappings.id,link.id));
    const completed=await row(),newer=await db.select().from(mappings).where(eq(mappings.id,link.id));
    fixture.deferred[0]();await old;
    expect(await row()).toEqual(completed);
    expect(await db.select().from(mappings).where(eq(mappings.id,link.id))).toEqual(newer);
    expect(fixture.posts).toHaveLength(1);
  });

  it.each([false,true])("requires fresh exact-existing review after a conflict decision (late response: %s)", async (late) => {
    await db.insert(mappings).values({ id:"mapping-conflict",entityType:"invoice",localId:source.id,quickbooksId:"8001",syncToken:"0",realmId:"99999",environment:"sandbox",status:"linked",createdAt:now,updatedAt:now });
    const attempt = prepareQuickBooksInvoiceCreate({realmId:"99999",environment:"sandbox"},source.id,{
      CustomerRef:{value:"21"},DocNumber:source.invoiceNumber,TxnDate:source.issueDate,DueDate:source.dueDate,PrivateNote:source.notes,
      Line:quickBooksInvoiceLines(source,new Map(),new Map([["Labor","7"]])),
    });
    const exact = {...attempt.document,Id:"8001",SyncToken:"1",TotalAmt:100,Balance:100};
    const conflicting = {...exact,TotalAmt:101,Balance:101};
    fixture.remote = [conflicting];
    await db.insert(conflicts).values({id:"conflict-1",entityType:"invoice",localId:source.id,quickbooksId:"8001",
      localSnapshot:source,quickbooksSnapshot:{...conflicting,_worksConflictScope:{connectionId:"company-a",realmId:"99999",environment:"sandbox",mappingId:"mapping-conflict"}},
      status:"resolved",resolution:"accept_quickbooks",resolvedBy:"owner",resolvedAt:now,createdAt:now});
    const oldId=queueId;
    await db.update(queue).set({action:"update",status:"failed",payload:{[invoiceCreateStateRecord]:"unconfirmed",[invoiceRetryDispositionRecord]:"hold"}}).where(eq(queue.id,oldId));
    await heldRetry();
    await request(app).get(`/quickbooks/queue/${oldId}/accounting`).expect(409);
    const later = new Date(Date.parse(now)+1000).toISOString();
    vi.setSystemTime(new Date(later));
    queueId=randomUUID();
    await db.insert(queue).values({id:queueId,idempotencyKey:randomUUID(),entityType:"invoice",localId:source.id,action:"update",status:"pending_approval",payload:{},attempts:0,nextAttemptAt:later,createdAt:later,updatedAt:later});
    const choice={existingInvoiceId:"8001",taxableLineIds:[]};
    await request(app).post(`/quickbooks/queue/${queueId}/accounting/preview`).send(choice).expect(409);
    expect(fixture.posts).toHaveLength(0);
    fixture.remote=[exact];
    const preview=await request(app).post(`/quickbooks/queue/${queueId}/accounting/preview`).send(choice).expect(200);
    if(late)fixture.existingReadsUntilHold=2; // approval preview, then the owned worker's verification
    await request(app).post(`/quickbooks/queue/${queueId}/accounting/approve`).send({request:choice,fingerprint:preview.body.fingerprint}).expect(200);
    if(late){
      await vi.waitFor(()=>expect(fixture.deferred).toHaveLength(1));
      vi.setSystemTime(new Date(Date.parse(later)+125000));
      await processQuickBooksQueue();expect((await row()).status).toBe("failed");
      const held=await row(),before=await invoiceLinks();
      fixture.deferred[0]();await vi.waitFor(()=>expect(fixture.errors).toHaveBeenCalled());
      expect(await row()).toEqual(held);expect(await invoiceLinks()).toEqual(before);
      expect((await db.select().from(conflicts))[0].status).toBe("resolved");
      expect(fixture.posts).toHaveLength(0);
      expect(fixture.audits).not.toHaveBeenCalledWith("quickbooks.invoice_conflict_reconciled",expect.anything(),expect.anything());
      return;
    }
    await vi.waitFor(async()=>expect((await row()).status).toBe("completed"));
    expect(await invoiceLinks()).toMatchObject([{quickbooksId:"8001",syncToken:"1"}]);
    expect((await db.select().from(conflicts))).toMatchObject([{id:"conflict-1",status:"reconciled",resolution:"accept_quickbooks",quickbooksSnapshot:{TotalAmt:101}}]);
    const old=(await db.select().from(queue).where(eq(queue.id,oldId)))[0];
    expect(old.status).toBe("failed");
    expect(old.payload[invoiceRetryDispositionRecord]).toBe("hold");
    expect(fixture.posts).toHaveLength(0);
    expect(fixture.remote).toEqual([exact]);
    expect(fixture.audits).toHaveBeenCalledWith("quickbooks.invoice_conflict_reconciled",expect.anything(),expect.anything());
  });
});
