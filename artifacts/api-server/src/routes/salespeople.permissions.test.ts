import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
const fixture = vi.hoisted(() => ({ rows: {} as Record<string, any[]>, jobQuery: vi.fn(), mutation: vi.fn() }));
vi.mock("@workspace/db", () => ({
  salespeopleTable: "reps", jobsTable: "jobs", proposalsTable: "proposals", settingsTable: { commissionBasis: "basis", defaultCommissionRate: "rate" },
  db: { select: () => ({ from: (table: unknown) => Promise.resolve(fixture.rows[typeof table === "string" ? table : "settings"] ?? []) }), insert: fixture.mutation, update: fixture.mutation, transaction: fixture.mutation },
}));
vi.mock("../lib/job-financial-query", () => ({ selectJobsWithMaterialCost: fixture.jobQuery }));
vi.mock("../lib/job-cutover", () => ({ jobMigrationCutover: async () => null }));
vi.mock("../lib/auth", () => ({ getSession: vi.fn(), SESSION_COOKIE: "test" }));
import router from "./salespeople";

function appFor(role: string, email = "alpha@example.invalid", actualRole = role) {
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { req.auth = { userId: role, role, actualRole, previewRole: actualRole === role ? null : role, name: role, email, csrfToken: "test" } as Express.Request["auth"]; req.log = { warn: vi.fn() } as unknown as typeof req.log; next(); });
  app.use(router); return app;
}
beforeEach(() => {
  vi.clearAllMocks();
  fixture.rows = {
    reps: [
      { id: "alpha", name: "Same Name", email: "Alpha@Example.Invalid", phone: "", active: true, commissionRate: 5, createdAt: "2026-12-01" },
      { id: "beta", name: "Same Name", email: "beta@example.invalid", phone: "", active: true, commissionRate: 9, createdAt: "2026-12-01" },
    ],
    jobs: [{ id: "job-a", salespersonId: "alpha", estRevenue: 1200, trackedLaborCost: 123 }, { id: "job-b", salespersonId: "beta", estRevenue: 9800, trackedLaborCost: 456 }, { id: "unassigned", salespersonId: null, estRevenue: 7777 }],
    proposals: [{ id: "p-a", salespersonId: "alpha" }, { id: "p-b", salespersonId: "beta" }, { id: "p-u", salespersonId: null }],
    settings: [{ commissionBasis: "Gross Profit", defaultCommissionRate: 4 }],
  };
  fixture.jobQuery.mockImplementation(async () => fixture.rows.jobs);
});

describe("server-enforced sales performance and compensation access", () => {
  it("returns only the independently signed-in Sales identity's records and tracked cost values", async () => {
    const result = await request(appFor("sales", " alpha@example.invalid ")).get("/salespeople/performance");
    expect(result.status).toBe(200);
    expect(result.body.scope).toBe("assigned");
    expect(result.body.salespeople.map((r: any) => r.id)).toEqual(["alpha"]);
    expect(result.body.jobs.map((r: any) => r.id)).toEqual(["job-a"]);
    expect(result.body.jobs[0].trackedLaborCost).toBe(123);
    expect(result.body.proposals.map((r: any) => r.id)).toEqual(["p-a"]);
    expect(JSON.stringify(result.body)).not.toMatch(/9800|7777|job-b|p-b/);
  });
  it("preserves the owner's whole company cohort and denies other roles", async () => {
    const owner = await request(appFor("owner")).get("/salespeople/performance");
    expect(owner.status).toBe(200); expect(owner.body.scope).toBe("company");
    expect(owner.body.jobs).toHaveLength(3); expect(owner.body.proposals).toHaveLength(3); expect(owner.body.salespeople).toHaveLength(2);
    for (const role of ["operations", "installer"]) expect((await request(appFor(role)).get("/salespeople/performance")).status).toBe(403);
  });
  it.each(["missing", "duplicate"])("fails closed for a %s identity without guessing from name or showing company totals", async mode => {
    if (mode === "duplicate") fixture.rows.reps.push({ ...fixture.rows.reps[0], id: "ambiguous" });
    const response = await request(appFor("sales", mode === "missing" ? "nobody@example.invalid" : "alpha@example.invalid")).get("/salespeople/performance");
    expect(response.status).toBe(200); expect(response.body.scope).toBe("unlinked");
    expect(response.body.jobs).toEqual([]); expect(response.body.proposals).toEqual([]); expect(response.body.salespeople).toEqual([]);
    expect(fixture.jobQuery).not.toHaveBeenCalled();
  });
  it("keeps assignment names available without another rep's commission override", async () => {
    const response = await request(appFor("sales")).get("/salespeople");
    expect(response.status).toBe(200); expect(response.body).toHaveLength(2);
    expect(response.body[0].commissionRate).toBe(5); expect(response.body[1].commissionRate).toBeUndefined();
  });
  it("denies direct compensation CRUD for Sales and owner preview before any write", async () => {
    for (const [role, actualRole] of [["sales", "sales"], ["sales", "owner"], ["operations", "operations"], ["installer", "installer"]]) {
      const app = appFor(role, "alpha@example.invalid", actualRole);
      expect((await request(app).post("/salespeople").send({ name: "Attempt" })).status).toBe(403);
      expect((await request(app).patch("/salespeople/beta").send({ commissionRate: 99 })).status).toBe(403);
      expect((await request(app).delete("/salespeople/beta")).status).toBe(403);
    }
    expect(fixture.mutation).not.toHaveBeenCalled();
  });
});
