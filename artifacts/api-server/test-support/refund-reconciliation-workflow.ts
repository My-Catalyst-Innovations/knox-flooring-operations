/** Actual PostgreSQL, normal auth/CSRF/routes/worker. All provider responses and
 * OAuth prerequisites are synthetic. The reviewed external owner migrates/stops/disposes. */
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import request from "supertest";
import { eq } from "drizzle-orm";
import { auditEventsTable, closeWorkspaceConnections, db, invoicesTable, pool, quickbooksConnectionsTable, quickbooksEntityMappingsTable, quickbooksRefundReviewsTable, quickbooksSettlementSourcesTable, quickbooksSettlementVersionsTable, quickbooksSyncJobsTable, usersTable } from "@workspace/db";
import app from "../src/app";
import { hashPassword } from "../src/lib/auth";
import { encryptSecret, replaceQuickBooksConnection } from "../src/lib/quickbooks";
import { importInvoice, pollCustomerSettlementChanges, processWebhookInbox } from "../src/lib/quickbooks-worker";
import { importCustomerSettlement } from "../src/lib/quickbooks-customer-settlements";

const url = new URL(process.env.DATABASE_URL!);
assert.equal(url.hostname, "127.0.0.1"); assert.match(url.pathname, /^\/qbo_refund_[a-f0-9]{32}$/);
assert.equal(process.env.CATALYST_ISOLATED_TEST, "true"); assert.equal(process.env.BACKGROUND_WORKERS_ENABLED, "false"); assert.equal(process.env.DEMO_MODE, "false");
assert.ok(process.env.QUICKBOOKS_WEBHOOK_VERIFIER && process.env.QUICKBOOKS_ENCRYPTION_KEY);
const origin = new URL(process.env.APP_BASE_URL!); assert.equal(origin.hostname, "127.0.0.1"); pool.options.max = 2;
const checks: string[] = [], originalFetch = globalThis.fetch, receipts = new Map<string, any>();
let providerReads = 0, providerWrites = 0, externalRequests = 0, invoiceHook: (() => Promise<void>) | undefined;
const refundHooks = new Map<string, () => Promise<void>>();
let cdcReply: unknown = { CDCResponse: [{ QueryResponse: [{ CreditMemo: [{ Id: "8810" }], RefundReceipt: [{ Id: "9001" }] }] }] };
let cdcFaultEnvelopesHeld = 0, cdcDocumentedEmptyAdvanced = false;
const invoiceSource = { Id: "8801", SyncToken: "1", CustomerRef: { value: "9101" }, CurrencyRef: { value: "USD" }, TotalAmt: 3190, Deposit: 1000, Balance: 1590, LinkedTxn: [{ TxnType: "Payment", TxnId: "8802" }, { TxnType: "Payment", TxnId: "8803" }], MetaData: { LastUpdatedTime: "2026-12-15T11:00:00Z" } };
const otherInvoiceSource = { Id: "8804", SyncToken: "1", CustomerRef: { value: "9101" }, CurrencyRef: { value: "USD" }, TotalAmt: 100, Deposit: 100, Balance: 0, LinkedTxn: [], MetaData: { LastUpdatedTime: "2026-12-15T11:00:00Z" } };
const source = (id: string, total: number) => ({ Id: id, SyncToken: "0", CustomerRef: { value: "9101" }, CurrencyRef: { value: "USD" }, TotalAmt: total, TxnDate: "2026-12-15", DocNumber: "SYNTHETIC-RF-" + id, DepositToAccountRef: { value: "35" }, Line: [{ Id: "1", Amount: total, DetailType: "SalesItemLineDetail", SalesItemLineDetail: { ItemRef: { value: "7" }, Qty: 1 } }] });
for (const [id, total] of [["9001", 50], ["9002", 80], ["9003", 20], ["9004", 10]] as const) receipts.set(id, source(id, total));
globalThis.fetch = (async (input: any, options: RequestInit = {}) => {
  const remote = new URL(String(input)); if ((options.method ?? "GET").toUpperCase() !== "GET") { providerWrites++; throw Error("Native refund fixture forbids provider writes"); }
  if (remote.origin !== "https://sandbox-quickbooks.api.intuit.com" || !remote.pathname.startsWith("/v3/company/777/")) { externalRequests++; throw Error("Native refund fixture forbids external requests"); }
  providerReads++; const route = remote.pathname.slice("/v3/company/777".length);
  if (route.startsWith("/refundreceipt/")) { const id = route.split("/").at(-1)!, value = receipts.get(id); assert.ok(value, "Synthetic source is absent"); const captured = structuredClone(value); await refundHooks.get(id)?.(); return Response.json({ RefundReceipt: captured }); }
  if (route === "/invoice/8801") { await invoiceHook?.(); return Response.json({ Invoice: structuredClone(invoiceSource) }); }
  if (route === "/invoice/8804") return Response.json({ Invoice: structuredClone(otherInvoiceSource) });
  if (route === "/payment/8802") return Response.json({ Payment: { Id: "8802", CustomerRef: { value: "9101" }, CurrencyRef: { value: "USD" }, TotalAmt: 500, TxnDate: "2026-12-10", PaymentRefNum: "SYNTHETIC-CASH500", Line: [{ Amount: 500, LinkedTxn: [{ TxnId: "8801", TxnType: "Invoice" }] }] } });
  if (route === "/payment/8803") return Response.json({ Payment: { Id: "8803", CustomerRef: { value: "9101" }, CurrencyRef: { value: "USD" }, TotalAmt: 0, TxnDate: "2026-12-10", Line: [{ Amount: 100, LinkedTxn: [{ TxnId: "8801", TxnType: "Invoice" }] }, { Amount: 100, LinkedTxn: [{ TxnId: "8810", TxnType: "CreditMemo" }] }] } });
  if (route === "/creditmemo/8810") return Response.json({ CreditMemo: { Id: "8810", SyncToken: "0", CustomerRef: { value: "9101" }, CurrencyRef: { value: "USD" }, TotalAmt: 100, RemainingCredit: 0, TxnDate: "2026-12-10", DocNumber: "SYNTHETIC-CREDIT100" } });
  if (route === "/preferences") return Response.json({ Preferences: { CurrencyPrefs: { MultiCurrencyEnabled: false } } });
  if (route === "/customer/9101") return Response.json({ Customer: { Id: "9101", CurrencyRef: { value: "USD" } } });
  if (route === "/cdc") return Response.json(cdcReply);
  if (route === "/query") { const id = /Id = '([0-9]+)'/.exec(remote.searchParams.get("query") ?? "")?.[1]; assert.ok(id); return Response.json({ QueryResponse: receipts.has(id) ? { RefundReceipt: [structuredClone(receipts.get(id))] } : {} }); }
  throw Error("Unexpected synthetic provider GET: " + route);
}) as typeof fetch;
const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
type Actor = { cookie: string; csrf: string };
const password = "Synthetic-" + randomUUID(), prefix = "/quickbooks/customer-settlements";
const http = (actor: Actor, method: string, route: string) => { const call = (request(server) as any)[method.toLowerCase()]("/api" + route).set("Host", origin.host).set("Origin", origin.origin).set("Cookie", actor.cookie); return method === "GET" ? call : call.set("x-csrf-token", actor.csrf); };
const call = async (actor: Actor, method: string, route: string, value?: unknown, status = 200) => { const response = await (value === undefined ? http(actor, method, route) : http(actor, method, route).send(value)); assert.equal(response.status, status, `${method} ${route}: ${JSON.stringify(response.body)}`); return response.body; };
async function login(email: string) { const result = await request(server).post("/api/auth/login").set("Host", origin.host).set("Origin", origin.origin).send({ email, password }); assert.equal(result.status, 200); return { cookie: result.headers["set-cookie"][0].split(";")[0], csrf: result.body.csrfToken }; }
const barrier = () => { let release!: () => void; return { promise: new Promise<void>(resolve => { release = resolve; }), release: () => release() }; };
async function bounded<T>(value: Promise<T>, label: string) { let timer: ReturnType<typeof setTimeout>; try { return await Promise.race([value, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error(label + " exceeded6seconds")), 6000); })]); } finally { clearTimeout(timer!); } }
const releases: Array<() => void> = [];
try {
  assert.equal((await db.select().from(usersTable)).length, 0);
  const now = new Date().toISOString(), hash = await hashPassword(password);
  for (const role of ["owner", "sales", "operations", "installer"] as const) await db.insert(usersTable).values({ id: randomUUID(), email: `${role}@refund-fixture.example.invalid`, passwordHash: hash, name: "Synthetic " + role, role, createdAt: now, updatedAt: now });
  const [one, two] = await Promise.all([pool.connect(), pool.connect()]); const pids = [Number((await one.query("select pg_backend_pid() pid")).rows[0].pid), Number((await two.query("select pg_backend_pid() pid")).rows[0].pid)]; one.release(); two.release(); assert.equal(new Set(pids).size, 2);
  const owner = await login("owner@refund-fixture.example.invalid"), ownerB = await login("owner@refund-fixture.example.invalid");
  await request(server).get("/api" + prefix).set("Host", origin.host).expect(401);
  await request(server).post("/api" + prefix + "/import-source").set("Host", origin.host).set("Origin", origin.origin).set("Cookie", owner.cookie).send({}).expect(403);
  for (const role of ["sales", "operations", "installer"]) { const actor = await login(`${role}@refund-fixture.example.invalid`); await call(actor, "GET", prefix, undefined, 403); await call(actor, "POST", prefix + "/import-source", {}, 403); }
  await call(ownerB, "POST", "/auth/persona", { role: "sales" }); await call(ownerB, "GET", prefix, undefined, 403); await call(ownerB, "POST", "/auth/persona", { role: null });
  checks.push("real Owner/Sales/Operations/Installer login, actual role-preview denial and financial CSRF boundary");
  const customer = await call(owner, "POST", "/customers", { name: "Fictional refund customer" }, 201);
  const job = await call(owner, "POST", "/jobs", { customerId: customer.id, customerName: customer.name, phone: "", email: "", address: "", city: "Knoxville", flooringType: "Carpet", rooms: [], squareFootage: 0, crewAssigned: "", materialStatus: "Not Ordered", laborEstimate: 0, materialEstimate: 0, estRevenue: 0, estGrossProfit: 0, grossMarginPct: 0, notes: "Fictional isolated refund fixture", priorityLevel: "Low", riskLevel: "Low", status: "New Lead" }, 201);
  const invoice = await call(owner, "POST", "/invoices", { requestKey: randomUUID(), jobId: job.id, customerName: customer.name, status: "Sent", issueDate: "2026-12-10", dueDate: "2027-01-09", taxAmount: 290, discountAmount: 100, depositAmount: 1000, notes: "Original refund note", lineItems: [{ id: randomUUID(), description: "Fictional labor", category: "Labor", quantity: 1, unitPrice: 3000 }] }, 201);
  const connectionValues = (id: string, realmId = "777") => ({ id, realmId, environment: "sandbox", companyName: "Synthetic refund fixture", encryptedAccessToken: encryptSecret("synthetic-access"), encryptedRefreshToken: encryptSecret("synthetic-refresh"), accessTokenExpiresAt: "2099-01-01T00:00:00Z", refreshTokenExpiresAt: "2099-02-01T00:00:00Z", status: "connected", createdAt: now, updatedAt: now });
  const [company] = await db.insert(quickbooksConnectionsTable).values(connectionValues(randomUUID())).returning();
  await db.insert(quickbooksEntityMappingsTable).values([{ entityType: "customer", localId: job.id, quickbooksId: "9101" }, { entityType: "invoice", localId: invoice.id, quickbooksId: "8801" }].map(row => ({ ...row, id: randomUUID(), realmId: "777", environment: "sandbox", status: "linked", createdAt: now, updatedAt: now })));
  await importInvoice("8801", company);
  const read = async (id = invoice.id) => (await call(owner, "GET", "/invoices")).find((row: any) => row.id === id);
  const importSource = (id: string) => call(owner, "POST", prefix + "/import-source", { connectionId: company.id, entityType: "RefundReceipt", providerId: id });
  const row = await importSource("9001"), beforeRefund = await read(); assert.equal(row.unallocatedCents, 5000); assert.deepEqual([beforeRefund.paidAmount, beforeRefund.creditedAmount, beforeRefund.refundedAmount, beforeRefund.balanceAmount], [500, 100, 0, 1590]);
  checks.push("normal Owner exact-source import persists independent refund50 unallocated; verified cash500/credit100/due1590 unchanged");
  const input = (target = invoice.id, amount = 5000) => ({ connectionId: company.id, invoiceId: target, amountCents: amount, decision: "associate", reason: "Reviewed fictional source and exact source/provider/invoice worksheet", requestKey: randomUUID() });
  const preview = (id: string, value: any) => call(owner, "POST", `${prefix}/${id}/review-preview`, value);
  const approve = (actor: Actor, id: string, value: any, view: any, status = 200) => call(actor, "POST", `${prefix}/${id}/reviews`, { ...value, fingerprint: view.fingerprint }, status);
  delete (invoiceSource as any).CurrencyRef; delete receipts.get("9001").CurrencyRef;
  const first = input(), firstPreview = await preview(row.id, first), firstReceipt = await approve(owner, row.id, first, firstPreview);
  const reviewed = await read(); assert.deepEqual([reviewed.paidAmount, reviewed.creditedAmount, reviewed.refundedAmount, reviewed.balanceAmount], [500, 100, 50, 1590]);
  const publicJob = await call(owner, "GET", `/public/jobs/${job.shareToken}`); assert.deepEqual([publicJob.balance.paidTotal, publicJob.balance.creditedTotal, publicJob.balance.refundedTotal, publicJob.balance.outstanding], [1450, 100, 50, 1590]); assert.ok(!JSON.stringify(publicJob).includes(first.reason));
  const readsBeforeReplay = providerReads; assert.equal((await approve(ownerB, row.id, first, firstPreview)).id, firstReceipt.id); assert.equal(providerReads, readsBeforeReplay); await approve(owner, row.id, { ...first, amountCents: 4000 }, firstPreview, 409); await approve(owner, row.id, first, { ...firstPreview, fingerprint: "e".repeat(64) }, 409);
  checks.push("normal explicit local association with fresh single-currency customer proof and omitted Invoice.CurrencyRef keeps grosscash1500/credit100/refund50/netcash1450 and native debt1590; immutable exact-key receipt replay with private reasons excluded from public DTO");
  const raw = JSON.stringify([{ specversion: "1.0", id: "synthetic-refund-event", source: "synthetic-qbo", type: "qbo.refundreceipt.updated.v1", intuitaccountid: "777", intuitentityid: "9001" }]), signature = createHmac("sha256", process.env.QUICKBOOKS_WEBHOOK_VERIFIER!).update(raw).digest("base64");
  for (const signed of [signature, signature, "invalid"]) await request(server).post("/api/quickbooks/webhook").set("Host", origin.host).set("Origin", origin.origin).set("Content-Type", "application/json").set("intuit-signature", signed).send(raw).expect(signed === "invalid" ? 401 : 200);
  await processWebhookInbox(); await pollCustomerSettlementChanges(); const [polled] = await db.select().from(quickbooksConnectionsTable); assert.ok(polled.lastSettlementCdcAt); assert.equal(polled.lastCdcAt, null); assert.equal((await db.select().from(quickbooksSettlementSourcesTable)).filter(value => value.entityType === "CreditMemo").length, 1);
  assert.equal(Number((await pool.query("select count(*) n from quickbooks_webhook_events where status='processed'")).rows[0].n), 1);
  assert.equal((await db.select().from(quickbooksSettlementVersionsTable).where(eq(quickbooksSettlementVersionsTable.sourceId, row.id))).length, 1);
  const cdcCheckpoint = polled.lastSettlementCdcAt, originalClock = Date.now; let clockStep = 0;
  const badCdc = [
    { CDCResponse: [{ QueryResponse: [{}] }], Fault: { Error: [{ code: "100" }] } },
    { CDCResponse: [{ QueryResponse: [{}], Fault: { Error: [{ code: "100" }] } }] },
    { CDCResponse: [{ QueryResponse: [{ Fault: { Error: [{ code: "100" }] } }] }] },
    { CDCResponse: [{ QueryResponse: [{ RefundReceipt: [{ Id: "9001" }] }, { Fault: { Error: [{ code: "100" }] } }] }] },
    { CDCResponse: [{ QueryResponse: [{ RefundReceipt: [{ Id: "9001" }], maxResults: 1, totalCount: 2 }] }] },
  ];
  try {
    for (const value of badCdc) { cdcReply = value; const reads = providerReads; const fixedNow = originalClock() + ++clockStep * 6 * 60_000; Date.now = () => fixedNow; await assert.rejects(pollCustomerSettlementChanges(), /checkpoint/); assert.equal(providerReads, reads + 1); assert.equal((await call(owner, "GET", prefix)).coverageSince, cdcCheckpoint); cdcFaultEnvelopesHeld++; }
    cdcReply = { CDCResponse: [{ QueryResponse: [{}], size: 0 }], time: "2026-12-15T12:00:00Z" }; const fixedNow = originalClock() + ++clockStep * 6 * 60_000; Date.now = () => fixedNow; await pollCustomerSettlementChanges(); assert.notEqual((await call(owner, "GET", prefix)).coverageSince, cdcCheckpoint); cdcDocumentedEmptyAdvanced = true;
  } finally { Date.now = originalClock; }
  checks.push("actual signed refund webhook/CDC recover once; all5 Fault/partial envelopes preserve the checkpoint in normal Owner HTTP readback, documented empty advances, Invoice/Payment cursor unchanged");
  const edited = receipts.get("9001"); edited.SyncToken = "1"; edited.TotalAmt = 40; edited.Line[0].Amount = 40; await importSource("9001"); assert.equal((await read()).refundedAmount, 50); assert.equal((await call(owner, "GET", `${prefix}/${row.id}`)).reviewRequired, true);
  const correction = input(invoice.id, 4000); await approve(owner, row.id, correction, await preview(row.id, correction)); receipts.delete("9001"); await importCustomerSettlement("RefundReceipt", "9001", company, { deleted: true, observation: "synthetic_native_cdc_delete" }); assert.equal((await read()).refundedAmount, 40);
  const revoke = { ...input(invoice.id, 0), decision: "revoke", reason: "Removed the local association after reviewing the deleted source" }; await approve(owner, row.id, revoke, await preview(row.id, revoke)); assert.deepEqual([(await read()).refundedAmount, (await read()).balanceAmount, (await read()).paidAmount], [0, 1590, 500]);
  checks.push("source edit/deletion keep lastconfirmed refund/history held; explicit re-review and revoke preserve cash, tax/discount/deposit and native amount due");
  const second = await call(owner, "POST", "/invoices", { requestKey: randomUUID(), jobId: job.id, customerName: customer.name, status: "Sent", depositAmount: 100, lineItems: [{ id: randomUUID(), description: "Separate fictional deposit invoice", category: "Labor", quantity: 1, unitPrice: 100 }] }, 201);
  await db.insert(quickbooksEntityMappingsTable).values({ id: randomUUID(), entityType: "invoice", localId: second.id, quickbooksId: "8804", realmId: "777", environment: "sandbox", status: "linked", createdAt: now, updatedAt: now }); await importInvoice("8804", company);
  const capacity = await importSource("9002"), a = input(invoice.id, 4000), b = input(second.id, 6000), pa = await preview(capacity.id, a), pb = await preview(capacity.id, b);
  const bothEntered = barrier(), releaseBoth = barrier(); releases.push(releaseBoth.release); let remaining = 2; refundHooks.set("9002", async () => { if (--remaining === 0) bothEntered.release(); await releaseBoth.promise; });
  const start = (actor: Actor, value: any, view: any) => Promise.resolve(http(actor, "POST", `${prefix}/${capacity.id}/reviews`).send({ ...value, fingerprint: view.fingerprint }));
  const racing = Promise.all([start(owner, a, pa), start(ownerB, b, pb)]); await bounded(bothEntered.promise, "two-source-read barrier"); releaseBoth.release(); const raced = await bounded(racing, "two Owner refund race"); refundHooks.delete("9002"); assert.deepEqual(raced.map(result => result.status).sort(), [200, 409]);
  const winner = raced[0].status === 200 ? a : b, loser = raced[0].status === 200 ? b : a, retry = { ...loser, amountCents: 8000 - winner.amountCents, requestKey: randomUUID() }; await approve(owner, capacity.id, retry, await preview(capacity.id, retry));
  assert.equal((await call(owner, "GET", `${prefix}/${capacity.id}`)).allocatedCents, 8000);
  checks.push("real max2/twoOwner last-capacity race returns one200/one409; explicit revised retry allocates exactly80 once across two invoices");
  const noteSource = await importSource("9003"), entered = barrier(), releaseRead = barrier(); releases.push(releaseRead.release); const beforeNote = await read(); invoiceHook = async () => { entered.release(); await releaseRead.promise; };
  const heldPreview = Promise.resolve(http(owner, "POST", `${prefix}/${noteSource.id}/review-preview`).send(input())); await bounded(entered.promise, "invoice read before Owner note"); await call(ownerB, "PATCH", `/invoices/${invoice.id}`, { expectedEditVersion: beforeNote.editVersion, notes: "Newer normal Owner note during refund-source review" }); releaseRead.release(); assert.equal((await bounded(heldPreview, "stale refund preview")).status, 409); invoiceHook = undefined;
  assert.equal((await read()).notes, "Newer normal Owner note during refund-source review");
  checks.push("normal Owner note completes while refund provider read waits; stale preview is actionable409, no overwrite/hang under max2");
  await assert.rejects(pool.query("update quickbooks_settlement_versions set reference=reference"), /immutable/); await assert.rejects(pool.query("delete from quickbooks_refund_reviews"), /immutable/);
  const history = await call(owner, "GET", `/invoices/${invoice.id}/settlement-history`); assert.ok(history.paymentHistory.length && history.refundReviews.length);
  checks.push("real PostgreSQL rejects source-version/review rewriting; normal Owner history retains separate cash/credit/refund identities and decisions");
  const readEntered = barrier(), releaseImport = barrier(); releases.push(releaseImport.release); refundHooks.set("9004", async () => { readEntered.release(); await releaseImport.promise; });
  const inFlight = Promise.resolve(http(owner, "POST", prefix + "/import-source").send({ connectionId: company.id, entityType: "RefundReceipt", providerId: "9004" })); await bounded(readEntered.promise, "source read before reconnect"); await replaceQuickBooksConnection(connectionValues(randomUUID(), "888")); releaseImport.release(); assert.equal((await bounded(inFlight, "reconnected source import")).status, 409); refundHooks.delete("9004");
  assert.equal((await call(owner, "GET", `${prefix}/${row.id}`)).realmId, "777"); assert.deepEqual((await call(owner, "GET", prefix)).rows, []); assert.equal((await db.select().from(quickbooksSettlementSourcesTable)).filter(value => value.providerId === "9004").length, 0);
  checks.push("in-flight source response cannot cross reconnect/realm replacement; old immutable company history remains readable");
  const queued = await db.select().from(quickbooksSyncJobsTable); assert.ok(queued.length && queued.every(row => row.status === "pending_approval" && row.attempts === 0 && !row.approvedAt)); assert.equal(providerWrites, 0); assert.equal(externalRequests, 0); assert.ok(pool.totalCount <= 2);
  assert.equal(Number((await pool.query("select count(*) n from inventory_movements")).rows[0].n), 0);
  assert.equal(Number((await pool.query("select count(*) n from products")).rows[0].n), 0);
  checks.push("all local work remains unapproved/unexported, no provider write/stock change/external request and no whole-case/genuine-provider claim");
  console.log(JSON.stringify({ refundReconciliationNative: "passed", checkCount: checks.length, checks, actualPostgreSQL: true, actualOwnerAuthAndHttp: true, applicationPoolMaximum: 2, distinctBackendPids: pids, syntheticProviderTransport: true, testIdentityAndOAuthPrerequisitesSeeded: true, genuineProviderVerified: false, providerReads, providerWrites, externalRequests, cdcFaultEnvelopesHeld, cdcDocumentedEmptyAdvanced, queuedUnapproved: queued.length, sourceRows: (await db.select().from(quickbooksSettlementSourcesTable)).length, sourceVersions: (await db.select().from(quickbooksSettlementVersionsTable)).length, reviewReceipts: (await db.select().from(quickbooksRefundReviewsTable)).length, auditRows: (await db.select().from(auditEventsTable)).length, schema: "0038_quickbooks_refund_reconciliation", wholeCaseGradeChanged: false }));
} finally {
  for (const release of releases) release(); invoiceHook = undefined; refundHooks.clear(); globalThis.fetch = originalFetch;
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); await closeWorkspaceConnections();
}
