import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  rows: {} as Record<string, any[]>,
  queries: [] as Array<{ table: string; columns: string[] }>,
  audits: [] as any[],
  configured: false,
  remaining: 10,
  ai: vi.fn(),
}));
vi.mock("@workspace/db", async () => {
  const schema = await import("@workspace/db/schema");
  const { getTableName } = await import("drizzle-orm");
  return { ...schema, db: {
    select: (columns?: Record<string, unknown>) => ({ from: (table: any) => {
      const name = getTableName(table);
      fixture.queries.push({ table: name, columns: Object.keys(columns ?? {}) });
      const rows = structuredClone(fixture.rows[name] ?? []);
      return Promise.resolve(columns ? rows.map(row => Object.fromEntries(Object.keys(columns).map(key => [key, row[key]]))) : rows);
    } }),
    insert: () => ({ values: async (value: unknown) => { fixture.audits.push(value); } }),
  } };
});
vi.mock("../lib/auth", () => ({ getSession: vi.fn(), SESSION_COOKIE: "test_session" }));
vi.mock("../lib/openai", async importOriginal => ({
  ...await importOriginal<typeof import("../lib/openai")>(),
  hasOpenAI: () => fixture.configured,
  getOpenAIModel: () => "controlled-provider",
  getOpenAIUsageToday: async () => ({ remaining: fixture.remaining, limit: 10 }),
  createStructuredResponse: fixture.ai,
}));
import router from "./ai-operations";

function appFor(role?: string, actualRole = role) {
  const app = express();
  app.use((req, _res, next) => {
    if (role) req.auth = { userId: `${actualRole}-fixture`, email: `${actualRole}@example.invalid`, name: actualRole!, role, actualRole, previewRole: role === actualRole ? null : role, csrfToken: "fixture" } as Express.Request["auth"];
    next();
  });
  return app.use(router);
}
const narrative = { executiveSummary: "Authorized work only", priorityIds: ["invoice:private", "material:m1", "job:j1", "task:t1"], handoffs: ["Confirm installation readiness"], opportunities: ["Resolve schedule blockers"], risks: ["Delivery needs review"], confidence: "high" };
beforeEach(() => {
  vi.clearAllMocks();
  fixture.configured = false; fixture.remaining = 10; fixture.queries = []; fixture.audits = [];
  fixture.rows = {
    invoices: [{ id: "private", invoiceNumber: "PRIVATE-INVOICE-4321", status: "Overdue", balanceAmount: 4321, dueDate: "2020-01-01" }],
    leads: [{ id: "l1", stage: "New", followUpDate: "2020-01-01", city: "SALES-ONLY-PLACE", flooringInterest: "Tile", estimatedValue: 8765 }],
    proposals: [{ status: "Sent", customerName: "SALES-ONLY-PROPOSAL", estimatedPrice: 9876 }],
    jobs: [{ id: "j1", jobNumber: "J-FIXTURE", status: "Approved", riskLevel: "High", materialStatus: "Delayed", flooringType: "Tile", actualRevenue: 7654, notes: "NOT-A-BRIEFING-INPUT", customerName: "NOT-A-BRIEFING-INPUT" }],
    materials: [{ id: "m1", jobNumber: "J-FIXTURE", damaged: true, missingItems: "", received: false, expectedDeliveryDate: "2020-01-01", customer: "NOT-A-BRIEFING-INPUT", notes: "NOT-A-BRIEFING-INPUT" }],
    tasks: [{ id: "t1", title: "Confirm crew arrival", status: "Open", endAt: "2020-01-01T00:00:00Z", description: "NOT-A-BRIEFING-INPUT" }],
  };
  fixture.ai.mockResolvedValue({ value: narrative, model: "controlled-provider", usage: { inputTokens: 2, outputTokens: 3 } });
});

