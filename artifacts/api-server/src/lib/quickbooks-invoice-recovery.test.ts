import express from "express";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  engine: null as any, database: null as any,
  remote: [] as any[], posts: [] as any[], queries: [] as string[], countryReads: 0,
  preflight: [] as (() => void)[], pausePreferences: false, audits: vi.fn(), errors: vi.fn(),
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
      const pool = new Pool({ connectionString: nativeUrl, max: 2, connectionTimeoutMillis: 5000 });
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

import { db, jobsTable, invoicesTable, quickbooksCompanyQuantityPoliciesTable as policies, quickbooksConnectionsTable as companies, quickbooksEntityMappingsTable as mappings, quickbooksSyncJobsTable as queue } from "@workspace/db";
import { quantityPolicyRecord } from "./quickbooks-quantity-policy";
import { processQuickBooksQueue } from "./quickbooks-worker";
import { invoiceCreateRecord, invoiceCreateStateRecord, prepareQuickBooksInvoiceCreate } from "./quickbooks-invoice-create";
import { quickBooksInvoiceLines } from "./quickbooks-invoice";
import { QuickBooksRequestError } from "./quickbooks";
import { reviewedInvoiceRecord } from "./quickbooks-invoice-review";
import quickbooksRouter from "../routes/quickbooks";

