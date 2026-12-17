import express from "express";
import cookieParser from "cookie-parser";
import request from "supertest";
import { getTableName, getTableColumns } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({
  session: null as any,
  rows: {} as Record<string, any[]>,
  tx: {} as any,
  writes: [] as string[],
  locks: [] as string[],
  sql: [] as string[],
  lockKeys: [] as unknown[],
}));
vi.mock("@workspace/db", async () => ({
  ...(await import("../../../../lib/db/src/schema")),
  db: {
    select: (...args: any[]) => state.tx.select(...args),
    transaction: async (fn: any) => {
      const before = structuredClone(state.rows);
      try {
        return await fn(state.tx);
      } catch (e) {
        state.rows = before;
        throw e;
      }
    },
  },
}));
vi.mock("../lib/auth", () => ({
  SESSION_COOKIE: "session",
  getSession: async () => state.session,
}));
vi.mock("../lib/quickbooks-queue", () => ({ queueQuickBooksReview: vi.fn() }));
import { requireAuth, enforceRoleAccess } from "../middlewares/auth";
import scopeRouter from "./job-scope-revisions";
import proposalsRouter from "./proposals";
import { convertProposal } from "../lib/conversions";
import {
  assertControlledProposalPatch,
  assertNoReservedScopeInput,
  presentProposalForRole,
} from "../lib/scope-revisions";
import { proposalsTable, jobsTable } from "@workspace/db";
const app = express().use(
  express.json(),
  cookieParser(),
  (req, _res, next) => {
    req.log = { error: vi.fn(), warn: vi.fn() } as any;
    next();
  },
  requireAuth,
  enforceRoleAccess,
  scopeRouter,
  proposalsRouter,
);
const dialect = new PgDialect(),
  now = "2026-12-15T12:00:00.000Z";
const defaults = (table: any, data: any) =>
  Object.fromEntries([
    ...Object.entries(getTableColumns(table)).map(([k, col]: any) => [
      k,
      col.default !== undefined && typeof col.default !== "function"
        ? col.default
        : null,
    ]),
    ...Object.entries(data),
  ]);
function match(table: string, predicate: any, row: any) {
  if (!predicate) return true;
  const q = dialect.sqlToQuery(predicate);
  if (q.sql.includes("->'scopeRevision'"))
    return row.estimateSnapshot?.scopeRevision?.requestKey === q.params[0];
  const tests = [
    ...q.sql.matchAll(
      new RegExp('"' + table + '"\\."([a-z_]+)" = \\$(\\d+)', "g"),
    ),
  ].map((m) => {
    const key = m[1].replace(/_([a-z])/g, (_s, c) => c.toUpperCase());
    return row[key] === q.params[Number(m[2]) - 1];
  });
  return q.sql.includes(" or ") ? tests.some(Boolean) : tests.every(Boolean);
}
function chain(tableObj: any, mode: string, fields?: any) {
  const table = getTableName(tableObj);
  let predicate: any,
    values: any,
    take = Infinity,
    done: any;
  const run = () => {
    if (done) return done;
    let rows = (state.rows[table] ??= [])
      .filter((row) => match(table, predicate, row))
      .slice(0, take);
    if (mode === "insert") {
      rows = (Array.isArray(values) ? values : [values]).map((v) =>
        defaults(tableObj, v),
      );
      state.rows[table].push(...rows);
      state.writes.push(table);
    }
    if (mode === "update") {
      rows = rows.map((r) => {
        Object.assign(r, values);
        return r;
      });
      state.writes.push(table);
    }
    return (done = rows.map((row) =>
      fields
        ? Object.fromEntries(
            Object.entries(fields).map(([key, col]: any) => [
              key,
              row[
                col.name.replace(/_([a-z])/g, (_s: string, c: string) =>
                  c.toUpperCase(),
                )
              ],
            ]),
          )
        : { ...row },
    ));
  };
  const q: any = {
    where(v: any) {
      predicate = v;
      return q;
    },
    limit(v: number) {
      take = v;
      return q;
    },
    for() {
      state.locks.push(table);
      return q;
    },
    values(v: any) {
      values = v;
      return q;
    },
    set(v: any) {
      values = v;
      return q;
    },
    returning() {
      return q;
    },
    onConflictDoNothing() {
      return q;
    },
    then(resolve: any, reject: any) {
      return Promise.resolve().then(run).then(resolve, reject);
    },
  };
  return q;
}
const body = {
  requestKey: "11111111-1111-4111-8111-111111111111",
  baseProposalId: "original",
  expectedJobRevision: 3,
  description: "Additional trim installation",
  additionalPrice: 200,
  additionalMaterialCost: 50,
  additionalLaborCost: 50,
  forecastReviewed: true,
};
const call = (data: any = body) =>
  request(app)
    .post("/jobs/job/scope-revisions")
    .set("x-csrf-token", "csrf")
    .send(data);
