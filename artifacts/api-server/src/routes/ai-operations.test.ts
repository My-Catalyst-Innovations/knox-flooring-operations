import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const fixture = vi.hoisted(() => ({ rows: {} as Record<string, unknown[]>, queries: [] as string[], audit: vi.fn().mockResolvedValue(undefined), live: false, ai: vi.fn() }));
vi.mock("@workspace/db", () => ({
  aiRequestAuditsTable: "audits", invoicesTable: "invoices", jobsTable: "jobs", leadsTable: "leads", materialsTable: "materials", proposalsTable: "proposals", tasksTable: "tasks",
  db: { select: () => ({ from: (table: string) => { fixture.queries.push(table); return Promise.resolve(fixture.rows[table] ?? []); } }), insert: () => ({ values: fixture.audit }) },
}));
vi.mock("../lib/auth", () => ({ getSession: vi.fn(), SESSION_COOKIE: "test" }));
vi.mock("../lib/openai", () => ({ hasOpenAI: () => fixture.live, getOpenAIModel: () => "test", getOpenAIUsageToday: async () => ({ remaining: 10 }), createStructuredResponse: fixture.ai }));
import router from "./ai-operations";
function appFor(role: string, actualRole = role) {
  const app = express();
  app.use((req, _res, next) => { req.auth = { userId: role, role, actualRole, email: `${role}@example.invalid`, name: role, previewRole: role === actualRole ? null : role, csrfToken: "test" } as Express.Request["auth"]; next(); });
  app.use(router);
  return app;
}
beforeEach(() => { fixture.live = false; fixture.rows = {}; fixture.queries = []; vi.clearAllMocks(); });
afterEach(() => vi.useRealTimers());
describe("daily briefing acceptance regressions", () => {
  it.each(["owner", "sales", "operations"])("explains missing OpenAI configuration without calling a provider for %s", async role => {
    const response = await request(appFor(role)).post("/ai/operations-brief");
    expect(response.status).toBe(200);
    expect(response.body.mode).toBe("fallback");
    expect(response.body.fallbackReason).toBe("OpenAI is not configured for this workspace. This briefing is calculated from saved system records.");
    expect(response.body.model).toBeNull();
    expect(fixture.ai).not.toHaveBeenCalled();
    expect(fixture.audit).toHaveBeenCalledWith(expect.objectContaining({ status: "fallback" }));
  });

  it("reconciles the actual acceptance example to cents in metrics, finance cards and fallback summary", async () => {
    fixture.rows.invoices = [
      { id: "base", invoiceNumber: "INV-BASE", status: "Sent", total: 4321, balanceAmount: 4321, dueDate: "2099-01-01" },
      { id: "cents", invoiceNumber: "INV-CENTS", status: "Overdue", total: 17.37, balanceAmount: 17.37, dueDate: "2020-01-01" },
    ];
    const response = await request(appFor("owner")).post("/ai/operations-brief");
    expect(response.status).toBe(200);
    expect(response.body.metrics.openInvoiceBalance).toBe(4338.37);
    expect(response.body.executiveSummary).toContain("$4,338.37");
    expect(response.body.priorities.find((row: { id: string }) => row.id === "invoice:cents").reason).toContain("$17.37 remains open");
    expect(response.body.priorities.find((row: { id: string }) => row.id === "invoice:base").reason).toContain("$4,321.00 remains open");
  });

  it("sums remaining partial balances in integer cents and excludes drafts, credits and settled amounts", async () => {
    fixture.rows.invoices = [
      { id: "partial", invoiceNumber: "INV-PARTIAL", status: "Partial", total: 100, paidAmount: 87.63, balanceAmount: 12.37, dueDate: "2020-01-01" },
      { id: "small-one", invoiceNumber: "INV-DIME", status: "Sent", total: 0.1, balanceAmount: 0.1 },
      { id: "small-two", invoiceNumber: "INV-TWENTY", status: "Sent", total: 0.2, balanceAmount: 0.2 },
      { id: "overpaid", invoiceNumber: "INV-OVERPAID", status: "Sent", total: 100, balanceAmount: -0.75 },
      ...["Draft", "Paid", "Refunded", "Credited", "Voided"].map(status => ({ id: status, invoiceNumber: status, status, total: 999.99, balanceAmount: 999.99 })),
    ];
    const response = await request(appFor("owner")).post("/ai/operations-brief");
    expect(response.status).toBe(200);
    expect(response.body.metrics.openInvoiceBalance).toBe(12.67);
    expect(response.body.executiveSummary).toContain("$12.67");
    expect(response.body.priorities.map((row: { id: string }) => row.id)).toEqual(["invoice:partial", "invoice:small-one", "invoice:small-two"]);
    expect(response.body.priorities[0].reason).toContain("$12.37 remains open");
    expect(response.body.priorities[1].reason).toContain("$0.10 remains open");
    expect(response.body.priorities[2].reason).toContain("$0.20 remains open");
  });

  it("passes exact amounts to the AI context and never lets narrative output replace the metric", async () => {
    fixture.live = true;
    fixture.rows.invoices = [{ id: "partial", invoiceNumber: "INV-PARTIAL", status: "Partial", total: 100, balanceAmount: 17.37 }];
    fixture.rows.leads = [{ id: "l1", stage: "New", city: "Knoxville", flooringInterest: "Tile", followUpDate: "2020-01-01", estimatedValue: 25.09 }];
    fixture.ai.mockResolvedValue({ value: { executiveSummary: "Review collections", priorityIds: ["invoice:partial"], handoffs: [], opportunities: [], risks: [], confidence: "high" }, model: "controlled-provider", usage: { inputTokens: 1, outputTokens: 1 } });
    const response = await request(appFor("owner")).post("/ai/operations-brief");
    expect(response.status).toBe(200);
    expect(response.body.metrics.openInvoiceBalance).toBe(17.37);
    const input = fixture.ai.mock.calls[0][0].input;
    expect(input.metrics.openInvoiceBalance).toBe(17.37);
    expect(input.candidates.find((row: { id: string }) => row.id === "invoice:partial").reason).toContain("$17.37");
    expect(input.candidates.find((row: { id: string }) => row.id === "lead:l1").reason).toContain("$25.09");
  });

  it("uses Eastern today, excludes invoiced jobs and includes delayed job-only risks", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-30T02:00:00Z")); // Nov 29 in Knoxville
    fixture.rows = {
      jobs: [{ id: "active", jobNumber: "J-1003", status: "Approved", riskLevel: "Low", materialStatus: "Delayed" }, { id: "closed", status: "Invoiced", riskLevel: "Low", materialStatus: "Received" }],
      invoices: [{ id: "i1", invoiceNumber: "INV-1", status: "Sent", total: 35, balanceAmount: 35, dueDate: "2026-11-28" }, { id: "i2", invoiceNumber: "INV-2", status: "Overdue", total: 25, balanceAmount: 25, dueDate: "2026-11-30" }],
      leads: [{ id: "l1", stage: "New", followUpDate: "2026-11-30" }],
    };
    const response = await request(appFor("owner")).post("/ai/operations-brief");
    expect(response.status).toBe(200);
    expect(response.body.mode).toBe("fallback");
    expect(response.body.metrics).toMatchObject({ activeJobs: 1, materialExceptions: 1, overdueInvoices: 1, openInvoiceBalance: 60 });
    expect(response.body.priorities.some((row: { id: string }) => row.id === "job:active")).toBe(true);
    expect(response.body.priorities.some((row: { id: string }) => row.id === "lead:l1")).toBe(false);
    expect(response.body.risks[0]).not.toMatch(/No material exception/);
    expect(fixture.audit).toHaveBeenCalled();
  });

  it.each(["sales", "operations"])("does not query, summarize, or send owner invoice data for %s", async role => {
    fixture.rows = { invoices: [{ id: "private", invoiceNumber: "PRIVATE-4321", status: "Sent", balanceAmount: 4321, dueDate: "2020-01-01" }] };
    const fallback = await request(appFor(role)).post("/ai/operations-brief");
    expect(fallback.status).toBe(200);
    expect(fixture.queries).not.toContain("invoices");
    expect(fallback.body.metrics).not.toHaveProperty("openInvoiceBalance");
    expect(fallback.body.metrics).not.toHaveProperty("overdueInvoices");
    expect(JSON.stringify(fallback.body)).not.toMatch(/PRIVATE-4321|4321|4,321|invoice:/);
    expect(fallback.body.priorities.some((priority: { function: string }) => priority.function === "Finance")).toBe(false);
    fixture.live = true;
    fixture.ai.mockResolvedValue({ value: { executiveSummary: "Authorized operational briefing", priorityIds: [], handoffs: [], opportunities: [], risks: [], confidence: "high" }, model: "controlled-provider", usage: { inputTokens: 1, outputTokens: 1 } });
    const live = await request(appFor(role)).post("/ai/operations-brief");
    expect(live.body.mode).toBe("live");
    const providerInput = fixture.ai.mock.calls[0][0].input;
    expect(providerInput.metrics).not.toHaveProperty("openInvoiceBalance");
    expect(JSON.stringify(providerInput)).not.toMatch(/PRIVATE-4321|4321|4,321|invoice:/);
    if (role === "operations") {
      expect(fixture.queries).not.toContain("leads");
      expect(fixture.queries).not.toContain("proposals");
    }
  });

  it("uses the effective preview role, and denies installer briefing access", async () => {
    const preview = await request(appFor("sales", "owner")).post("/ai/operations-brief");
    expect(preview.status).toBe(200);
    expect(preview.body.metrics).not.toHaveProperty("openInvoiceBalance");
    fixture.queries = [];
    expect((await request(appFor("installer")).post("/ai/operations-brief")).status).toBe(403);
    expect(fixture.queries).toEqual([]);
  });
});
