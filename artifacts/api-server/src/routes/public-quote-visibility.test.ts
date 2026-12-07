import express from "express";
import request from "supertest";
import { beforeEach, expect, it, vi } from "vitest";
import type { ProposalRow } from "@workspace/db";

const state = vi.hoisted(() => ({ quotes: [] as ProposalRow[], updates: vi.fn() }));
vi.mock("../lib/file-store", () => ({ isPortalPhoto: () => false, publishedLogoUrl: () => null }));
vi.mock("./proposals", () => ({ depositAmountFor: () => 0 }));
vi.mock("@workspace/db", async () => {
  const schema = await import("../../../../lib/db/src/schema/index");
  const { PgDialect } = await import("drizzle-orm/pg-core");
  const dialect = new PgDialect();
  return { ...schema, db: {
    select: () => ({ from: (table: unknown) => {
      const rows = table === schema.jobsTable ? [{ id: "job-1", shareToken: "public-job", jobNumber: "TEST-1", customerName: "Fictional customer", city: "Knoxville", flooringType: "Carpet", status: "Approved", stageHistory: [] }]
        : table === schema.proposalsTable ? state.quotes : [];
      return Object.assign(Promise.resolve(rows), { where: async (condition: Parameters<typeof dialect.sqlToQuery>[0]) => {
        const query = dialect.sqlToQuery(condition);
        return table === schema.proposalsTable && query.sql.includes('"share_token"')
          ? state.quotes.filter((quote) => quote.shareToken === query.params[0]) : rows;
      } });
    } }),
    update: state.updates,
  } };
});
import router from "./public";

const app = express().use(express.json(), router);
const publishedQuote: ProposalRow = {
  id: "published-quote", revision: 1, jobId: "job-1", convertedJobId: null, shareToken: "published-token", customerName: "Fictional customer", projectLocation: "Fictional site", flooringType: "Carpet",
  roomList: [], lineItems: [], totalSqFt: 100, scopeOfWork: "Published scope", estimatedPrice: 500, expectedTimeline: "One day", materialAssumptions: "Reviewed", exclusions: "None", warrantyNote: "Reviewed", depositType: "none", depositValue: 0, paymentTerms: "Reviewed", status: "Accepted", signature: "Fictional customer", createdAt: "2026-12-01",
  salespersonId: null, customerId: null, siteId: null, estimateSnapshot: null, sentAt: null, viewedAt: null, acceptedAt: "2026-12-01", declinedAt: null, convertedInvoiceId: null,
};

beforeEach(() => { state.quotes = []; state.updates.mockReset(); });

it("returns no quote from an anonymous job portal when every linked quote is a draft", async () => {
  state.quotes = [{ ...publishedQuote, status: "Draft", scopeOfWork: "Private unfinished scope" }];
  const result = await request(app).get("/public/jobs/public-job").expect(200);
  expect(result.body.quote ?? null).toBeNull();
  expect(JSON.stringify(result.body)).not.toContain("Private unfinished scope");
  expect(state.updates).not.toHaveBeenCalled();
});

it("keeps the published quote when a newer, preferentially linked draft exists", async () => {
  state.quotes = [publishedQuote, { ...publishedQuote, id: "private-draft", shareToken: "draft-token", status: "Draft", convertedJobId: "job-1", scopeOfWork: "Private replacement", createdAt: "2026-12-07" }];
  const result = await request(app).get("/public/jobs/public-job").expect(200);
  expect(result.body.quote).toMatchObject({ shareToken: "published-token", status: "Accepted", scopeOfWork: "Published scope", estimatedPrice: 500 });
  expect(JSON.stringify(result.body)).not.toContain("Private replacement");
});

it("does not expose an unpublished quote with no share token in the job portal", async () => {
  state.quotes = [{ ...publishedQuote, shareToken: "" }];
  const result = await request(app).get("/public/jobs/public-job").expect(200);
  expect(result.body.quote ?? null).toBeNull();
});

it("rejects a draft share link without marking it viewed or exposing its price", async () => {
  state.quotes = [{ ...publishedQuote, status: "Draft" }];
  const result = await request(app).get("/public/quotes/published-token").expect(404);
  expect(result.body).toEqual({ error: "Quote not found" });
  expect(state.updates).not.toHaveBeenCalled();
});

it("continues to serve an already published customer quote", async () => {
  state.quotes = [publishedQuote];
  const result = await request(app).get("/public/quotes/published-token").expect(200);
  expect(result.body).toMatchObject({ status: "Accepted", estimatedPrice: 500, scopeOfWork: "Published scope" });
});

it.each(["Draft", "revoked", "deleted"])("does not return an old Sent snapshot when the first-view update loses to %s", async (change) => {
  state.quotes = [{ ...publishedQuote, status: "Sent", signature: "", scopeOfWork: "Revoked private scope" }];
  state.updates.mockImplementation(() => ({ set: () => ({ where: () => ({ returning: async () => {
    state.quotes = change === "deleted" ? [] : [{ ...state.quotes[0], ...(change === "Draft" ? { status: "Draft" } : { shareToken: "new-private-token" }), revision: 2 }];
    return [];
  } }) }) }));
  const result = await request(app).get("/public/quotes/published-token").expect(404);
  expect(result.body).toEqual({ error: "Quote not found" });
  expect(JSON.stringify(result.body)).not.toMatch(/Revoked private scope|500/);
  expect(state.updates).toHaveBeenCalledOnce();
});
