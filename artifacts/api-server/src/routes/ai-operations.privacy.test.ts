import express from "express";
import cookieParser from "cookie-parser";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const f = vi.hoisted(() => ({ engine: null as any, database: null as any, sql: [] as string[], configured: false, limit: "100", response: "valid", requests: [] as any[], provider: vi.fn() }));
vi.mock("@workspace/db", async () => { const schema = await import("@workspace/db/schema"), require = createRequire(fileURLToPath(new URL("../../../../lib/db/package.json", import.meta.url))), { PGlite } = require("@electric-sql/pglite"), { drizzle } = await import("drizzle-orm/pglite"); f.engine = new PGlite(); f.database = drizzle(f.engine, { schema, logger: { logQuery(query: string) { f.sql.push(query); } } }); return { ...schema, db: f.database }; });
vi.mock("@workspace/db/workspace", () => ({ workspaceEnvironment: () => ({ APP_BASE_URL: "https://fictional-privacy.invalid", OPENAI_API_KEY: f.configured ? "Synthetic-provider-fixture-only" : undefined, OPENAI_ESTIMATOR_MODEL: "original-helper-controlled-model", OPENAI_DAILY_REQUEST_LIMIT: f.limit }), workspaceScopeKey: () => "privacy-schema31", currentWorkspace: () => null }));
vi.mock("./staff", () => ({ default: express.Router() })); vi.mock("./profile", () => ({ default: express.Router() }));
vi.mock("../lib/comms", () => ({ CommsError: class extends Error {}, availableCommunicationProviders: () => ({ email: false }), emailAddress: () => false, isDemoDeliveryEnvironment: () => false, passwordResetLink: () => null, sendPasswordResetEmail: vi.fn(() => { throw Error("No email in privacy fixture"); }) }));
// The original openai.ts helper is deliberately NOT mocked or edited.
import { db, usersTable, jobsTable, invoicesTable, leadsTable, materialsTable, tasksTable, proposalsTable, quickbooksSyncJobsTable, aiRequestAuditsTable } from "@workspace/db";
import { hashPassword } from "../lib/auth";
import { requireAuth, enforceRoleAccess } from "../middlewares/auth";
import auth from "./auth";
import briefing from "./ai-operations";
const app = express().use(express.json(), cookieParser(), auth, requireAuth, enforceRoleAccess, briefing);
app.get("/invoices", async (_req, res) => res.json(await db.select().from(invoicesTable)));
const clients: Record<string, { agent: ReturnType<typeof request.agent>; csrf: string }> = {}, password = "Synthetic-BRF05-Only-123";
let businessBefore = "";
const businessRows = async () => JSON.stringify(await Promise.all([jobsTable, invoicesTable, leadsTable, materialsTable, tasksTable, proposalsTable, quickbooksSyncJobsTable].map(table => db.select().from(table))));
const build = (role: string) => clients[role].agent.post("/ai/operations-brief").set("x-csrf-token", clients[role].csrf);
beforeAll(async () => {
  const dir = new URL("../../../../lib/db/migrations/", import.meta.url), names = (await readdir(dir)).filter(name => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort();
  expect(names).toHaveLength(32); expect(names.at(-1)).toBe("0031_vendor_bill_receipt_allocations.sql");
  for (const name of names) for (const sql of (await readFile(new URL(name, dir), "utf8")).split("--> statement-breakpoint").filter(value => value.trim())) await f.engine.exec(sql);
  const now = new Date().toISOString(), hash = await hashPassword(password);
  for (const role of ["owner-a", "owner-b", "sales", "operations", "installer"]) await db.insert(usersTable).values({ id: role, email: `${role}@privacy.invalid`, name: "Synthetic " + role, role: role.startsWith("owner") ? "owner" : role, passwordHash: hash, active: true, createdAt: now, updatedAt: now });
  await db.insert(jobsTable).values({ id: "job", jobNumber: "J-PRIVACY", customerName: "PRIVATE-CUSTOMER-NAME", flooringType: "Tile", materialStatus: "Delayed", riskLevel: "High", priorityLevel: "Medium", status: "Approved", actualRevenue: 7654, notes: "UNUSED-PRIVATE-NOTE", createdAt: now, updatedAt: now });
  await db.insert(invoicesTable).values({ id: "invoice-private", invoiceNumber: "PRIVATE-INVOICE-4321", jobId: "job", jobNumber: "J-PRIVACY", customerName: "PRIVATE-CUSTOMER-NAME", total: 4321, balanceAmount: 4321, status: "Overdue", dueDate: "2020-01-01", createdAt: now, updatedAt: now });
  await db.insert(leadsTable).values({ id: "lead", customerName: "SALES-ONLY-CUSTOMER", flooringInterest: "Tile", source: "Fictional", stage: "New", city: "SALES-ONLY-CITY", estimatedValue: 8765, followUpDate: "2020-01-01", createdAt: now, updatedAt: now });
  await db.insert(proposalsTable).values({ id: "proposal", customerName: "SALES-ONLY-CUSTOMER", flooringType: "Tile", status: "Sent", estimatedPrice: 9876, createdAt: now });
  await db.insert(materialsTable).values({ id: "material", jobId: "job", jobNumber: "J-PRIVACY", customer: "PRIVATE-CUSTOMER-NAME", flooringType: "Tile", damaged: true, status: "Damaged", notes: "UNUSED-PRIVATE-NOTE" });
  await db.insert(tasksTable).values({ id: "task", title: "Confirm fictional crew", status: "Open", startAt: "2020-01-01T00:00:00Z", endAt: "2020-01-02T00:00:00Z", createdAt: now, updatedAt: now });
  for (const role of ["owner-a", "owner-b", "sales", "operations", "installer"]) { const agent = request.agent(app), result = await agent.post("/auth/login").send({ email: `${role}@privacy.invalid`, password }).expect(200); clients[role] = { agent, csrf: result.body.csrfToken }; }
  businessBefore = await businessRows(); vi.stubGlobal("fetch", f.provider);
}, 120000);
beforeEach(async () => {
  f.configured = false; f.limit = "100"; f.response = "valid"; f.requests = []; f.provider.mockReset();
  await f.engine.exec("TRUNCATE ai_request_audits");
  await clients["owner-a"].agent.post("/auth/persona").set("x-csrf-token", clients["owner-a"].csrf).send({ role: null }).expect(200); f.sql = [];
  f.provider.mockImplementation(async (url: string, options: RequestInit) => {
    expect(url).toBe("https://api.openai.com/v1/responses"); expect(options.method).toBe("POST");
    const body = JSON.parse(String(options.body)); f.requests.push(body);
    if (f.response === "http-error") return Response.json({ error: { message: "PRIVATE-INVOICE-4321 secret provider diagnostic" } }, { status: 503 });
    if (f.response === "timeout") throw new DOMException("PRIVATE-INVOICE-4321 timeout diagnostic", "TimeoutError");
    const input = JSON.parse(body.input), value: any = { executiveSummary: "Validated role guidance", priorityIds: input.candidates.map((row: any) => row.id), handoffs: ["Confirm readiness"], opportunities: [], risks: [], confidence: "high" };
    if (f.response === "extra") value.hiddenOwnerFinance = "PRIVATE-INVOICE-4321";
    if (f.response === "unknown-id") value.priorityIds = ["invoice:unavailable-private"];
    if (f.response === "bad-shape") value.executiveSummary = null;
    return Response.json({ status: "completed", model: "controlled-response-model", output_text: f.response === "malformed" ? "{ BROKEN PRIVATE-INVOICE-4321" : JSON.stringify(value), usage: { input_tokens: 4, output_tokens: 2 } });
  });
});
afterAll(async () => { vi.unstubAllGlobals(); try { if (businessBefore) expect(await businessRows()).toBe(businessBefore); } finally { await f.engine?.close(); } });
describe("BRF05 actual original-helper/schema31 integration", () => {
  it("retains Owner finance and an honest no-key explanation", async () => { const { body } = await build("owner-a").expect(200); expect(body.metrics.openInvoiceBalance).toBe(4321); expect(body.priorities.some((p: any) => p.function === "Finance")).toBe(true); expect(body.fallbackReason).toContain("OpenAI is not configured"); expect(f.requests).toHaveLength(0); });
  it.each(["sales", "operations"])("filters before SQL/provider/response boundaries for real %s session", async role => { await clients[role].agent.get("/invoices").expect(403); f.sql = []; const { body } = await build(role).expect(200); expect(body.metrics.openInvoiceBalance).toBeUndefined(); expect(body.accessRole).toBe(role); expect(body.metrics).not.toHaveProperty("openInvoiceBalance"); expect(body.metrics).not.toHaveProperty("overdueInvoices"); expect(JSON.stringify(body)).not.toMatch(/PRIVATE-INVOICE|4321|4,321|7654|UNUSED-PRIVATE|PRIVATE-CUSTOMER/); expect(f.sql.join("\n")).not.toMatch(/from "invoices"/); if (role === "operations") { expect(f.sql.join("\n")).not.toMatch(/from "leads"|from "proposals"/); expect(body.metrics).toEqual({ activeJobs: 1, materialExceptions: 1 }); } else { expect(f.sql.join("\n")).not.toMatch(/from "materials"/); expect(body.metrics).toEqual({ openLeads: 1, activeJobs: 1, proposalsAwaitingDecision: 1 }); } });
  it("denies Installer and unauthenticated or bad-CSRF requests before business/provider reads", async () => { await build("installer").expect(403); await request(app).post("/ai/operations-brief").expect(401); await clients.operations.agent.post("/ai/operations-brief").set("x-csrf-token", "wrong").expect(403); expect(f.sql.join("\n")).not.toMatch(/from "invoices"|from "jobs"|from "leads"/); expect(f.requests).toHaveLength(0); });
  it("uses effective Owner preview without altering an independent Owner and cannot escalate real Operations", async () => { await clients["owner-a"].agent.post("/auth/persona").set("x-csrf-token", clients["owner-a"].csrf).send({ role: "operations" }).expect(200); expect((await build("owner-a").expect(200)).body.metrics).not.toHaveProperty("openInvoiceBalance"); expect((await build("owner-b").expect(200)).body.metrics.openInvoiceBalance).toBe(4321); await clients.operations.agent.post("/auth/persona").set("x-csrf-token", clients.operations.csrf).send({ role: null }).expect(403); });
  it.each(["owner-a", "sales", "operations"])("uses the untouched original helper for configured %s with role-scoped input/cache and whitelisted output", async role => { f.configured = true; const { body } = await build(role).expect(200); expect(body.mode).toBe("live"); const sent = f.requests[0], input = JSON.parse(sent.input); expect(sent.store).toBe(false); expect(input.role).toBe(role === "owner-a" ? "owner" : role); expect(sent.prompt_cache_key).toBe(`knox-operations-brief-privacy-2026.2:${input.role}`); expect(body).not.toHaveProperty("priorityIds"); if (role !== "owner-a") expect(JSON.stringify(input)).not.toMatch(/PRIVATE-INVOICE|4321|4,321|7654|UNUSED-PRIVATE|PRIVATE-CUSTOMER/); if (role === "operations") expect(JSON.stringify(input)).not.toMatch(/SALES-ONLY|8765|9876/); expect((await db.select().from(aiRequestAuditsTable))[0].status).toBe("success"); });
  it("recovers from original-helper HTTP failure without exposing its provider diagnostic or changing business rows", async () => { f.configured = true; f.response = "http-error"; const first = await build("operations").expect(200); expect(first.body.mode).toBe("fallback"); expect(first.body.fallbackReason).toContain("OpenAI could not complete"); expect(JSON.stringify(first.body)).not.toMatch(/PRIVATE-INVOICE|secret provider/); f.response = "valid"; const next = await build("operations").expect(200); expect(next.body.mode).toBe("live"); expect(f.requests).toHaveLength(2); expect((await db.select().from(aiRequestAuditsTable)).map(row => row.status)).toEqual(["fallback", "success"]); expect(await businessRows()).toBe(businessBefore); });
  it.each(["malformed", "extra", "unknown-id", "bad-shape", "timeout"])("labels %s output/error as fallback and never spreads private provider fields", async kind => { f.configured = true; f.response = kind; const { body } = await build("operations").expect(200); expect(body.mode).toBe("fallback"); expect(body.model).toBeNull(); expect(body.fallbackReason).toBeTruthy(); expect(body).not.toHaveProperty("hiddenOwnerFinance"); expect(JSON.stringify(body)).not.toMatch(/PRIVATE-INVOICE|secret provider|unavailable-private/); expect((await db.select().from(aiRequestAuditsTable))[0].status).toBe("fallback"); });
  it("explains the existing request limit without calling the provider", async () => { f.configured = true; f.limit = "1"; await db.insert(aiRequestAuditsTable).values({ id: "quota", model: "fixture", promptVersion: "fixture", status: "success", createdAt: new Date().toISOString() }); const { body } = await build("operations").expect(200); expect(body.mode).toBe("fallback"); expect(body.fallbackReason).toContain("Daily OpenAI request limit reached"); expect(f.requests).toHaveLength(0); });
});
