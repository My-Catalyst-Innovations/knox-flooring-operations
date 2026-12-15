import express from "express";
import request from "supertest";
import { getTableName } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  rows: {} as Record<string, any[]>,
  writes: [] as any[],
  beforeUpdate: null as null | (() => void),
}));
vi.mock("@workspace/db", async () => ({
  ...(await import("../../../../lib/db/src/schema")),
  db: {
    select: (...args: any[]) => select(...args),
    update: (table: any) => update(table),
  },
}));
vi.mock("../lib/file-store", () => ({
  isPortalPhoto: () => false,
  publishedLogoUrl: () => undefined,
}));
import router from "./public";
const app = express().use(express.json(), router);
const dialect = new PgDialect();

function matching(table: string, predicate: any, row: any) {
  if (!predicate) return true;
  const { sql, params } = dialect.sqlToQuery(predicate);
  const eqs = [
    ...sql.matchAll(new RegExp(`"${table}"\\."([a-z_]+)" = \\$(\\d+)`, "g")),
  ];
  const property = (column: string) =>
    column.replace(/_([a-z])/g, (_: string, letter: string) =>
      letter.toUpperCase(),
    );
  const equal = eqs.map(
    (match) => row[property(match[1])] === params[Number(match[2]) - 1],
  );
  if (
    equal.length &&
    !(sql.includes(" or ") ? equal.some(Boolean) : equal.every(Boolean))
  )
    return false;
  const inclusion = new RegExp(
    `"${table}"\\."([a-z_]+)" in \\(([^)]+)\\)`,
  ).exec(sql);
  if (inclusion) {
    const options = [...inclusion[2].matchAll(/\$(\d+)/g)].map(
      (match) => params[Number(match[1]) - 1],
    );
    if (!options.includes(row[property(inclusion[1])])) return false;
  }
  return true;
}
function select(..._args: any[]) {
  let table = "",
    predicate: any;
  const query: any = {
    from(value: any) {
      table = getTableName(value);
      return query;
    },
    where(value: any) {
      predicate = value;
      return query;
    },
    then(resolve: any, reject: any) {
      return Promise.resolve(
        (state.rows[table] ?? [])
          .filter((row) => matching(table, predicate, row))
          .map((row) => structuredClone(row)),
      ).then(resolve, reject);
    },
  };
  return query;
}
function update(value: any) {
  const table = getTableName(value);
  let values: any, predicate: any;
  const query: any = {
    set(next: any) {
      values = next;
      return query;
    },
    where(next: any) {
      predicate = next;
      return query;
    },
    returning() {
      state.beforeUpdate?.();
      state.beforeUpdate = null;
      const changed = (state.rows[table] ?? []).filter((row) =>
        matching(table, predicate, row),
      );
      for (const row of changed) {
        const patch = {
          ...values,
          revision:
            typeof values.revision === "number"
              ? values.revision
              : row.revision + 1,
        };
        Object.assign(row, patch);
        state.writes.push({ table, id: row.id, patch });
      }
      return Promise.resolve(changed.map((row) => structuredClone(row)));
    },
  };
  return query;
}
function quote(patch: Record<string, unknown> = {}) {
  return {
    id: "baseline",
    customerId: "customer",
    siteId: "site",
    jobId: "job",
    convertedJobId: "job",
    convertedInvoiceId: "original-invoice",
    customerName: "Fictional Customer",
    projectLocation: "Fictional Site",
    flooringType: "Carpet",
    roomList: [],
    totalSqFt: 100,
    scopeOfWork: "Original signed flooring work",
    estimatedPrice: 1000,
    expectedTimeline: "Original agreed schedule",
    materialAssumptions: "Agreed material",
    exclusions: "Separate extras",
    warrantyNote: "Original warranty",
    depositType: "amount",
    depositValue: 200,
    paymentTerms: "Original terms",
    status: "Accepted",
    shareToken: "baseline-token",
    sentAt: "2026-12-01",
    viewedAt: "2026-12-01",
    acceptedAt: "2026-12-01",
    declinedAt: null,
    signature: "Original fictional signature",
    revision: 4,
    createdAt: "2026-12-01",
    estimateSnapshot: null,
    lineItems: [
      {
        id: "line",
        name: "Flooring",
        category: "Labor",
        unit: "job",
        quantity: 1,
        unitPrice: 1000,
        lineTotal: 1000,
      },
    ],
    ...patch,
  };
}
function addon() {
  return state.rows.proposals.find((row) => row.id === "additional");
}
function baseline() {
  return state.rows.proposals.find((row) => row.id === "baseline");
}
beforeEach(() => {
  state.writes = [];
  state.beforeUpdate = null;
  state.rows = {
    proposals: [
      quote(),
      quote({
        id: "additional",
        convertedJobId: null,
        convertedInvoiceId: null,
        shareToken: "additional-token",
        status: "Sent",
        revision: 2,
        acceptedAt: null,
        viewedAt: null,
        signature: "",
        createdAt: "2026-12-15",
        scopeOfWork: "Additional work only: trim installation",
        estimatedPrice: 200,
        depositType: "none",
        depositValue: 0,
        lineItems: [
          {
            id: "extra-line",
            name: "Additional trim",
            category: "Add-on",
            unit: "job",
            quantity: 1,
            unitPrice: 200,
            lineTotal: 200,
            privateCost: "PRIVATE-LINE-COST",
          },
        ],
        estimateSnapshot: {
          scopeRevision: {
            version: 1,
            kind: "additional_scope",
            additionalMaterialCost: 55.55,
            additionalLaborCost: 44.44,
            baseFingerprint: "PRIVATE-SOURCE-HASH",
            reviewedBy: "PRIVATE-OWNER-ID",
          },
        },
      }),
    ],
    jobs: [
      {
        id: "job",
        shareToken: "job-token",
        jobNumber: "J-FICTIONAL",
        customerName: "Fictional Customer",
        address: "Fictional Site",
        city: "Fictional City",
        flooringType: "Carpet",
        status: "In Progress",
        squareFootage: 100,
        stageHistory: [],
        estStartDate: "2026-12-15",
        estCompletionDate: "2026-12-20",
      },
    ],
    job_photos: [],
    invoices: [],
    settings: [
      { companyName: "Fictional Works", phone: "", email: "", website: "" },
    ],
  };
});
function expectNoPrivateData(body: unknown) {
  const text = JSON.stringify(body);
  for (const privateField of [
    "estimateSnapshot",
    "scopeRevision",
    "additionalMaterialCost",
    "additionalLaborCost",
    "PRIVATE-SOURCE-HASH",
    "PRIVATE-OWNER-ID",
    "PRIVATE-LINE-COST",
    "55.55",
    "44.44",
  ])
    expect(text).not.toContain(privateField);
}