const app = express().use(express.json(), (req, _res, next) => {
  req.auth = { userId: "owner", email: "owner@fixture.invalid", name: "Fictional Owner", role: "owner", actualRole: "owner", previewRole: null, csrfToken: "fixture" };
  req.log = { error: vi.fn() } as any;
  next();
}, quickbooksRouter);
const now = "2026-12-11T12:00:00.000Z";
const quantityApproval = { connectionId: "company-a", realmId: "99999", environment: "sandbox", mode: "qbo_quantities", revision: 1 };
let source: typeof invoicesTable.$inferSelect;
let jobId: string;
let queueId: string;
const row = async () => (await db.select().from(queue).where(eq(queue.id, queueId)))[0];
const invoiceLinks = () => db.select().from(mappings).where(eq(mappings.entityType, "invoice"));
async function retry() {
  await request(app).post(`/quickbooks/queue/${queueId}/retry`).send({}).expect(200);
  await vi.waitFor(async () => expect((await row()).status).toMatch(/^(completed|failed)$/));
}
async function frozenAttempt(state: unknown = "unconfirmed") {
  const attempt = prepareQuickBooksInvoiceCreate({ realmId: "99999", environment: "sandbox" }, source.id, {
    CustomerRef: { value: "21" }, DocNumber: source.invoiceNumber, TxnDate: source.issueDate, DueDate: source.dueDate,
    PrivateNote: source.notes,
    Line: quickBooksInvoiceLines(source, new Map(), new Map([["Labor", "7"]])),
  });
  await db.update(queue).set({ payload: { [invoiceCreateRecord]: attempt, ...(state === "prepared" ? { [quantityPolicyRecord]: quantityApproval } : {}), ...(state === null ? {} : { [invoiceCreateStateRecord]: state }) } }).where(eq(queue.id, queueId));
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
  await fixture.engine.exec("TRUNCATE quickbooks_company_quantity_policies,quickbooks_sync_jobs,quickbooks_entity_mappings,quickbooks_connections,invoices,jobs CASCADE");
  fixture.remote = []; fixture.posts = []; fixture.queries = []; fixture.countryReads = 0; fixture.reply = "success"; fixture.customNumbers = true;
  fixture.preflight = []; fixture.pausePreferences = false; fixture.audits.mockClear(); fixture.errors.mockClear();
  jobId = randomUUID(); queueId = randomUUID();
  await db.insert(companies).values({ id: "company-a", realmId: "99999", environment: "sandbox", companyName: "Fictional only", encryptedAccessToken: "not-real", encryptedRefreshToken: "not-real", accessTokenExpiresAt: "2099-01-01", refreshTokenExpiresAt: "2099-01-01", status: "connected", createdAt: now, updatedAt: now });
  await db.insert(policies).values({ environment: "sandbox", realmId: "99999", mode: "qbo_quantities", revision: 1, reviewedBy: "owner", reviewedAt: now, createdAt: now, updatedAt: now });
  await db.insert(jobsTable).values({ id: jobId, jobNumber: "J-RECOVERY", customerName: "Fictional only", flooringType: "Tile", materialStatus: "Not Ordered", priorityLevel: "Low", riskLevel: "Low", status: "Approved", createdAt: now, updatedAt: now });
  [source] = await db.insert(invoicesTable).values({ id: randomUUID(), invoiceNumber: "INV-RECOVERY", jobId, jobNumber: "J-RECOVERY", customerName: "Fictional only", status: "Sent", issueDate: "2026-12-11", dueDate: "2027-01-10", total: 100, balanceAmount: 100, lineItems: [{ id: "labor", description: "Fictional labor", category: "Labor", quantity: 1, unitPrice: 100 }], notes: "Original approved note", createdAt: now, updatedAt: now }).returning();
  await db.insert(mappings).values([{ id: randomUUID(), entityType: "customer", localId: jobId, quickbooksId: "21", realmId: "99999", environment: "sandbox", status: "linked", createdAt: now, updatedAt: now }, { id: randomUUID(), entityType: "invoice-service", localId: JSON.stringify(["sandbox", "99999", "Labor"]), quickbooksId: "7", realmId: "99999", environment: "sandbox", status: "linked", createdAt: now, updatedAt: now }]);
  await db.insert(queue).values({ id: queueId, idempotencyKey: randomUUID(), entityType: "invoice", localId: source.id, action: "create", status: "approved", attempts: 0, payload: { [quantityPolicyRecord]: quantityApproval }, approvedBy: "owner", approvedAt: now, nextAttemptAt: now, createdAt: now, updatedAt: now });
  fixture.query.mockReset().mockImplementation(async (statement, id) => { expect(id).toBe("company-a"); fixture.queries.push(statement); return { QueryResponse: { Invoice: structuredClone(fixture.remote) } }; });
  fixture.request.mockReset().mockImplementation(async (path, init, id) => {
    expect(id).toBe("company-a");
    if (path === "/item/7") return { Item: { Id: "7", Active: true, Type: "Service" } };
    if (path === "/preferences") {
      if (fixture.pausePreferences) await new Promise<void>(resolve => fixture.preflight.push(resolve));
      return { Preferences: { CurrencyPrefs: { HomeCurrency: { value: "USD" } }, SalesFormsPrefs: { CustomTxnNumbers: fixture.customNumbers, AllowDiscount: true } } };
    }
    if (path === "/customer/21") return { Customer: { Id: "21", DisplayName: "Fictional only", Active: true } };
    if (path === "/account/31" || path === "/account/32") return { Account: { Id: path.slice(9), Name: "Fictional discount", Active: true, AccountType: "Income", AccountSubType: "DiscountsRefundsGiven" } };
    if (path === "/companyinfo/99999") { fixture.countryReads++; return { CompanyInfo: { Country: "US" } }; }
    if ((path.startsWith("/invoice?") || path === "/invoice") && init?.method === "POST") {
      const document = JSON.parse(String(init.body));
      expect((await db.select().from(queue)).some(entry => entry.payload[invoiceCreateStateRecord] === "unconfirmed" &&
        (document.Id === "8001" || isDeepStrictEqual((entry.payload[invoiceCreateRecord] as any)?.document, document)))).toBe(true);
      fixture.posts.push({ path, document });
      if (fixture.reply === "validation") throw new QuickBooksRequestError("Synthetic invalid amount", 400, "ValidationFault", "2140");
      const remote = { ...document, Id: "8001", SyncToken: "0", TotalAmt: source.total, Balance: source.balanceAmount };
      if (document.Id === "8001") fixture.remote = [remote]; else fixture.remote.push(remote);
      if (fixture.reply === "hold") return new Promise(() => {});
      if (fixture.reply === "lost") throw new Error("network reply lost after provider accepted");
      return { Invoice: remote };
    }
    throw new Error(`Unexpected synthetic provider request: ${path}`);
  });
});
afterEach(() => { vi.useRealTimers(); });
afterAll(async () => { await fixture.engine.close(); });