describe("briefing source authorization", () => {
  it.each(["sales", "operations"])("omits Owner invoice queries and data from %s fallback", async role => {
    const response = await request(appFor(role)).post("/ai/operations-brief").expect(200);
    expect(fixture.queries.map(q => q.table)).not.toContain("invoices");
    expect(response.body.accessRole).toBe(role);
    expect(response.body.metrics).not.toHaveProperty("openInvoiceBalance");
    expect(response.body.metrics).not.toHaveProperty("overdueInvoices");
    expect(JSON.stringify(response.body)).not.toMatch(/PRIVATE-INVOICE|4321|4,321|invoice:|Finance|finance rhythm/);
    expect(response.body.priorities.some((p: any) => p.id === "task:t1")).toBe(true);
    expect(fixture.ai).not.toHaveBeenCalled();
  });

  it("does not query or describe Sales-only sources for Operations", async () => {
    const { body } = await request(appFor("operations")).post("/ai/operations-brief").expect(200);
    expect(fixture.queries.map(q => q.table)).toEqual(["jobs", "tasks", "materials"]);
    expect(body.metrics).toEqual({ activeJobs: 1, materialExceptions: 1 });
    expect(JSON.stringify(body)).not.toMatch(/SALES-ONLY|8765|9876|proposal|open leads/i);
    expect(body.priorities.map((p: any) => p.id)).toContain("material:m1");
    expect(body.executiveSummary).toContain("1 active jobs and 1 material exceptions");
  });

  it("does not query materials or misrepresent a restricted material count as zero for Sales", async () => {
    const { body } = await request(appFor("sales")).post("/ai/operations-brief").expect(200);
    expect(fixture.queries.map(q => q.table)).toEqual(["leads", "jobs", "tasks", "proposals"]);
    expect(body.metrics).toEqual({ openLeads: 1, activeJobs: 1, proposalsAwaitingDecision: 1 });
    expect(body.risks).not.toContain("No material exception is currently blocking the top-priority schedule.");
    expect(body.priorities.some((p: any) => p.id === "lead:l1")).toBe(true);
  });

  it("retains the authorized Owner financial briefing", async () => {
    const { body } = await request(appFor("owner")).post("/ai/operations-brief").expect(200);
    expect(fixture.queries.map(q => q.table)).toContain("invoices");
    expect(body.metrics.openInvoiceBalance).toBe(4321);
    expect(body.metrics.overdueInvoices).toBe(1);
    expect(body.executiveSummary).toContain("$4,321");
    expect(body.priorities.find((p: any) => p.id === "invoice:private")).toMatchObject({ function: "Finance", href: "/invoices" });
  });

  it.each(["sales", "operations"])("filters before the provider boundary for %s and limits returned provider fields", async role => {
    fixture.configured = true;
    fixture.ai.mockResolvedValueOnce({ value: { ...narrative, ownerOnlyDiagnostics: "PRIVATE-INVOICE-4321" }, model: "controlled-provider", usage: { inputTokens: 2, outputTokens: 3 } });
    const { body } = await request(appFor(role)).post("/ai/operations-brief").expect(200);
    const options = fixture.ai.mock.calls[0][0];
    expect(options.input.role).toBe(role);
    expect(JSON.stringify(options.input)).not.toMatch(/PRIVATE-INVOICE|4321|4,321|invoice:|NOT-A-BRIEFING-INPUT|7654/);
    expect(options.input.metrics).not.toHaveProperty("openInvoiceBalance");
    if (role === "operations") expect(JSON.stringify(options.input)).not.toMatch(/SALES-ONLY|8765|9876/);
    expect(body.mode).toBe("live");
    expect(body).not.toHaveProperty("ownerOnlyDiagnostics");
    expect(body).not.toHaveProperty("priorityIds");
    expect(body.priorities.every((p: any) => p.function !== "Finance")).toBe(true);
    expect(fixture.audits[0]).toMatchObject({ userId: `${role}-fixture`, status: "success", inputTokens: 2, outputTokens: 3 });
  });

  it("uses distinct prompt cache contexts for Owner and each restricted role", async () => {
    fixture.configured = true;
    for (const role of ["owner", "sales", "operations"]) await request(appFor(role)).post("/ai/operations-brief").expect(200);
    const cacheKeys = fixture.ai.mock.calls.map(call => call[0].promptCacheKey);
    expect(new Set(cacheKeys).size).toBe(3);
    expect(cacheKeys).toEqual(["owner", "sales", "operations"].map(role => `knox-operations-brief-privacy-2026.2:${role}`));
  });

  it.each(["sales", "operations"])("uses effective %s preview permissions even for an actual Owner", async role => {
    const { body } = await request(appFor(role, "owner")).post("/ai/operations-brief").expect(200);
    expect(body.accessRole).toBe(role);
    expect(body.metrics).not.toHaveProperty("openInvoiceBalance");
    expect(fixture.queries.map(q => q.table)).not.toContain("invoices");
  });

  it.each([undefined, "installer"])("rejects %s before any source read or AI request", async role => {
    await request(appFor(role)).post("/ai/operations-brief").expect(403);
    expect(fixture.queries).toEqual([]); expect(fixture.audits).toEqual([]); expect(fixture.ai).not.toHaveBeenCalled();
  });

  it("projects shared operational reads to fields that the briefing actually needs", async () => {
    await request(appFor("operations")).post("/ai/operations-brief").expect(200);
    expect(fixture.queries.find(q => q.table === "jobs")?.columns).toEqual(["id", "jobNumber", "status", "riskLevel", "materialStatus", "flooringType"]);
    expect(fixture.queries.find(q => q.table === "tasks")?.columns).toEqual(["id", "title", "status", "endAt"]);
    expect(fixture.queries.find(q => q.table === "materials")?.columns).not.toContain("notes");
  });

  it("keeps provider errors private, stays usable in fallback, and recovers on the next request", async () => {
    fixture.configured = true;
    fixture.ai.mockRejectedValueOnce(new Error("Provider diagnostic contains PRIVATE-INVOICE-4321 and secret request content"));
    const failure = await request(appFor("operations")).post("/ai/operations-brief").expect(200);
    expect(failure.body.mode).toBe("fallback");
    expect(failure.body.fallbackReason).toContain("OpenAI could not complete this request");
    expect(JSON.stringify(failure.body)).not.toMatch(/PRIVATE-INVOICE|secret request/);
    const recovery = await request(appFor("operations")).post("/ai/operations-brief").expect(200);
    expect(recovery.body.mode).toBe("live"); expect(recovery.body.accessRole).toBe("operations");
    expect(fixture.audits.map(row => row.status)).toEqual(["fallback", "success"]);
  });

  it("explains no-key and quota fallback without trying a provider", async () => {
    const missing = await request(appFor("operations")).post("/ai/operations-brief").expect(200);
    expect(missing.body.fallbackReason).toContain("OpenAI is not configured");
    fixture.configured = true; fixture.remaining = 0;
    const limited = await request(appFor("operations")).post("/ai/operations-brief").expect(200);
    expect(limited.body.fallbackReason).toContain("Daily OpenAI request limit reached");
    expect(fixture.ai).not.toHaveBeenCalled();
  });
});