const apply = (id: string) =>
  convertProposal(state.tx, id, {
    actorUserId: "owner",
    scopeOwnerAuthorized: true,
  });
function accept(id: string) {
  Object.assign(
    state.rows.proposals.find((r) => r.id === id),
    {
      status: "Accepted",
      acceptedAt: now,
      signature: "Fictional customer",
      revision: 3,
    },
  );
}
beforeEach(() => {
  state.session = {
    user: {
      id: "owner",
      name: "Owner",
      email: "test@example.invalid",
      role: "owner",
    },
    session: { csrfToken: "csrf", previewRole: null },
  };
  state.writes = [];
  state.locks = [];
  state.sql = [];
  state.lockKeys = [];
  state.rows = {
    jobs: [
      defaults(jobsTable, {
        id: "job",
        jobNumber: "J-1",
        customerId: "customer",
        siteId: null,
        customerName: "Fictional Customer",
        flooringType: "Luxury Vinyl Plank (LVP)",
        revision: 3,
        scopeOfWork: "Original scope",
        estRevenue: 1000,
        materialEstimate: 200,
        laborEstimate: 200,
        estGrossProfit: 600,
        status: "In Progress",
        materialStatus: "Ready",
        priorityLevel: "Normal",
        riskLevel: "Low",
        actualRevenue: 300,
        actualMaterialCost: 80,
        actualLaborCost: 40,
        actualAddOnCost: 10,
        createdAt: now,
        updatedAt: now,
      }),
    ],
    proposals: [
      defaults(proposalsTable, {
        id: "original",
        jobId: "job",
        convertedJobId: "job",
        convertedInvoiceId: "original-invoice",
        customerId: "customer",
        siteId: null,
        customerName: "Fictional Customer",
        flooringType: "Luxury Vinyl Plank (LVP)",
        status: "Accepted",
        signature: "Original customer signature",
        acceptedAt: now,
        revision: 4,
        estimatedPrice: 1000,
        depositType: "amount",
        depositValue: 200,
        scopeOfWork: "Original scope",
        shareToken: "original-token",
        createdAt: now,
      }),
    ],
    customers: [{ id: "customer", mergedIntoId: null }],
    invoices: [],
    job_cutovers: [],
    audit_events: [],
    quickbooks_sync_jobs: [],
  };
  state.tx = {
    select: (fields: any) => ({
      from: (table: any) => chain(table, "select", fields),
    }),
    insert: (table: any) => chain(table, "insert"),
    update: (table: any) => chain(table, "update"),
    execute: async (value: any) => {
      state.sql.push(dialect.sqlToQuery(value).sql);
      state.lockKeys.push(dialect.sqlToQuery(value).params);
      return [];
    },
  };
});
it("prepares a separate draft without changing the signed agreement, job actuals, deposit, stock or export queue", async () => {
  const before = structuredClone({
    job: state.rows.jobs[0],
    original: state.rows.proposals[0],
  });
  const r = await call();
  expect(r.status, r.text).toBe(201);
  expect(r.body).toMatchObject({
    jobId: "job",
    replay: false,
    revision: {
      status: "Draft",
      sourceCurrent: true,
      additionalPrice: 200,
      projection: { estRevenue: 1200, estGrossProfit: 700 },
    },
  });
  expect(state.rows.jobs[0]).toEqual(before.job);
  expect(state.rows.proposals[0]).toEqual(before.original);
  expect(state.rows.proposals[1]).toMatchObject({
    jobId: "job",
    customerId: "customer",
    estimatedPrice: 200,
    depositType: "none",
    depositValue: 0,
    signature: "",
  });
  expect(state.rows.quickbooks_sync_jobs).toEqual([]);
  expect(state.writes).not.toContain("materials");
});
it("replays the exact saved request after a lost reply and later source change without duplicating or rebasing it", async () => {
  const first = await call();
  state.rows.jobs[0].estRevenue = 1100;
  state.rows.jobs[0].revision++;
  const replay = await call();
  expect(replay.status).toBe(200);
  expect(replay.body).toMatchObject({
    replay: true,
    revision: { id: first.body.revision.id, sourceCurrent: false },
  });
  expect(state.rows.proposals).toHaveLength(2);
  const conflict = await call({ ...body, expectedJobRevision: 4 });
  expect(conflict.status).toBe(409);
  expect(state.rows.proposals).toHaveLength(2);
});
it.each(["sales", "operations", "installer"])(
  "denies %s before reading private forecast or writing",
  async (role) => {
    state.session.user.role = role;
    expect((await request(app).get("/jobs/job/scope-revisions")).status).toBe(
      403,
    );
    expect((await call()).status).toBe(403);
    expect(state.writes).toEqual([]);
    expect(state.locks).toEqual([]);
  },
);
it("denies role preview and missing CSRF without creating a quote", async () => {
  state.session.session.previewRole = "sales";
  expect((await call()).status).toBe(403);
  state.session.session.previewRole = null;
  expect(
    (await request(app).post("/jobs/job/scope-revisions").send(body)).status,
  ).toBe(403);
  expect(state.writes).toEqual([]);
});
it.each([
  { forecastReviewed: false },
  { additionalPrice: -1 },
  { additionalPrice: 0.001 },
  { expectedJobRevision: 2 },
  { baseProposalId: "missing" },
  { additionalPrice: 200, unknown: "hidden" },
])("rejects incomplete or stale review %j", async (change) => {
  const r = await call({ ...body, ...change });
  expect([400, 409]).toContain(r.status);
  expect(state.rows.proposals).toHaveLength(1);
  expect(state.rows.invoices).toHaveLength(0);
});
it("keeps imported-job billing ceilings unchanged and reports its separate prerequisite", async () => {
  state.rows.job_cutovers = [{ jobId: "job", billingAllowance: 600 }];
  const r = await call();
  expect(r.status).toBe(409);
  expect(r.body.error).toMatch(/separate reviewed update/);
  expect(state.rows.job_cutovers[0].billingAllowance).toBe(600);
  expect(state.writes).toEqual([]);
});
it("requires actual customer acceptance before applying and does not accept generic Owner status/signature edits", async () => {
  const r = await call();
  const row = state.rows.proposals[1];
  await expect(apply(row.id)).rejects.toThrow(/customer must accept/i);
  for (const patch of [
    { status: "Accepted" },
    { signature: "Owner" },
    { scopeOfWork: "Changed" },
    { customerId: "foreign" },
    { estimateSnapshot: null },
  ])
    expect(() => assertControlledProposalPatch(row, patch)).toThrow(
      /preserved/,
    );
  expect(() =>
    assertControlledProposalPatch(row, { status: "Sent" }),
  ).not.toThrow();
  expect(state.rows.invoices).toHaveLength(0);
});
it("applies only the signed delta once while preserving recorded actuals, the original quote, deposit and stock", async () => {
  const r = await call(),
    id = r.body.revision.id;
  accept(id);
  const original = structuredClone(state.rows.proposals[0]),
    jobBefore = structuredClone(state.rows.jobs[0]);
  const result = await apply(id);
  expect(result).toMatchObject({
    materialsCreated: 0,
    job: {
      estRevenue: 1200,
      materialEstimate: 250,
      laborEstimate: 250,
      estGrossProfit: 700,
      actualRevenue: 300,
      actualMaterialCost: 80,
      actualLaborCost: 40,
      actualAddOnCost: 10,
      status: "In Progress",
    },
    invoice: {
      total: 200,
      depositAmount: 0,
      paidAmount: 0,
      creditedAmount: 0,
      status: "Draft",
    },
  });
  expect(state.rows.proposals[0]).toEqual(original);
  expect(state.rows.jobs[0].stageHistory).toEqual(jobBefore.stageHistory);
  expect(state.rows.invoices).toHaveLength(1);
  expect(state.rows.quickbooks_sync_jobs).toHaveLength(1);
  expect(state.rows.quickbooks_sync_jobs[0]).toMatchObject({
    status: "pending_approval",
    entityType: "invoice",
  });
  const repeat = await apply(id);
  expect(repeat.invoice.id).toBe(result.invoice.id);
  expect(state.rows.invoices).toHaveLength(1);
  expect(state.rows.jobs[0].estRevenue).toBe(1200);
  expect(state.writes.filter((t) => t === "materials")).toHaveLength(0);
});
it.each(["source", "additionalTerms", "customer", "site"])(
  "holds apply when %s changed after review or signing",
  async (kind) => {
    await call();
    const row = state.rows.proposals[1];
    accept(row.id);
    if (kind === "source") state.rows.jobs[0].materialEstimate = 210;
    if (kind === "additionalTerms") row.warrantyNote = "New terms";
    if (kind === "customer") row.customerId = "foreign";
    if (kind === "site") row.siteId = "foreign";
    await expect(apply(row.id)).rejects.toThrow(/changed|matches/);
    expect(state.rows.invoices).toHaveLength(0);
  },
);
it("denies Sales apply including a previously converted replay and redacts private scope costs from Sales proposal responses", async () => {
  await call();
  const row = state.rows.proposals[1];
  accept(row.id);
  await apply(row.id);
  await expect(
    convertProposal(state.tx, row.id, {
      actorUserId: "sales",
      scopeOwnerAuthorized: false,
    }),
  ).rejects.toThrow(/Only an Owner/);
  expect(JSON.stringify(presentProposalForRole(row, false))).not.toContain(
    "additionalMaterialCost",
  );
  state.session.user.role = "sales";
  const r = await request(app).get("/proposals");
  expect(r.status, r.text).toBe(200);
  expect(r.body[1].estimateSnapshot).toEqual({
    controlledAdditionalScope: true,
  });
});
it("rejects reserved metadata injection including null through the generic create and patch routes", async () => {
  for (const value of [{}, null]) {
    expect(() =>
      assertNoReservedScopeInput({
        estimateSnapshot: { scopeRevision: value },
      }),
    ).toThrow(/Reserved/);
    expect(
      (
        await request(app)
          .post("/proposals")
          .set("x-csrf-token", "csrf")
          .send({ estimateSnapshot: { scopeRevision: value } })
      ).status,
    ).toBe(409);
    expect(
      (
        await request(app)
          .patch("/proposals/original")
          .set("x-csrf-token", "csrf")
          .send({ revision: 4, estimateSnapshot: { scopeRevision: value } })
      ).status,
    ).toBe(409);
  }
  expect(state.writes).toEqual([]);
});