describe("controlled additional quote uses the normal public signature workflow", () => {
  it("first view advances only the additional quote to Viewed and returns the current public revision without reviewed costs", async () => {
    const original = structuredClone(baseline());
    const metadata = structuredClone(addon().estimateSnapshot);
    const response = await request(app)
      .get("/public/quotes/additional-token")
      .expect(200);
    expect(response.body).toMatchObject({
      revision: 3,
      status: "Viewed",
      estimatedPrice: 200,
      scopeOfWork: "Additional work only: trim installation",
      depositAmount: 0,
      signature: "",
    });
    expectNoPrivateData(response.body);
    expect(baseline()).toEqual(original);
    expect(addon().estimateSnapshot).toEqual(metadata);
    expect(state.writes).toHaveLength(1);
    expect(Object.keys(state.writes[0].patch).sort()).toEqual([
      "revision",
      "status",
      "viewedAt",
    ]);
  });
  it("rejects the pre-view revision rather than accepting unseen current terms", async () => {
    await request(app).get("/public/quotes/additional-token").expect(200);
    state.writes = [];
    const response = await request(app)
      .post("/public/quotes/additional-token/accept")
      .send({ revision: 2, signature: "Fictional Customer" })
      .expect(409);
    expect(response.body.error).toMatch(/changed|refresh/i);
    expect(addon()).toMatchObject({
      status: "Viewed",
      revision: 3,
      signature: "",
      acceptedAt: null,
    });
    expect(state.writes).toEqual([]);
  });
  it("records the actual signature against the viewed revision once and leaves the original signed agreement unchanged", async () => {
    const original = structuredClone(baseline());
    const response = await request(app)
      .get("/public/quotes/additional-token")
      .expect(200);
    const accepted = await request(app)
      .post("/public/quotes/additional-token/accept")
      .send({
        revision: response.body.revision,
        signature: "  Fictional Additional Customer  ",
        estimateSnapshot: { scopeRevision: { additionalMaterialCost: 0 } },
        estimatedPrice: 1,
      })
      .expect(200);
    expect(accepted.body).toMatchObject({
      status: "Accepted",
      signature: "Fictional Additional Customer",
      revision: 4,
      estimatedPrice: 200,
    });
    expect(accepted.body.acceptedAt).toEqual(expect.any(String));
    expectNoPrivateData(accepted.body);
    expect(baseline()).toEqual(original);
    expect(addon().estimateSnapshot.scopeRevision.additionalMaterialCost).toBe(
      55.55,
    );
    const writeCount = state.writes.length;
    await request(app)
      .post("/public/quotes/additional-token/accept")
      .send({ revision: 4, signature: "Replacement" })
      .expect(409);
    expect(state.writes).toHaveLength(writeCount);
    expect(addon().signature).toBe("Fictional Additional Customer");
  });
  it("rejects a blank signature and an unsent draft without changing either agreement", async () => {
    await request(app)
      .post("/public/quotes/additional-token/accept")
      .send({ revision: 2, signature: "   " })
      .expect(400);
    addon().status = "Draft";
    await request(app)
      .post("/public/quotes/additional-token/accept")
      .send({ revision: 2, signature: "Fictional Customer" })
      .expect(409);
    expect(state.writes).toEqual([]);
    expect(addon()).toMatchObject({
      status: "Draft",
      signature: "",
      acceptedAt: null,
    });
  });
  it("uses the final compare-and-set guard if the quote changes between read and signature write", async () => {
    addon().status = "Viewed";
    state.beforeUpdate = () => {
      addon().revision = 3;
      addon().expectedTimeline = "Newly reviewed schedule";
    };
    const response = await request(app)
      .post("/public/quotes/additional-token/accept")
      .send({ revision: 2, signature: "Fictional Customer" })
      .expect(409);
    expect(response.body.error).toMatch(/changed|refresh/i);
    expect(addon()).toMatchObject({
      revision: 3,
      status: "Viewed",
      signature: "",
      acceptedAt: null,
      expectedTimeline: "Newly reviewed schedule",
    });
    expect(state.writes).toEqual([]);
  });
  it("does not resolve an unknown token into another customer's quote", async () => {
    await request(app).get("/public/quotes/unknown-token").expect(404);
    await request(app)
      .post("/public/quotes/unknown-token/accept")
      .send({ revision: 2, signature: "Fictional Customer" })
      .expect(404);
    expect(state.writes).toEqual([]);
  });
  it("preserves the original quote as the job portal agreement even after a newer additional quote is converted", async () => {
    Object.assign(addon(), {
      status: "Accepted",
      acceptedAt: "2026-12-15",
      signature: "Fictional Additional Customer",
      convertedJobId: "job",
      convertedInvoiceId: "additional-invoice",
    });
    const response = await request(app)
      .get("/public/jobs/job-token")
      .expect(200);
    expect(response.body.quote).toMatchObject({
      shareToken: "baseline-token",
      estimatedPrice: 1000,
      scopeOfWork: "Original signed flooring work",
      signature: "Original fictional signature",
      depositAmount: 200,
    });
    expectNoPrivateData(response.body);
    expect(state.writes).toEqual([]);
  });
  it("retains the existing ordinary quote view and acceptance behavior", async () => {
    Object.assign(baseline(), {
      status: "Sent",
      revision: 1,
      signature: "",
      acceptedAt: null,
      convertedJobId: null,
      convertedInvoiceId: null,
    });
    const viewed = await request(app)
      .get("/public/quotes/baseline-token")
      .expect(200);
    expect(viewed.body).toMatchObject({
      status: "Viewed",
      revision: 2,
      estimatedPrice: 1000,
      depositAmount: 200,
    });
    const accepted = await request(app)
      .post("/public/quotes/baseline-token/accept")
      .send({ revision: 2, signature: "Fictional Original Customer" })
      .expect(200);
    expect(accepted.body).toMatchObject({
      status: "Accepted",
      revision: 3,
      estimatedPrice: 1000,
      signature: "Fictional Original Customer",
      depositAmount: 200,
    });
    expect(addon()).toMatchObject({
      status: "Sent",
      revision: 2,
      signature: "",
    });
  });
});
