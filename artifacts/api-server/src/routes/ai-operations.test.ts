import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
const fixture = vi.hoisted(() => ({ rows: {} as Record<string, unknown[]>, audit: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@workspace/db", () => ({
  aiRequestAuditsTable: "audits", invoicesTable: "invoices", jobsTable: "jobs", leadsTable: "leads", materialsTable: "materials", proposalsTable: "proposals", tasksTable: "tasks",
  db: { select: () => ({ from: (table: string) => Promise.resolve(fixture.rows[table] ?? []) }), insert: () => ({ values: fixture.audit }) },
}));
vi.mock("../middlewares/auth", () => ({ requireRole: () => (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock("../lib/openai", () => ({ hasOpenAI: () => false, getOpenAIModel: () => "test", getOpenAIUsageToday: vi.fn(), createStructuredResponse: vi.fn() }));
import router from "./ai-operations";
afterEach(() => vi.useRealTimers());
describe("daily briefing acceptance regressions", () => {
  it("uses Eastern today, excludes invoiced jobs and includes delayed job-only risks", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-30T02:00:00Z")); // Nov 29 in Knoxville
    fixture.rows = {
      jobs: [{ id: "active", jobNumber: "J-1003", status: "Approved", riskLevel: "Low", materialStatus: "Delayed" }, { id: "closed", status: "Invoiced", riskLevel: "Low", materialStatus: "Received" }],
      invoices: [{ id: "i1", invoiceNumber: "INV-1", status: "Sent", total: 35, balanceAmount: 35, dueDate: "2026-11-28" }, { id: "i2", invoiceNumber: "INV-2", status: "Overdue", total: 25, balanceAmount: 25, dueDate: "2026-11-30" }],
      leads: [{ id: "l1", stage: "New", followUpDate: "2026-11-30" }],
    };
    const app = express();
    app.use((req, _res, next) => { (req as unknown as { auth: { userId: string } }).auth = { userId: "owner" }; next(); });
    app.use(router);
    const response = await request(app).post("/ai/operations-brief");
    expect(response.status).toBe(200);
    expect(response.body.mode).toBe("fallback");
    expect(response.body.metrics).toMatchObject({ activeJobs: 1, materialExceptions: 1, overdueInvoices: 1, openInvoiceBalance: 60 });
    expect(response.body.priorities.some((row: { id: string }) => row.id === "job:active")).toBe(true);
    expect(response.body.priorities.some((row: { id: string }) => row.id === "lead:l1")).toBe(false);
    expect(response.body.risks[0]).not.toMatch(/No material exception/);
    expect(fixture.audit).toHaveBeenCalled();
  });
});
