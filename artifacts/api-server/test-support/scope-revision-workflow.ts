/** Synthetic native workflow; managed outer owner supplies a fresh migrated loopback DB.
 * No cluster, cloud resource, external provider or real customer is accessed here. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import path from "node:path";
import request from "supertest";
import { eq } from "drizzle-orm";
import {
  db,
  pool,
  closeWorkspaceConnections,
  usersTable,
  jobsTable,
  proposalsTable,
  invoicesTable,
  quickbooksSyncJobsTable,
  jobMaterialsTable,
} from "@workspace/db";
import app from "../src/app";
import { hashPassword } from "../src/lib/auth";

const database = new URL(
  process.env.DATABASE_URL ?? "postgresql://invalid/invalid",
);
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(database.hostname));
assert.match(database.pathname, /^\/scope_repair_[a-f0-9]{32}$/);
assert.equal(process.env.CATALYST_ISOLATED_TEST, "true");
assert.equal(process.env.BACKGROUND_WORKERS_ENABLED, "false");
assert.equal(process.env.DEMO_MODE, "false");
assert.equal(process.env.PLATFORM_ENABLED, "false");
const origin = new URL(process.env.APP_BASE_URL!);
assert.equal(origin.hostname, "127.0.0.1");
pool.options.max = 2;
const require = createRequire(path.join(process.cwd(), "lib/db/package.json")),
  { Client } = require("pg");
const control = new Client({
  connectionString: database.href,
  connectionTimeoutMillis: 8000,
  query_timeout: 8000,
});
let externalNetworkRequests = 0,
  forbiddenProviderWrites = 0;
const originalFetch = globalThis.fetch;
globalThis.fetch = (async () => {
  externalNetworkRequests++;
  forbiddenProviderWrites++;
  throw Error("Scope native fixture refuses all external fetch requests");
}) as typeof fetch;
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const checks: string[] = [],
  password = "Synthetic-" + randomUUID(),
  now = new Date().toISOString();
type Actor = { cookie: string; csrf: string; id: string };
const http = (actor: Actor | null, method: string, url: string) => {
  const call = (request(server) as any)
    [method.toLowerCase()]("/api" + url)
    .set("Host", origin.host)
    .set("Origin", origin.origin);
  if (actor) {
    call.set("Cookie", actor.cookie);
    if (method !== "GET") call.set("x-csrf-token", actor.csrf);
  }
  return call;
};
async function call(
  actor: Actor | null,
  method: string,
  url: string,
  body?: unknown,
  status = 200,
) {
  const r = await (body === undefined
    ? http(actor, method, url)
    : http(actor, method, url).send(body));
  assert.equal(r.status, status, `${method} ${url}: ${JSON.stringify(r.body)}`);
  return r.body;
}
async function actor(role: string, index: number) {
  const id = randomUUID(),
    email = `${role}${index}@scope-native.example.invalid`;
  await db.insert(usersTable).values({
    id,
    email,
    name: "Fictional " + role,
    role: role as any,
    passwordHash: await hashPassword(password),
    createdAt: now,
    updatedAt: now,
  });
  const r = await request(server)
    .post("/api/auth/login")
    .set("Host", origin.host)
    .set("Origin", origin.origin)
    .send({ email, password });
  assert.equal(r.status, 200);
  return {
    id,
    cookie: r.headers["set-cookie"][0].split(";")[0],
    csrf: r.body.csrfToken,
  };
}
async function row(table: any, id: string) {
  return (await db.select().from(table).where(eq(table.id, id)))[0] as any;
}
async function waitLocks(count: number) {
  const stop = Date.now() + 6000;
  for (;;) {
    const result = await control.query(
      "select count(*)::int n from pg_stat_activity where datname=current_database() and pid<>pg_backend_pid() and wait_event_type='Lock'",
    );
    if (result.rows[0].n >= count) return;
    assert.ok(
      Date.now() < stop,
      "Both actual application transactions must reach the controlled lock barrier",
    );
    await new Promise((r) => setTimeout(r, 25));
  }
}
async function concurrentOnJob(
  jobId: string,
  requests: (() => Promise<any>)[],
) {
  await control.query("BEGIN");
  await control.query("select id from jobs where id=$1 for update", [jobId]);
  const running = requests.map((fn) => fn());
  try {
    await waitLocks(requests.length);
  } finally {
    await control.query("COMMIT");
  }
  return Promise.all(running);
}
async function publicAccept(token: string) {
  const viewed = await call(null, "GET", "/public/quotes/" + token);
  assert.ok(["Sent", "Viewed"].includes(viewed.status));
  return call(null, "POST", "/public/quotes/" + token + "/accept", {
    revision: viewed.revision,
    signature: "Fictional customer signature",
  });
}
async function fixture(owner: Actor, label: string, decimal = false) {
  const customer = await call(
    owner,
    "POST",
    "/customers",
    { name: "Fictional scope " + label },
    201,
  );
  const revenue = decimal ? 1000.12 : 1000,
    cost = decimal ? 200.12 : 200,
    profit = decimal ? 599.88 : 600;
  const job = await call(
    owner,
    "POST",
    "/jobs",
    {
      customerId: customer.id,
      customerName: customer.name,
      phone: "",
      email: "",
      scopeOfWork: "Original customer-agreed installation",
      address: "100 Fictional Test Way",
      city: "Knoxville",
      flooringType: "Carpet",
      rooms: [],
      squareFootage: 100,
      crewAssigned: "Unassigned",
      materialStatus: "Not Ordered",
      laborEstimate: cost,
      materialEstimate: cost,
      estRevenue: revenue,
      estGrossProfit: profit,
      grossMarginPct: (profit / revenue) * 100,
      notes: "Isolated additional-scope fixture",
      priorityLevel: "Low",
      riskLevel: "Low",
      status: "Approved",
    },
    201,
  );
  await db
    .update(jobsTable)
    .set({
      actualRevenue: 300,
      actualMaterialCost: 80,
      actualLaborCost: 40,
      actualAddOnCost: 10,
    })
    .where(eq(jobsTable.id, job.id));
  const quote = await call(
    owner,
    "POST",
    "/proposals",
    {
      customerId: customer.id,
      jobId: job.id,
      customerName: customer.name,
      flooringType: "Carpet",
      projectLocation: job.address,
      scopeOfWork: "Original customer-agreed installation",
      roomList: [],
      expectedTimeline: "Office-reviewed fictional schedule",
      materialAssumptions: "Fictional original materials",
      exclusions: "Additional work separately reviewed",
      warrantyNote: "Fictional original warranty",
      estimatedPrice: revenue,
      totalSqFt: 100,
      lineItems: [
        {
          id: randomUUID(),
          name: "Original work",
          category: "Labor",
          unit: "job",
          quantity: 1,
          unitPrice: revenue,
        },
      ],
      depositType: "amount",
      depositValue: 200,
      paymentTerms: "Net 30",
      status: "Sent",
    },
    201,
  );
  await publicAccept(quote.shareToken);
  const invoice = await call(
    owner,
    "POST",
    "/invoices",
    {
      requestKey: randomUUID(),
      jobId: job.id,
      customerName: customer.name,
      status: "Sent",
      depositAmount: 200,
      lineItems: [
        {
          id: randomUUID(),
          description: "Original work",
          category: "Labor",
          quantity: 1,
          unitPrice: revenue,
        },
      ],
    },
    201,
  );
  return {
    job: await row(jobsTable, job.id),
    quote: await row(proposalsTable, quote.id),
    invoice: await row(invoicesTable, invoice.id),
  };
}
async function prepare(
  owner: Actor,
  f: any,
  requestKey = randomUUID(),
  price = 200,
) {
  const review = await call(owner, "GET", `/jobs/${f.job.id}/scope-revisions`);
  const body = {
    requestKey,
    baseProposalId: f.quote.id,
    expectedJobRevision: review.currentJobRevision,
    description: "Additional adjoining room installation",
    additionalPrice: price,
    additionalMaterialCost: 50,
    additionalLaborCost: 50,
    forecastReviewed: true,
  };
  const saved = await call(
    owner,
    "POST",
    `/jobs/${f.job.id}/scope-revisions`,
    body,
    201,
  );
  return { body, quote: saved.revision };
}
async function sendAndAccept(owner: Actor, addition: any) {
  const current = await row(proposalsTable, addition.quote.id);
  await call(owner, "PATCH", "/proposals/" + current.id, {
    revision: current.revision,
    status: "Sent",
  });
  await publicAccept(current.shareToken);
}
const applyRequest = (owner: Actor, id: string) => async () => {
  const r = await http(owner, "POST", "/proposals/" + id + "/convert").send({});
  return { status: r.status, body: r.body };
};
const invoicesFor = async (jobId: string) =>
  (await db.select().from(invoicesTable)).filter((i) => i.jobId === jobId);
try {
  await control.connect();
  assert.equal(
    (await db.select().from(usersTable)).length,
    0,
    "Fresh native database only",
  );
  const a = await actor("owner", 1),
    b = await actor("owner", 2),
    sales = await actor("sales", 1),
    operations = await actor("operations", 1),
    installer = await actor("installer", 1);
  const clients = await Promise.all([pool.connect(), pool.connect()]);
  const pids = await Promise.all(
    clients.map(async (c) =>
      Number((await c.query("select pg_backend_pid() pid")).rows[0].pid),
    ),
  );
  clients.forEach((c) => c.release());
  assert.notEqual(pids[0], pids[1]);
  const first = await fixture(a, "normal");
  const before = {
    job: structuredClone(first.job),
    quote: structuredClone(first.quote),
    invoice: structuredClone(first.invoice),
    materials: await db.select().from(jobMaterialsTable),
  };
  const addition = await prepare(a, first);
  assert.equal(addition.quote.status, "Draft");
  assert.equal(addition.quote.sourceCurrent, true);
  assert.equal(addition.quote.reviewedBy, a.id);
  assert.equal(addition.quote.expectedJobRevision, first.job.revision);
  assert.deepEqual(await row(jobsTable, first.job.id), before.job);
  assert.deepEqual(await row(proposalsTable, first.quote.id), before.quote);
  assert.deepEqual(await row(invoicesTable, first.invoice.id), before.invoice);
  checks.push(
    "actual Owner creates separate reviewed draft; original agreement/invoice/deposit/job actuals and stock unchanged",
  );
  for (const person of [sales, operations, installer]) {
    await call(
      person,
      "GET",
      `/jobs/${first.job.id}/scope-revisions`,
      undefined,
      403,
    );
    await call(
      person,
      "POST",
      `/jobs/${first.job.id}/scope-revisions`,
      addition.body,
      403,
    );
    await call(
      person,
      "POST",
      `/proposals/${addition.quote.id}/convert`,
      {},
      403,
    );
  }
  const safeQuotes = await call(sales, "GET", "/proposals");
  assert.deepEqual(
    safeQuotes.find((q: any) => q.id === addition.quote.id).estimateSnapshot,
    { controlledAdditionalScope: true },
  );
  await call(a, "POST", "/auth/persona", { role: "sales" });
  await call(a, "GET", `/jobs/${first.job.id}/scope-revisions`, undefined, 403);
  await call(a, "POST", "/auth/persona", { role: null });
  const noCsrf = await request(server)
    .post(`/api/jobs/${first.job.id}/scope-revisions`)
    .set("Host", origin.host)
    .set("Origin", origin.origin)
    .set("Cookie", a.cookie)
    .send(addition.body);
  assert.equal(noCsrf.status, 403);
  await call(
    a,
    "PATCH",
    `/proposals/${addition.quote.id}`,
    { status: "Accepted", signature: "Owner forged signature" },
    409,
  );
  await call(
    a,
    "POST",
    "/proposals",
    { estimateSnapshot: { scopeRevision: null } },
    409,
  );
  checks.push(
    "actual role/Owner-preview/CSRF boundaries and reserved acceptance metadata guards; Sales gets no reviewed private costs",
  );
  await sendAndAccept(a, addition);
  const same = await concurrentOnJob(first.job.id, [
    applyRequest(a, addition.quote.id),
    applyRequest(b, addition.quote.id),
  ]);
  assert.deepEqual(
    same.map((r) => r.status),
    [200, 200],
  );
  assert.equal(same[0].body.invoice.id, same[1].body.invoice.id);
  assert.equal(Math.round(same[0].body.invoice.total * 100), 20000);
  assert.equal((await invoicesFor(first.job.id)).length, 2);
  assert.deepEqual(await row(proposalsTable, first.quote.id), before.quote);
  assert.deepEqual(await row(invoicesTable, first.invoice.id), before.invoice);
  const current = await row(jobsTable, first.job.id);
  for (const field of [
    "actualRevenue",
    "actualMaterialCost",
    "actualLaborCost",
    "actualAddOnCost",
    "status",
    "stageHistory",
  ])
    assert.deepEqual(current[field], before.job[field]);
  assert.equal(Math.round(current.estRevenue * 100), 120000);
  assert.deepEqual(await db.select().from(jobMaterialsTable), before.materials);
  const invoiceQueue = (await db.select().from(quickbooksSyncJobsTable)).filter(
    (q) => q.localId === same[0].body.invoice.id,
  );
  assert.equal(invoiceQueue.length, 1);
  assert.equal(invoiceQueue[0].status, "pending_approval");
  checks.push(
    "two real concurrent Apply transactions create one delta invoice and one unapproved queue row, preserving original records and actuals",
  );
  const left = await fixture(a, "global-left"),
    right = await fixture(b, "global-right"),
    key = randomUUID();
  const lreview = await call(a, "GET", `/jobs/${left.job.id}/scope-revisions`),
    rreview = await call(b, "GET", `/jobs/${right.job.id}/scope-revisions`);
  const input = (f: any, review: any) => ({
    ...addition.body,
    requestKey: key,
    baseProposalId: f.quote.id,
    expectedJobRevision: review.currentJobRevision,
  });
  await control.query("select pg_advisory_lock(hashtextextended($1,0))", [
    JSON.stringify(["additional-scope", key]),
  ]);
  const originalRequests = [
    http(a, "POST", `/jobs/${left.job.id}/scope-revisions`)
      .send(input(left, lreview))
      .then((r: any) => r),
    http(b, "POST", `/jobs/${right.job.id}/scope-revisions`)
      .send(input(right, rreview))
      .then((r: any) => r),
  ];
  try {
    await waitLocks(2);
  } finally {
    await control.query("select pg_advisory_unlock(hashtextextended($1,0))", [
      JSON.stringify(["additional-scope", key]),
    ]);
  }
  const outcomes = await Promise.all(originalRequests);
  assert.deepEqual(outcomes.map((r) => r.status).sort(), [201, 409]);
  const duplicate = await control.query(
    "select count(*)::int n from proposals where estimate_snapshot->'scopeRevision'->>'requestKey'=$1",
    [key],
  );
  assert.equal(duplicate.rows[0].n, 1);
  checks.push(
    "global UUID advisory lock serializes two actual Owners on different jobs and refuses conflicting request reuse",
  );
  const distinct = await fixture(a, "distinct");
  const one = await prepare(a, distinct),
    two = await prepare(b, distinct);
  await sendAndAccept(a, one);
  await sendAndAccept(b, two);
  const competing = await concurrentOnJob(distinct.job.id, [
    applyRequest(a, one.quote.id),
    applyRequest(b, two.quote.id),
  ]);
  assert.deepEqual(competing.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await invoicesFor(distinct.job.id)).length, 2);
  assert.equal(
    Math.round((await row(jobsTable, distinct.job.id)).estRevenue * 100),
    120000,
  );
  checks.push(
    "two accepted additions reviewed against one baseline cannot both apply after the first changes its forecast",
  );
  const cents = await fixture(a, "cents", true),
    centAddition = await prepare(a, cents, randomUUID(), 200.12);
  assert.equal(centAddition.quote.sourceCurrent, true);
  assert.equal(centAddition.quote.additionalPrice, 200.12);
  await sendAndAccept(a, centAddition);
  const centResult = await call(
    a,
    "POST",
    `/proposals/${centAddition.quote.id}/convert`,
    {},
  );
  assert.equal(Math.round(centResult.invoice.total * 100), 20012);
  assert.equal(Math.round(centResult.job.estRevenue * 100), 120024);
  const replay = await call(
    a,
    "POST",
    `/jobs/${cents.job.id}/scope-revisions`,
    centAddition.body,
  );
  assert.equal(replay.replay, true);
  assert.equal(replay.revision.id, centAddition.quote.id);
  assert.equal(replay.revision.sourceCurrent, false);
  assert.equal((await invoicesFor(cents.job.id)).length, 2);
  checks.push(
    "actual REAL200.12 persisted quote/source fingerprints remain valid; exact lost-create replay returns the original after later job change",
  );
  const rollback = await fixture(a, "rollback"),
    rollbackAddition = await prepare(a, rollback);
  await sendAndAccept(a, rollbackAddition);
  const rollbackBefore = await row(jobsTable, rollback.job.id),
    proposalBefore = await row(proposalsTable, rollbackAddition.quote.id);
  await control.query(
    "CREATE FUNCTION scope_fixture_reject_queue() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Synthetic scope queue failure'; END $$",
  );
  await control.query(
    "CREATE TRIGGER scope_fixture_queue_failure BEFORE INSERT ON quickbooks_sync_jobs FOR EACH ROW WHEN (NEW.entity_type='invoice') EXECUTE FUNCTION scope_fixture_reject_queue()",
  );
  try {
    await call(
      a,
      "POST",
      `/proposals/${rollbackAddition.quote.id}/convert`,
      {},
      500,
    );
  } finally {
    await control.query(
      "DROP TRIGGER scope_fixture_queue_failure ON quickbooks_sync_jobs",
    );
    await control.query("DROP FUNCTION scope_fixture_reject_queue()");
  }
  assert.deepEqual(await row(jobsTable, rollback.job.id), rollbackBefore);
  assert.deepEqual(
    await row(proposalsTable, rollbackAddition.quote.id),
    proposalBefore,
  );
  assert.equal((await invoicesFor(rollback.job.id)).length, 1);
  checks.push(
    "real PostgreSQL queue-insert failure rolls back job forecast, delta invoice and conversion links atomically",
  );
  const stale = await fixture(a, "stale"),
    staleAddition = await prepare(a, stale);
  await sendAndAccept(a, staleAddition);
  await db
    .update(jobsTable)
    .set({
      address: "Changed fictional site",
      revision: stale.job.revision + 1,
    })
    .where(eq(jobsTable.id, stale.job.id));
  await call(
    a,
    "POST",
    `/proposals/${staleAddition.quote.id}/convert`,
    {},
    409,
  );
  assert.equal((await invoicesFor(stale.job.id)).length, 1);
  const cas = await fixture(a, "public-cas"),
    casAddition = await prepare(a, cas);
  const draft = await row(proposalsTable, casAddition.quote.id);
  await call(a, "PATCH", `/proposals/${draft.id}`, {
    revision: draft.revision,
    status: "Sent",
  });
  const publicQuote = await call(
    null,
    "GET",
    "/public/quotes/" + draft.shareToken,
  );
  assert.ok(!("estimateSnapshot" in publicQuote));
  assert.ok(!JSON.stringify(publicQuote).includes("additionalMaterialCost"));
  await call(
    null,
    "POST",
    `/public/quotes/${draft.shareToken}/accept`,
    { revision: publicQuote.revision - 1, signature: "Fictional customer" },
    409,
  );
  await control.query("BEGIN");
  await control.query("select id from proposals where id=$1 for update", [
    draft.id,
  ]);
  const accepts = [
    http(null, "POST", `/public/quotes/${draft.shareToken}/accept`)
      .send({
        revision: publicQuote.revision,
        signature: "Fictional customer A",
      })
      .then((r: any) => r),
    http(null, "POST", `/public/quotes/${draft.shareToken}/accept`)
      .send({
        revision: publicQuote.revision,
        signature: "Fictional customer B",
      })
      .then((r: any) => r),
  ];
  try {
    await waitLocks(2);
  } finally {
    await control.query("COMMIT");
  }
  assert.deepEqual(
    (await Promise.all(accepts)).map((r) => r.status).sort(),
    [200, 409],
  );
  checks.push(
    "changed visible site prevents apply; public stale and simultaneous signatures obey actual row revision CAS without private costs",
  );
  assert.equal(externalNetworkRequests, 0);
  assert.equal(forbiddenProviderWrites, 0);
  assert.equal(checks.length, 8);
  assert.ok(pool.totalCount <= 2);
  console.log(
    JSON.stringify({
      scopeRevisionNative: "passed",
      checkCount: checks.length,
      checks,
      actualPostgreSQL: true,
      actualOwnerAuthAndHttp: true,
      applicationPoolMaximum: 2,
      distinctBackendPids: pids,
      externalNetworkRequests,
      forbiddenProviderWrites,
      schema: "0037_invoice_verified_credits",
      wholeCaseGradeChanged: false,
      providerVerified: false,
    }),
  );
} finally {
  globalThis.fetch = originalFetch;
  await control.end().catch(() => {});
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  await closeWorkspaceConnections();
}
