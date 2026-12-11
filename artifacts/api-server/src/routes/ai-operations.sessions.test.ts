import express from "express";
import cookieParser from "cookie-parser";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const fixture = vi.hoisted(() => ({ database: null as any, engine: null as any, sql: [] as string[], configured: false, ai: vi.fn() }));
vi.mock("@workspace/db", async () => {
  const schema = await import("@workspace/db/schema");
  const require = createRequire(fileURLToPath(new URL("../../../../lib/db/package.json", import.meta.url)));
  const { PGlite } = require("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  fixture.engine = new PGlite();
  fixture.database = drizzle(fixture.engine, { schema, logger: { logQuery(query: string) { fixture.sql.push(query); } } });
  return { ...schema, db: fixture.database };
});
vi.mock("@workspace/db/workspace", () => ({ workspaceEnvironment: () => ({ APP_BASE_URL: "https://fictional-privacy.invalid" }), workspaceScopeKey: () => "fictional-privacy", currentWorkspace: () => null }));
vi.mock("./staff", () => ({ default: express.Router() }));
vi.mock("./profile", () => ({ default: express.Router() }));
vi.mock("../lib/comms", () => ({ CommsError: class extends Error {}, availableCommunicationProviders: () => ({ email: false }), emailAddress: () => false, isDemoDeliveryEnvironment: () => false, passwordResetLink: () => null, sendPasswordResetEmail: vi.fn(() => { throw new Error("No email allowed in fixture"); }) }));
vi.mock("../lib/openai", async importOriginal => ({
  ...await importOriginal<typeof import("../lib/openai")>(), hasOpenAI: () => fixture.configured, getOpenAIModel: () => "controlled-provider", getOpenAIUsageToday: async () => ({ remaining: 10, limit: 10 }), createStructuredResponse: fixture.ai }));
import { db, usersTable, invoicesTable, jobsTable, leadsTable, proposalsTable, materialsTable, tasksTable, sessionsTable, quickbooksSyncJobsTable } from "@workspace/db";
import { hashPassword } from "../lib/auth";
import { requireAuth, enforceRoleAccess } from "../middlewares/auth";
import authRouter from "./auth";
import briefingRouter from "./ai-operations";

const app = express().use(express.json(), cookieParser(), authRouter, requireAuth, enforceRoleAccess, briefingRouter);
// A protected table read uses the existing shared role boundary. The actual
// briefing/auth routers above are not replaced by a fixture authorization rule.
app.get("/invoices", async (_req, res) => { res.json(await db.select().from(invoicesTable)); });
const password = "Fictional-Privacy-Fixture-Only-123";
const clients: Record<string, { agent: ReturnType<typeof request.agent>; csrf: string; id: string }> = {};
let businessBefore = "";
async function businessRows() { return JSON.stringify(await Promise.all([jobsTable, invoicesTable, leadsTable, proposalsTable, materialsTable, tasksTable, quickbooksSyncJobsTable].map(table => db.select().from(table)))); }
async function signIn(role: string) {
  const agent = request.agent(app);
  const result = await agent.post("/auth/login").send({ email: `${role}@fixture.invalid`, password }).expect(200);
  expect(result.body.user.role).toBe(role.startsWith("owner") ? "owner" : role);
  return { agent, csrf: result.body.csrfToken, id: result.body.user.id };
}
const postBrief = (key: string) => clients[key].agent.post("/ai/operations-brief").set("x-csrf-token", clients[key].csrf);
beforeAll(async () => {
  const migrationDirectory = new URL("../../../../lib/db/migrations/", import.meta.url);
  const migrations = (await readdir(migrationDirectory)).filter(name => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort();
  // Apply every migration in this source checkout, including future additions.
  expect(migrations.length).toBeGreaterThan(0);
  for (const name of migrations) {
    const sql = await readFile(new URL(name, migrationDirectory), "utf8");
    for (const statement of sql.split("--> statement-breakpoint").map(value => value.trim()).filter(Boolean)) await fixture.engine.exec(statement);
  }
  const now = new Date().toISOString();
  const passwordHash = await hashPassword(password); // Actual installed native Argon2, no adapter.
  for (const role of ["owner-a", "owner-b", "sales", "operations", "installer"]) await db.insert(usersTable).values({ id: role, email: `${role}@fixture.invalid`, name: `Fictional ${role}`, passwordHash, role: role.startsWith("owner") ? "owner" : role, active: true, createdAt: now, updatedAt: now });
  await db.insert(jobsTable).values({ id: "job-private", jobNumber: "J-FIXTURE", customerName: "Fictional privacy customer", flooringType: "Tile", materialStatus: "Delayed", riskLevel: "High", priorityLevel: "Medium", status: "Approved", actualRevenue: 7654, notes: "UNUSED-JOB-PRIVATE-NOTE", createdAt: now, updatedAt: now });
  await db.insert(invoicesTable).values({ id: "invoice-private", invoiceNumber: "PRIVATE-INVOICE-4321", jobId: "job-private", jobNumber: "J-FIXTURE", customerName: "Fictional privacy customer", status: "Overdue", total: 4321, balanceAmount: 4321, dueDate: "2020-01-01", createdAt: now, updatedAt: now });
  await db.insert(leadsTable).values({ id: "lead-sales", customerName: "SALES-ONLY-CUSTOMER", flooringInterest: "Tile", source: "Fictional", stage: "New", city: "SALES-ONLY-CITY", estimatedValue: 8765, followUpDate: "2020-01-01", createdAt: now, updatedAt: now });
  await db.insert(proposalsTable).values({ id: "proposal-sales", customerName: "SALES-ONLY-CUSTOMER", flooringType: "Tile", status: "Sent", estimatedPrice: 9876, createdAt: now });
  await db.insert(materialsTable).values({ id: "material-ops", jobId: "job-private", jobNumber: "J-FIXTURE", customer: "Fictional privacy customer", flooringType: "Tile", damaged: true, status: "Damaged", notes: "UNUSED-MATERIAL-NOTE" });
  await db.insert(tasksTable).values({ id: "task-ops", title: "Confirm fictional crew arrival", status: "Open", startAt: "2020-01-01T00:00:00Z", endAt: "2020-01-02T00:00:00Z", createdAt: now, updatedAt: now });
  for (const role of ["owner-a", "owner-b", "sales", "operations", "installer"]) clients[role] = await signIn(role);
  businessBefore = await businessRows();
}, 120_000);
beforeEach(async () => {
  fixture.configured = false; fixture.ai.mockReset();
  fixture.ai.mockResolvedValue({ value: { executiveSummary: "Role-authorized work only", priorityIds: ["invoice:invoice-private", "job:job-private", "material:material-ops", "task:task-ops"], handoffs: ["Confirm readiness"], opportunities: [], risks: [], confidence: "high" }, model: "controlled-provider", usage: { inputTokens: 2, outputTokens: 3 } });
  if (clients["owner-a"]) await clients["owner-a"].agent.post("/auth/persona").set("x-csrf-token", clients["owner-a"].csrf).send({ role: null }).expect(200);
  fixture.sql = [];
});
afterAll(async () => {
  if (fixture.engine) {
    try { if (businessBefore) expect(await businessRows()).toBe(businessBefore); } finally { await fixture.engine.close(); }
  }
});

describe("separate real-session briefing privacy", () => {
  it("keeps the actual Owner table read and financial briefing", async () => {
    const rows = await clients["owner-a"].agent.get("/invoices").expect(200);
    expect(rows.body[0].balanceAmount).toBe(4321);
    const { body } = await postBrief("owner-a").expect(200);
    expect(body.metrics.openInvoiceBalance).toBe(4321);
    expect(body.priorities.some((p: any) => p.id === "invoice:invoice-private")).toBe(true);
  });

  it("denies direct invoices and excludes protected sources from the Operations HTTP response", async () => {
    await clients.operations.agent.get("/invoices").expect(403);
    fixture.sql = [];
    const { body } = await postBrief("operations").expect(200);
    expect(body.accessRole).toBe("operations");
    expect(body.metrics).toEqual({ activeJobs: 1, materialExceptions: 1 });
    expect(JSON.stringify(body)).not.toMatch(/PRIVATE-INVOICE|4321|4,321|7654|8765|9876|SALES-ONLY|UNUSED-/);
    expect(fixture.sql.join("\n")).not.toMatch(/from "invoices"|from "leads"|from "proposals"/);
    expect(body.priorities.some((p: any) => p.id === "material:material-ops")).toBe(true);
  });

  it("retains Sales follow-ups without invoice or material table access", async () => {
    await clients.sales.agent.get("/invoices").expect(403);
    fixture.sql = [];
    const { body } = await postBrief("sales").expect(200);
    expect(body.metrics.openLeads).toBe(1); expect(body.metrics.proposalsAwaitingDecision).toBe(1);
    expect(body.metrics).not.toHaveProperty("materialExceptions");
    expect(JSON.stringify(body)).not.toMatch(/PRIVATE-INVOICE|4321|4,321|7654|UNUSED-/);
    expect(fixture.sql.join("\n")).not.toMatch(/from "invoices"|from "materials"/);
  });

  it("denies the actual Installer before business-source reads", async () => {
    await postBrief("installer").expect(403);
    expect(fixture.sql.join("\n")).not.toMatch(/from "invoices"|from "jobs"|from "materials"|from "leads"/);
  });

  it("restricts one Owner preview without changing an independent Owner session", async () => {
    await clients["owner-a"].agent.post("/auth/persona").set("x-csrf-token", clients["owner-a"].csrf).send({ role: "operations" }).expect(200);
    const preview = await postBrief("owner-a").expect(200);
    expect(preview.body.accessRole).toBe("operations");
    expect(preview.body.metrics).not.toHaveProperty("openInvoiceBalance");
    await clients["owner-a"].agent.get("/invoices").expect(403);
    const separate = await postBrief("owner-b").expect(200);
    expect(separate.body.accessRole).toBe("owner"); expect(separate.body.metrics.openInvoiceBalance).toBe(4321);
    await clients["owner-a"].agent.post("/auth/persona").set("x-csrf-token", clients["owner-a"].csrf).send({ role: null }).expect(200);
    expect((await postBrief("owner-a").expect(200)).body.metrics.openInvoiceBalance).toBe(4321);
  });

  it("uses Sales preview access and refuses preview escalation by a real restricted account", async () => {
    await clients["owner-a"].agent.post("/auth/persona").set("x-csrf-token", clients["owner-a"].csrf).send({ role: "sales" }).expect(200);
    const { body } = await postBrief("owner-a").expect(200);
    expect(body.accessRole).toBe("sales"); expect(body.metrics).not.toHaveProperty("openInvoiceBalance");
    await clients.operations.agent.post("/auth/persona").set("x-csrf-token", clients.operations.csrf).send({ role: null }).expect(403);
    expect((await postBrief("operations").expect(200)).body.accessRole).toBe("operations");
  });

  it("requires the real session's CSRF token before any briefing source or provider call", async () => {
    await clients.operations.agent.post("/ai/operations-brief").set("x-csrf-token", "wrong-token").expect(403);
    expect(fixture.sql.join("\n")).not.toMatch(/from "jobs"|from "materials"|from "invoices"/);
    expect(fixture.ai).not.toHaveBeenCalled();
  });

  it("sends only role-scoped real rows to the controlled provider and returns grounded IDs", async () => {
    fixture.configured = true;
    const { body } = await postBrief("operations").expect(200);
    const input = fixture.ai.mock.calls[0][0].input;
    expect(input.role).toBe("operations");
    expect(JSON.stringify(input)).not.toMatch(/PRIVATE-INVOICE|4321|4,321|7654|8765|9876|SALES-ONLY|UNUSED-/);
    expect(body.mode).toBe("live");
    expect(body.priorities.every((p: any) => p.function !== "Finance")).toBe(true);
  });

  it("recovers from a controlled provider failure without leaking its diagnostic", async () => {
    fixture.configured = true; fixture.ai.mockRejectedValueOnce(new Error("PRIVATE-INVOICE-4321 request diagnostic"));
    const failure = await postBrief("operations").expect(200);
    expect(failure.body.mode).toBe("fallback"); expect(JSON.stringify(failure.body)).not.toContain("PRIVATE-INVOICE");
    expect(failure.body.fallbackReason).toContain("OpenAI could not complete");
    const success = await postBrief("operations").expect(200);
    expect(success.body.mode).toBe("live"); expect(success.body.accessRole).toBe("operations");
  });

  it("removes a logged-out session while a separate Owner stays signed in", async () => {
    const other = await signIn("operations");
    await other.agent.post("/auth/logout").set("x-csrf-token", other.csrf).expect(204);
    await other.agent.post("/ai/operations-brief").set("x-csrf-token", other.csrf).expect(401);
    expect((await postBrief("owner-b").expect(200)).body.accessRole).toBe("owner");
    expect((await db.select().from(sessionsTable)).length).toBe(5);
  });
});
