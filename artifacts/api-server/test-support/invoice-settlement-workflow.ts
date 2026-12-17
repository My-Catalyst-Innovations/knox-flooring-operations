/** Actual PostgreSQL/auth/router/worker; every Intuit response below is synthetic.
 * Outer managed owner creates/migrates/disposes the named loopback database.
 * This workflow creates no cluster, copies no credentials and contacts no provider.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { auditEventsTable, closeWorkspaceConnections, db, invoicesTable, pool, quickbooksConnectionsTable, quickbooksEntityMappingsTable, quickbooksSyncJobsTable, usersTable } from "@workspace/db";
import app from "../src/app";
import { hashPassword } from "../src/lib/auth";
import { encryptSecret } from "../src/lib/quickbooks";
import { importInvoice, importQuickBooksPayment, pollChanges } from "../src/lib/quickbooks-worker";

const database = new URL(process.env.DATABASE_URL ?? "postgresql://invalid/invalid");
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(database.hostname));
assert.match(database.pathname, /^\/accounting_repair_[a-f0-9]{32}$/);
assert.equal(process.env.CATALYST_ISOLATED_TEST, "true");
assert.equal(process.env.BACKGROUND_WORKERS_ENABLED, "false");
assert.equal(process.env.DEMO_MODE, "false");
assert.ok(process.env.QUICKBOOKS_ENCRYPTION_KEY, "Synthetic encryption key must be supplied by the managed owner");
const origin = new URL(process.env.APP_BASE_URL!);
assert.ok(["127.0.0.1", "localhost"].includes(origin.hostname));
pool.options.max = 2;
const checks: string[] = [], requests: string[] = [], originalFetch = globalThis.fetch;
let forbiddenProviderWrites = 0, externalNetworkRequests = 0;
let invoiceCdcReply: unknown = { CDCResponse: [{ QueryResponse: [{}] }] };
let invoiceCdcFaultEnvelopesHeld = 0, invoiceCdcDocumentedEmptyAdvanced = false;
const source = {
  Id: "8801", SyncToken: "1", DocNumber: "", CustomerRef: { value: "9101" }, CurrencyRef: { value: "USD" },
  TotalAmt: 3190, Deposit: 1000, Balance: 2190, TxnTaxDetail: { TotalTax: 290 },
  LinkedTxn: [] as Array<{ TxnId: string; TxnType: string }>, MetaData: { LastUpdatedTime: new Date().toISOString() },
};
const cash = { Id: "8802", CustomerRef: { value: "9101" }, TotalAmt: 500, UnappliedAmt: 0, TxnDate: "2026-12-10", PaymentRefNum: "FIN03-CREDIT-CASH500", Line: [{ Amount: 500, LinkedTxn: [{ TxnId: "8801", TxnType: "Invoice" }] }] };
const credit = { Id: "8803", CustomerRef: { value: "9101" }, TotalAmt: 0, UnappliedAmt: 0, TxnDate: "2026-12-10", Line: [{ Amount: 100, LinkedTxn: [{ TxnId: "8801", TxnType: "Invoice" }] }, { Amount: 100, LinkedTxn: [{ TxnId: "8810", TxnType: "CreditMemo" }] }] };
const memo = { Id: "8810", CustomerRef: { value: "9101" }, TotalAmt: 100, Balance: 0, DocNumber: "FIN03-CREDIT100" };
const centSource = { ...source, Id: "8804", TotalAmt: 223.08, Deposit: 0, Balance: 122.98, LinkedTxn: [{ TxnId: "8805", TxnType: "Payment" }] };
const centPayment = { ...cash, Id: "8805", TotalAmt: 100.10, PaymentRefNum: "FINITE-CENTS-10010", Line: [{ Amount: 100.10, LinkedTxn: [{ TxnId: "8804", TxnType: "Invoice" }] }] };
let onInvoiceRead: (() => Promise<void>) | undefined;
globalThis.fetch = (async (input: any, options: RequestInit = {}) => {
  const url = new URL(String(input));
  if ((options.method ?? "GET").toUpperCase() !== "GET") { forbiddenProviderWrites++; throw Error("Financial fixture refuses provider writes"); }
  if (url.origin !== "https://sandbox-quickbooks.api.intuit.com" || !url.pathname.startsWith("/v3/company/777/")) { externalNetworkRequests++; throw Error("Financial fixture refuses external network"); }
  const path = url.pathname.slice("/v3/company/777".length); requests.push(path);
  if (path === "/invoice/8801") { await onInvoiceRead?.(); return Response.json({ Invoice: structuredClone(source) }); }
  if (path === "/payment/8802") return Response.json({ Payment: cash });
  if (path === "/payment/8803") return Response.json({ Payment: credit });
  if (path === "/invoice/8804") return Response.json({ Invoice: structuredClone(centSource) });
  if (path === "/payment/8805") return Response.json({ Payment: centPayment });
  if (path === "/creditmemo/8810") return Response.json({ CreditMemo: memo });
  if (path === "/cdc") return Response.json(invoiceCdcReply);
  if (path === "/preferences") return Response.json({ Preferences: { CurrencyPrefs: { MultiCurrencyEnabled: false } } });
  throw Error("Unexpected synthetic provider read: " + path);
}) as typeof fetch;
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const password = "Synthetic-" + randomUUID();
type Actor = { cookie: string; csrf: string };
const http = (actor: Actor, method: string, path: string) => {
  const call = (request(server) as any)[method.toLowerCase()]("/api" + path).set("Host", origin.host).set("Origin", origin.origin).set("Cookie", actor.cookie);
  return method === "GET" ? call : call.set("x-csrf-token", actor.csrf);
};
async function call(actor: Actor, method: string, path: string, input?: unknown, status = 200) {
  const response = await (input === undefined ? http(actor, method, path) : http(actor, method, path).send(input));
  assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(response.body)}`); return response.body;
}
async function login(): Promise<Actor> {
  const response = await request(server).post("/api/auth/login").set("Host", origin.host).set("Origin", origin.origin).send({ email: "owner@accounting-repair.example.invalid", password });
  assert.equal(response.status, 200);
  return { cookie: response.headers["set-cookie"][0].split(";")[0], csrf: response.body.csrfToken };
}
const barrier = () => { let release!: () => void; return { promise: new Promise<void>(resolve => { release = resolve; }), release: () => release() }; };
async function bounded<T>(value: Promise<T>) { let timer: ReturnType<typeof setTimeout>; try { return await Promise.race([value, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error("Native financial barrier timed out")), 6000); })]); } finally { clearTimeout(timer!); } }
try {
  assert.equal((await db.select().from(usersTable)).length, 0, "A fresh owned database is required");
  const now = new Date().toISOString();
  await db.insert(usersTable).values({ id: randomUUID(), email: "owner@accounting-repair.example.invalid", passwordHash: await hashPassword(password), name: "Synthetic accounting owner", role: "owner", createdAt: now, updatedAt: now });
  const clients = await Promise.all([pool.connect(), pool.connect()]);
  const pids = await Promise.all(clients.map(async client => Number((await client.query("select pg_backend_pid() pid")).rows[0].pid)));
  clients.forEach(client => client.release()); assert.notEqual(pids[0], pids[1]);
  const owner = await login(), ownerB = await login();
  const customer = await call(owner, "POST", "/customers", { name: "Fictional FIN03 source customer" }, 201);
  const job = await call(owner, "POST", "/jobs", { customerId: customer.id, customerName: customer.name, phone: "", email: "", address: "", city: "Knoxville", flooringType: "Carpet", rooms: [], squareFootage: 0, crewAssigned: "", materialStatus: "Not Ordered", laborEstimate: 0, materialEstimate: 0, estRevenue: 0, estGrossProfit: 0, grossMarginPct: 0, notes: "Isolated accounting fixture", priorityLevel: "Low", riskLevel: "Low", status: "New Lead" }, 201);
  const invoice = await call(owner, "POST", "/invoices", { requestKey: randomUUID(), jobId: job.id, customerName: customer.name, status: "Sent", issueDate: "2026-12-10", dueDate: "2027-01-09", notes: "Original FIN03 source", taxAmount: 290, discountAmount: 100, depositAmount: 1000, lineItems: [{ id: randomUUID(), description: "Fictional installation", category: "Labor", quantity: 1, unitPrice: 3000 }] }, 201);
  assert.equal(invoice.total, 3190); assert.equal(invoice.balanceAmount, 2190); assert.equal(invoice.creditedAmount, 0);
  source.DocNumber = invoice.invoiceNumber;
  const [connection] = await db.insert(quickbooksConnectionsTable).values({ id: randomUUID(), realmId: "777", companyName: "Synthetic accounting fixture", environment: "sandbox", encryptedAccessToken: encryptSecret("synthetic-access"), encryptedRefreshToken: encryptSecret("synthetic-refresh"), accessTokenExpiresAt: new Date(Date.now() + 3600000).toISOString(), refreshTokenExpiresAt: new Date(Date.now() + 86400000).toISOString(), status: "connected", createdAt: now, updatedAt: now }).returning();
  // Explicit test-only linkage prerequisites, never genuine OAuth or provider proof.
  await db.insert(quickbooksEntityMappingsTable).values([{ entityType: "customer", localId: job.id, quickbooksId: "9101" }, { entityType: "invoice", localId: invoice.id, quickbooksId: source.Id }].map(row => ({ ...row, id: randomUUID(), realmId: "777", environment: "sandbox", status: "linked", createdAt: now, updatedAt: now })));
  const read = async () => (await call(owner, "GET", "/invoices")).find((row: any) => row.id === invoice.id);
  await importInvoice(source.Id, connection);
  const beforeNote = await read();
  const [linkBeforeNote] = await db.select().from(quickbooksEntityMappingsTable).where(and(
    eq(quickbooksEntityMappingsTable.entityType, "invoice"), eq(quickbooksEntityMappingsTable.localId, invoice.id),
  ));
  assert.ok(linkBeforeNote?.lastSyncedAt);
  const queueBeforeNote = await db.select().from(quickbooksSyncJobsTable).orderBy(quickbooksSyncJobsTable.id);
  const firstNote = "Notes saved before the fictional QuickBooks payment";
  const afterNote = await call(owner, "PATCH", `/invoices/${invoice.id}`, { expectedEditVersion: beforeNote.editVersion, notes: firstNote });
  assert.equal(afterNote.notes, firstNote);
  assert.ok(Date.parse(afterNote.updatedAt) > Date.parse(linkBeforeNote.lastSyncedAt), "Notes must be saved after the previous provider synchronization");
  for (const [field, expected] of Object.entries({ subtotal: 3000, taxAmount: 290, discountAmount: 100, total: 3190, depositAmount: 1000, paidAmount: 0, balanceAmount: 2190 })) assert.equal(afterNote[field], expected, field);
  assert.deepEqual(await db.select().from(quickbooksSyncJobsTable).orderBy(quickbooksSyncJobsTable.id), queueBeforeNote);
  source.SyncToken = "2";
  source.Balance = 1690;
  source.LinkedTxn.push({ TxnId: "8802", TxnType: "Payment" });
  source.MetaData.LastUpdatedTime = new Date(Date.parse(afterNote.updatedAt) + 1000).toISOString();
  await importQuickBooksPayment(cash.Id, connection, cash);
  const baseline = await read(); assert.equal(baseline.paidAmount, 500); assert.equal(baseline.balanceAmount, 1690);
  assert.equal(baseline.notes, firstNote); assert.equal(baseline.depositAmount, 1000);
  checks.push("normal Owner saves Notes without an accounting draft, preserves 3190/1000/2190, then actual worker imports500 cash/1690 due without losing Notes");
  source.SyncToken = "3"; source.Balance = 1590; source.LinkedTxn.push({ TxnId: "8803", TxnType: "Payment" }); source.MetaData.LastUpdatedTime = new Date(Date.parse(source.MetaData.LastUpdatedTime) + 1000).toISOString();
  await importInvoice(source.Id, connection);
  const credited = await read();
  for (const [field, expected] of Object.entries({ total: 3190, taxAmount: 290, discountAmount: 100, depositAmount: 1000, paidAmount: 500, creditedAmount: 100, refundedAmount: 0, balanceAmount: 1590 })) assert.equal(credited[field], expected, field);
  assert.notEqual(credited.editVersion, baseline.editVersion);
  await call(ownerB, "PATCH", `/invoices/${invoice.id}`, { expectedEditVersion: baseline.editVersion, notes: "Stale before provider credit" }, 409);
  const noted = await call(owner, "PATCH", `/invoices/${invoice.id}`, { expectedEditVersion: credited.editVersion, notes: "Reviewed source; cash and credit remain distinct" });
  assert.equal(noted.paidAmount, 500); assert.equal(noted.creditedAmount, 100); assert.equal(noted.balanceAmount, 1590);
  await call(owner, "PATCH", `/invoices/${invoice.id}`, { expectedEditVersion: noted.editVersion, creditedAmount: 0 }, 400);
  await call(owner, "PATCH", `/invoices/${invoice.id}`, { expectedEditVersion: noted.editVersion, lineItems: [{ ...invoice.lineItems[0], unitPrice: 3001 }] }, 409);
  checks.push("actual500 cash+100 credit=1590due, notes preserve all source terms and provider change invalidates old edit version");
  const auditCount = () => db.select().from(auditEventsTable).where(and(eq(auditEventsTable.action, "quickbooks.invoice_payment_imported"), eq(auditEventsTable.entityId, invoice.id)));
  const beforeReplay = (await auditCount()).length; await importInvoice(source.Id, connection); assert.equal((await auditCount()).length, beforeReplay);
  credit.Line[1].LinkedTxn[0].TxnType = "Expense";
  await importInvoice(source.Id, connection);
  const held = await read(); assert.equal(held.paidAmount, 500); assert.equal(held.creditedAmount, 100); assert.equal(held.balanceAmount, 1590); assert.match(held.accountingReviewWarning, /refund|allocation/i);
  const publicJob = await call(owner, "GET", `/public/jobs/${job.shareToken}`);
  assert.equal(publicJob.balance.paidTotal, 1500); assert.equal(publicJob.balance.creditedTotal, 100); assert.equal(publicJob.balance.outstanding, 1590);
  assert.ok(publicJob.invoices.every((row: any) => !("accountingReviewWarning" in row) && !("editVersion" in row)));
  checks.push("replay leaves one evidence snapshot; unknown reimbursement holds last confirmed amounts; public cash1500 excludes100credit and private warnings");
  credit.Line[1].LinkedTxn[0].TxnType = "CreditMemo"; await importInvoice(source.Id, connection);
  const centInvoice = await call(owner, "POST", "/invoices", { requestKey: randomUUID(), jobId: job.id, customerName: customer.name, status: "Sent", notes: "Persisted cents regression", lineItems: [{ id: randomUUID(), description: "Fictional cent-valued material", category: "Materials", quantity: 1, unitPrice: 223.08 }] }, 201);
  centSource.DocNumber = centInvoice.invoiceNumber;
  await db.insert(quickbooksEntityMappingsTable).values({ id: randomUUID(), entityType: "invoice", localId: centInvoice.id, quickbooksId: centSource.Id, realmId: "777", environment: "sandbox", status: "linked", createdAt: now, updatedAt: now });
  await importInvoice(centSource.Id, connection);
  const centsBefore = (await call(owner, "GET", "/invoices")).find((row: any) => row.id === centInvoice.id);
  assert.equal(Math.round(centsBefore.paidAmount * 100), 10010); assert.equal(Math.round(centsBefore.balanceAmount * 100), 12298);
  await importInvoice(centSource.Id, connection);
  const centsAfter = (await call(owner, "GET", "/invoices")).find((row: any) => row.id === centInvoice.id);
  assert.equal(centsAfter.updatedAt, centsBefore.updatedAt); assert.equal(centsAfter.editVersion, centsBefore.editVersion);
  checks.push("normal HTTP223.08 invoice imports100.10 cash/122.98 due and exact replay preserves the saved edit version");
  const originalCentLines = centPayment.Line;
  centPayment.Line = []; (centPayment as typeof centPayment & { UnappliedAmt: number }).UnappliedAmt = 100.10;
  centSource.LinkedTxn = []; centSource.Balance = 223.08; centSource.SyncToken = "2";
  await importQuickBooksPayment(centPayment.Id, connection, centPayment);
  const unapplied = (await call(owner, "GET", "/invoices")).find((row: any) => row.id === centInvoice.id);
  assert.equal(unapplied.paidAmount, 0); assert.equal(Math.round(unapplied.balanceAmount * 100), 22308);
  centPayment.Line = originalCentLines; (centPayment as typeof centPayment & { UnappliedAmt: number }).UnappliedAmt = 0;
  centSource.LinkedTxn = [{ TxnId: "8805", TxnType: "Payment" }]; centSource.Balance = 122.98; centSource.SyncToken = "3";
  await importQuickBooksPayment(centPayment.Id, connection, centPayment);
  const reapplied = (await call(owner, "GET", "/invoices")).find((row: any) => row.id === centInvoice.id);
  assert.equal(Math.round(reapplied.paidAmount * 100), 10010); assert.equal(Math.round(reapplied.balanceAmount * 100), 12298);
  const oldCheckpoint = new Date(Date.now() - 15 * 60_000).toISOString(); await db.update(quickbooksConnectionsTable).set({ lastCdcAt: oldCheckpoint }).where(eq(quickbooksConnectionsTable.id, connection.id));
  const oldClock = Date.now; let cdcClockStep = 0;
  const badCdc = [
    { CDCResponse: [{ QueryResponse: [{}] }], Fault: { Error: [{ code: "100" }] } },
    { CDCResponse: [{ QueryResponse: [{}], Fault: { Error: [{ code: "100" }] } }] },
    { CDCResponse: [{ QueryResponse: [{ Fault: { Error: [{ code: "100" }] } }] }] },
    { CDCResponse: [{ QueryResponse: [{ Invoice: [{ Id: "8801" }] }, { Fault: { Error: [{ code: "100" }] } }] }] },
    { CDCResponse: [{ QueryResponse: [{ Invoice: [{ Id: "8801" }], maxResults: 1, totalCount: 2 }] }] },
  ];
  try {
    for (const value of badCdc) { invoiceCdcReply = value; const reads = requests.length, fixedNow = oldClock() + ++cdcClockStep * 6 * 60_000; Date.now = () => fixedNow; await assert.rejects(pollChanges(), /checkpoint/); assert.equal(requests.length, reads + 1); assert.equal((await call(owner, "GET", "/quickbooks/status")).connection.lastCdcAt, oldCheckpoint); assert.equal((await read()).paidAmount, 500); invoiceCdcFaultEnvelopesHeld++; }
    invoiceCdcReply = { CDCResponse: [{ QueryResponse: [{}], size: 0 }], time: "2026-12-15T12:00:00Z" }; const fixedNow = oldClock() + ++cdcClockStep * 6 * 60_000; Date.now = () => fixedNow; await pollChanges(); assert.notEqual((await call(owner, "GET", "/quickbooks/status")).connection.lastCdcAt, oldCheckpoint); invoiceCdcDocumentedEmptyAdvanced = true;
  } finally { Date.now = oldClock; }
  checks.push("Payment removal/reapplication recovers exact cash;5 fault/partial Invoice/Payment CDC envelopes hold checkpoint in normal Owner status HTTP, documented empty advances");
  const entered = barrier(), release = barrier();
  onInvoiceRead = async () => { entered.release(); await release.promise; };
  const inFlight = importInvoice(source.Id, connection); const observed = inFlight.then(() => null, failure => failure as Error);
  await bounded(entered.promise);
  const fresh = await read();
  await call(ownerB, "PATCH", `/invoices/${invoice.id}`, { expectedEditVersion: fresh.editVersion, notes: "Newer Owner note during provider read" });
  release.release(); const outcome = await bounded(observed); assert.match(outcome?.message ?? "", /local invoice changed/); onInvoiceRead = undefined;
  assert.equal((await read()).notes, "Newer Owner note during provider read");
  assert.ok(pool.totalCount <= 2); checks.push("real max-two pool preserves a normal Owner note across an in-flight provider read without deadlock");
  const queue = await db.select().from(quickbooksSyncJobsTable);
  assert.ok(queue.length > 0 && queue.every(row => row.status === "pending_approval" && row.attempts === 0 && !row.approvedAt));
  assert.equal(forbiddenProviderWrites, 0); assert.equal(externalNetworkRequests, 0);
  assert.equal((await db.select().from(invoicesTable)).length, 2);
  console.log(JSON.stringify({ invoiceSettlementNative: "passed", checks, checkCount: checks.length, actualPostgreSQL: true, actualOwnerAuthAndHttp: true, syntheticProviderTransport: true, testLinkagePrerequisitesSeeded: true, genuineProviderVerified: false, applicationPoolMaximum: 2, distinctBackendPids: pids, providerReads: requests.length, invoiceCdcFaultEnvelopesHeld, invoiceCdcDocumentedEmptyAdvanced, forbiddenProviderWrites, externalNetworkRequests, queuedRowsUnapproved: queue.length, schema: "0034_quickbooks_refund_reconciliation", wholeCaseGradeChanged: false }));
} finally {
  globalThis.fetch = originalFetch;
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await closeWorkspaceConnections();
}