describe("retained reviewed invoice approval", () => {
  async function retainReview() {
    await db.update(policies).set({ mode: "works_only" }).where(eq(policies.realmId, "99999"));
    [source] = await db.update(invoicesTable).set({ discountAmount: 10, total: 90, balanceAmount: 90 }).where(eq(invoicesTable.id, source.id)).returning();
    await db.update(queue).set({ status: "pending_approval", payload: {}, approvedBy: null, approvedAt: null }).where(eq(queue.id, queueId));
    const choice = { discountAccountId: "31", taxableLineIds: [] };
    const preview = await request(app).post(`/quickbooks/queue/${queueId}/accounting/preview`).send(choice).expect(200);
    const payload: Record<string, any> = { [quantityPolicyRecord]: preview.body.evidence.quantityPolicy, [reviewedInvoiceRecord]: { request: choice, fingerprint: preview.body.fingerprint }, [invoiceCreateRecord]: preview.body.attempt, [invoiceCreateStateRecord]: "prepared" };
    await db.update(queue).set({ status: "failed", payload, approvedBy: "owner", approvedAt: now }).where(eq(queue.id, queueId));
    return { choice, payload };
  }

  it.each([true, false])("does not rebind a retained review after Off to On to Off (prepared attempt: %s)", async prepared => {
    const { choice, payload } = await retainReview();
    if (!prepared) {
      delete payload[invoiceCreateRecord]; delete payload[invoiceCreateStateRecord];
      await db.update(queue).set({ payload }).where(eq(queue.id, queueId));
    }
    for (const [mode, expectedRevision] of [["qbo_quantities", 1], ["works_only", 2]] as const)
      await request(app).put("/quickbooks/quantity-policy").send({ connectionId: "company-a", mode, expectedRevision }).expect(200);
    const preview = await request(app).post(`/quickbooks/queue/${queueId}/accounting/preview`).send(choice).expect(200);
    expect(preview.body.evidence.quantityPolicy.revision).toBe(3);
    fixture.reply = "validation";
    const approval = await request(app).post(`/quickbooks/queue/${queueId}/accounting/approve`).send({ request: choice, fingerprint: preview.body.fingerprint });
    if (approval.status === 200) await vi.waitFor(async () => expect((await row()).status).not.toMatch(/^(approved|processing)$/));
    expect(approval.status).toBe(409);
    expect((await row()).payload).toEqual(payload);
    expect((await row()).status).toBe("failed");
    expect(fixture.posts).toHaveLength(0);
  });

  it.each(["prepared", "unconfirmed", null])("holds an earlier review without its original stock setting (send state: %s)", async state => {
    const { choice, payload } = await retainReview();
    delete payload[quantityPolicyRecord];
    if (state === null) { delete payload[invoiceCreateRecord]; delete payload[invoiceCreateStateRecord]; }
    else payload[invoiceCreateStateRecord] = state;
    await db.update(queue).set({ payload }).where(eq(queue.id, queueId));
    const preview = await request(app).post(`/quickbooks/queue/${queueId}/accounting/preview`).send(choice).expect(200);
    await request(app).post(`/quickbooks/queue/${queueId}/accounting/approve`).send({ request: choice, fingerprint: preview.body.fingerprint }).expect(409);
    expect((await row()).payload).toEqual(payload);
    expect(fixture.posts).toHaveLength(0);
  });

  it.each(["source", "choice"])("preserves the original review when the %s changes at the same policy revision", async change => {
    const { choice: originalChoice, payload } = await retainReview();
    const choice = change === "choice" ? { ...originalChoice, discountAccountId: "32" } : originalChoice;
    if (change === "source") await db.update(invoicesTable).set({ notes: "Later note", updatedAt: "2026-12-11T12:00:01.000Z" }).where(eq(invoicesTable.id, source.id));
    const preview = await request(app).post(`/quickbooks/queue/${queueId}/accounting/preview`).send(choice).expect(200);
    await request(app).post(`/quickbooks/queue/${queueId}/accounting/approve`).send({ request: choice, fingerprint: preview.body.fingerprint }).expect(409);
    expect((await row()).payload).toEqual(payload);
    expect(fixture.posts).toHaveLength(0);
  });

  it("checks the retained queue payload again after provider preview reads", async () => {
    const { choice, payload } = await retainReview();
    fixture.pausePreferences = true;
    const approval = request(app).post(`/quickbooks/queue/${queueId}/accounting/approve`).send(payload[reviewedInvoiceRecord]).then(response => response);
    await vi.waitFor(() => expect(fixture.preflight).toHaveLength(1));
    const changed = { ...payload, [quantityPolicyRecord]: { ...payload[quantityPolicyRecord], revision: 99 } };
    await db.update(queue).set({ payload: changed }).where(eq(queue.id, queueId));
    fixture.pausePreferences = false; fixture.preflight.shift()!();
    expect((await approval).status).toBe(409);
    expect((await row()).payload).toEqual(changed);
    expect(fixture.posts).toHaveLength(0);
  });

  it.each([true, false])("allows an unchanged reviewed approval without rewriting retained sidecars (retained: %s)", async retained => {
    const { payload } = await retainReview();
    if (!retained) await db.update(queue).set({ status: "pending_approval", payload: {}, approvedBy: null, approvedAt: null }).where(eq(queue.id, queueId));
    await request(app).post(`/quickbooks/queue/${queueId}/accounting/approve`).send(payload[reviewedInvoiceRecord]).expect(200);
    await vi.waitFor(async () => expect((await row()).status).toBe("completed"));
    const saved = (await row()).payload;
    for (const key of [quantityPolicyRecord, reviewedInvoiceRecord, invoiceCreateRecord]) expect(saved[key]).toEqual(payload[key]);
    expect(fixture.posts).toHaveLength(1);
    expect(fixture.posts[0].document).toEqual(payload[invoiceCreateRecord].document);
  });

  if (process.env.QBO_INVOICE_RECOVERY_TEST_DATABASE_URL) it("native max-two pool keeps invoice edit and review approval in job-before-queue lock order", async () => {
    const { payload } = await retainReview();
    fixture.pausePreferences = true;
    const approval = request(app).post(`/quickbooks/queue/${queueId}/accounting/approve`).send(payload[reviewedInvoiceRecord]).then(response => response);
    await vi.waitFor(() => expect(fixture.preflight).toHaveLength(1));
    await db.transaction(async tx => {
      await tx.select({ id: jobsTable.id }).from(jobsTable).where(eq(jobsTable.id, jobId)).for("update");
      await tx.select({ id: invoicesTable.id }).from(invoicesTable).where(eq(invoicesTable.id, source.id)).for("update");
      fixture.pausePreferences = false; fixture.preflight.shift()!();
      let waiter: any;
      for (let attempt = 0; attempt < 100; attempt++) {
        // PostgreSQL caches activity snapshots inside a transaction; refresh
        // before observing the other pool connection reach its row lock.
        await tx.execute(sql`select pg_stat_clear_snapshot()`);
        const activity = await tx.execute(sql`select pid,wait_event_type,query from pg_stat_activity where datname=current_database() and pid<>pg_backend_pid() and wait_event_type='Lock'`);
        waiter = activity.rows.find((row: any) => /from "jobs"/.test(row.query));
        if (waiter) break;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(waiter).toBeDefined();
      // An inverted approval would already hold this queue row while waiting
      // for our job lock. NOWAIT proves it remains available to the edit.
      await tx.execute(sql`select id from quickbooks_sync_jobs where id=${queueId} for update nowait`);
      await tx.update(invoicesTable).set({ notes: "Concurrent edit retained", updatedAt: "2026-12-11T12:00:01.000Z" }).where(eq(invoicesTable.id, source.id));
      const editor = await tx.execute(sql`select pg_backend_pid() as pid`);
      expect(waiter.pid).not.toBe(editor.rows[0].pid);
      console.info(JSON.stringify({ nativeLockOrder: "job-invoice-queue", poolMaximum: 2, editorPid: editor.rows[0].pid, approvalPid: waiter.pid, observedWait: waiter.wait_event_type, queueNowaitAcquired: true }));
    });
    expect((await approval).status).toBe(409);
    expect((await row()).payload).toEqual(payload);
    expect((await db.select().from(invoicesTable).where(eq(invoicesTable.id, source.id)))[0].notes).toBe("Concurrent edit retained");
    expect(fixture.posts).toHaveLength(0);
  }, 15000);
});

describe("ordinary invoice worker interrupted-send recovery", () => {
  it("holds an unchanged approval after a stock tracking setting revision without rewriting it", async () => {
    await db.update(policies).set({ mode: "works_only", revision: 2 }).where(eq(policies.realmId, "99999"));
    await processQuickBooksQueue();
    expect(fixture.posts).toHaveLength(0);
    expect((await row()).status).toBe("failed");
    expect((await row()).lastError).toContain("changed after approval");
    expect((await row()).payload[quantityPolicyRecord]).toEqual(quantityApproval);
  });
  it("recovers only the original uncertain document after its company's setting becomes unreviewed", async () => {
    const attempt = await frozenAttempt();
    fixture.remote = [{ ...attempt.document, Id: "8001", SyncToken: "0", TotalAmt: 100, Balance: 100 }];
    await db.delete(policies);
    await processQuickBooksQueue();
    expect(fixture.posts).toHaveLength(0);
    expect((await row()).status).toBe("completed");
    expect((await row()).payload[invoiceCreateRecord]).toEqual(attempt);
    expect((await row()).payload).not.toHaveProperty(quantityPolicyRecord);
    expect(await invoiceLinks()).toHaveLength(1);
  });
  it("keeps a never-submitted original approval held after On to Off to On", async () => {
    const attempt = await frozenAttempt("prepared");
    await db.update(policies).set({ revision: 3 }).where(eq(policies.realmId, "99999"));
    await processQuickBooksQueue();
    expect(fixture.posts).toHaveLength(0);
    expect((await row()).payload).toMatchObject({ [invoiceCreateRecord]: attempt, [invoiceCreateStateRecord]: "prepared", [quantityPolicyRecord]: quantityApproval });
    expect((await row()).status).toBe("failed");
  });
  it("persists the uncertain boundary before send and recovers a lost accepted reply without another POST", async () => {
    fixture.reply = "lost";
    await processQuickBooksQueue();
    const failed = await row();
    expect(failed.status).toBe("retry"); expect(fixture.posts).toHaveLength(1); expect(await invoiceLinks()).toHaveLength(0);
    const saved = structuredClone(failed.payload[invoiceCreateRecord]);
    await retry();
    expect((await row()).status).toBe("completed");
    expect((await row()).payload[invoiceCreateRecord]).toEqual(saved);
    expect(await invoiceLinks()).toMatchObject([{ quickbooksId: "8001", realmId: "99999" }]);
    expect(fixture.posts).toHaveLength(1); expect(fixture.remote).toHaveLength(1); expect(fixture.countryReads).toBe(1);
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
    if ((await row()).status === "failed") await retry();
    expect((await row()).status).toBe("completed"); expect(fixture.posts).toHaveLength(1);
  });

  it("recovers the existing generic queue API's default upsert create after a lost accepted reply", async () => {
    await db.delete(queue).where(eq(queue.id, queueId));
    await request(app).post("/quickbooks/queue").send({ entityType: "invoice", localId: source.id, payload: { [invoiceCreateStateRecord]: "prepared" } }).expect(400);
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
    fixture.remote = [{ ...original.document, Id: "8001", TotalAmt: 100, Balance: 100 }];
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
    await db.insert(queue).values({ id: randomUUID(), idempotencyKey: randomUUID(), entityType: "invoice", localId: source.id, action: "create", status: "approved", attempts: 0, payload: { [quantityPolicyRecord]: quantityApproval }, approvedBy: "owner", approvedAt: now, nextAttemptAt: now, createdAt: now, updatedAt: now });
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
    await retry(); expect((await row()).status).toBe("failed");
    expect((await row()).lastError).toContain("no valid saved create attempt"); expect(fixture.request).not.toHaveBeenCalled(); expect(fixture.queries).toHaveLength(0);
  });

  it("preserves a later source edit while reconciling only the frozen accepted invoice", async () => {
    const original = await frozenAttempt(); fixture.remote = [{ ...original.document, Id: "8001", TotalAmt: 100, Balance: 100 }];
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
    const original = await frozenAttempt(); fixture.remote = [{ ...original.document, Id: "8001", TotalAmt: 101, Balance: 101 }];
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
    await processQuickBooksQueue(); await retry();
    expect((await row()).status).toBe("failed"); expect((await row()).lastError).toContain("earlier invoice update is unconfirmed"); expect(fixture.request).not.toHaveBeenCalled();
  });

  it("requires manual existing-invoice review after an actual linked update loses its reply", async () => {
    await db.insert(mappings).values({ id: randomUUID(), entityType: "invoice", localId: source.id, quickbooksId: "8001", realmId: "99999", environment: "sandbox", status: "linked", createdAt: now, updatedAt: now });
    await db.update(queue).set({ action: "update" }).where(eq(queue.id, queueId));
    fixture.reply = "lost"; await processQuickBooksQueue();
    expect((await row()).status).toBe("retry"); expect(fixture.posts).toHaveLength(1); expect(fixture.remote).toHaveLength(1);
    expect((await row()).payload).not.toHaveProperty(invoiceCreateRecord);
    await retry();
    expect((await row()).status).toBe("failed"); expect((await row()).lastError).toContain("Review the existing invoice in QuickBooks");
    expect((await row()).lastError).not.toContain("create attempt"); expect(fixture.posts).toHaveLength(1); expect(fixture.queries).toHaveLength(0);
  });
});