it("uses the same request lock for a UUID across Owners and jobs, retaining the original actor and details", async () => {
  await call();
  const firstKey = state.lockKeys[0];
  state.session.user.id = "other-owner";
  state.rows.jobs.push({ ...state.rows.jobs[0], id: "other-job" });
  const r = await request(app)
    .post("/jobs/other-job/scope-revisions")
    .set("x-csrf-token", "csrf")
    .send(body);
  expect(r.status).toBe(409);
  expect(state.lockKeys[1]).toEqual(firstKey);
  expect(state.rows.proposals).toHaveLength(2);
});
it("supports normal send without permitting signed-term edits or queuing an additional estimate export", async () => {
  await call();
  const row = state.rows.proposals[1];
  const sent = await request(app)
    .patch("/proposals/" + row.id)
    .set("x-csrf-token", "csrf")
    .send({ revision: 1, status: "Sent" });
  expect(sent.status, sent.text).toBe(200);
  expect(sent.body).toMatchObject({ status: "Sent", revision: 2 });
  expect(state.rows.quickbooks_sync_jobs).toEqual([]);
  const bad = await request(app)
    .patch("/proposals/" + row.id)
    .set("x-csrf-token", "csrf")
    .send({ revision: 2, paymentTerms: "New terms" });
  expect(bad.status).toBe(409);
  expect(state.rows.proposals[1].paymentTerms).toBe(
    state.rows.proposals[0].paymentTerms,
  );
});
it("rejects an unrepresentable projected forecast before inserting a new draft", async () => {
  state.rows.jobs[0].estRevenue = 999999;
  const r = await call({ ...body, additionalPrice: 2 });
  expect(r.status).toBe(400);
  expect(state.rows.proposals).toHaveLength(1);
  expect(state.rows.invoices).toHaveLength(0);
  expect(state.writes).toEqual([]);
});
