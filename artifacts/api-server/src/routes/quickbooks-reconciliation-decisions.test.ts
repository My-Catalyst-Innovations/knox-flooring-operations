import express from "express";
import request from "supertest";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { readFile, readdir } from "node:fs/promises";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
const fixture = vi.hoisted(() => ({ engine: null as any, database: null as any, role: "owner", preview: null as any, afterRead: undefined as undefined | (() => Promise<void>), query: vi.fn(), provider: vi.fn() }));
vi.mock("@workspace/db", async () => {
  const schema = await import("@workspace/db/schema");
  const require = createRequire(fileURLToPath(new URL("../../../../lib/db/package.json", import.meta.url)));
  const { PGlite } = require("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  fixture.engine = new PGlite(); fixture.database = drizzle(fixture.engine, { schema });
  return { ...schema, db: fixture.database, withWorkspaceConnection: async (work: any) => work() };
});
vi.mock("@workspace/db/workspace", () => ({ workspaceEnvironment: () => ({ QUICKBOOKS_ENVIRONMENT: "sandbox", DEMO_MODE: "false" }), workspaceScopeKey: () => "reconciliation-decisions-fixture" }));
vi.mock("../lib/auth", async original => ({ ...await original<any>(), getSession: vi.fn(), SESSION_COOKIE: "fixture" }));
vi.mock("../lib/quickbooks", async original => ({ ...await original<any>(), qboQuery: fixture.query, qboRequest: fixture.provider }));
vi.mock("../lib/quickbooks-worker", async original => ({ ...await original<any>(), processQuickBooksQueue: vi.fn() }));
import { db, auditEventsTable, jobsTable, productsTable, quickbooksConnectionsTable as connections, quickbooksEntityMappingsTable as mappings, quickbooksSyncJobsTable as queue } from "@workspace/db";
import router from "./quickbooks";
import { QuickBooksRequestError } from "../lib/quickbooks";
const app = express().use(express.json(), (req, _res, next) => { req.auth = { userId: "owner", email: "owner@fixture.invalid", name: "Fictional Owner", role: fixture.role, actualRole: fixture.role, previewRole: fixture.preview, csrfToken: "fixture" } as any; next(); }, router).use((error: any, _req: any, res: any, _next: any) => res.status(error.status ?? 500).json({ error: error.message }));
const now = "2026-12-15T12:00:00Z";
const company = (id = "connection-a", realmId = "123") => ({ id, realmId, environment: "sandbox", status: "connected", companyName: "Fictional company", encryptedAccessToken: "synthetic", encryptedRefreshToken: "synthetic", accessTokenExpiresAt: "2099-01-01", refreshTokenExpiresAt: "2099-01-01", createdAt: now, updatedAt: now });
async function review(type = "customer") { const result = await request(app).post("/quickbooks/reconcile").expect(200); return result.body.candidates.find((row: any) => row.entityType === type); }
const body = (candidate: any, decision = "ignore", quickbooksId = "") => ({ decision, quickbooksId, connectionId: "connection-a", expectedMappingVersion: candidate.expectedMappingVersion, sourceFingerprint: candidate.sourceFingerprint, requestKey: crypto.randomUUID() });
const put = (data: object, type = "customer") => request(app).put(`/quickbooks/entity-mappings/${type}/${type === "customer" ? "job-a" : "product-a"}`).send(data);
beforeAll(async () => {
  const directory = new URL("../../../../lib/db/migrations/", import.meta.url);
  for (const name of (await readdir(directory)).filter(name => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort())
    for (const statement of (await readFile(new URL(name, directory), "utf8")).split("--> statement-breakpoint").filter(statement => statement.trim())) await fixture.engine.exec(statement);
}, 120_000);
beforeEach(async () => {
  await fixture.engine.exec("TRUNCATE audit_events,quickbooks_connections,quickbooks_entity_mappings,quickbooks_sync_jobs,jobs,products CASCADE");
  fixture.role = "owner"; fixture.preview = null; fixture.afterRead = undefined;
  const records = { Customer: [{ Id: "58", DisplayName: "Fictional customer", Active: true }], Item: [{ Id: "19", Name: "Fictional product", Sku: "000019", Type: "NonInventory", Active: true, SyncToken: "0" }] };
  fixture.query.mockReset().mockImplementation(async (statement: string) => ({ QueryResponse: records[statement.match(/from (\w+)/i)?.[1] as keyof typeof records] ? { [statement.match(/from (\w+)/i)![1]]: records[statement.match(/from (\w+)/i)![1] as keyof typeof records] } : {} }));
  fixture.provider.mockReset().mockImplementation(async (path: string, init?: RequestInit) => { if (init?.method && init.method !== "GET") throw new Error("Fixture forbids provider writes"); const callback = fixture.afterRead; fixture.afterRead = undefined; await callback?.(); return path.startsWith("/item/") ? { Item: records.Item[0] } : { Customer: records.Customer[0] }; });
  await db.insert(connections).values(company());
  await db.insert(jobsTable).values({ id: "job-a", jobNumber: "J-QBO03", customerName: "Fictional customer", flooringType: "Tile", materialStatus: "Not Ordered", priorityLevel: "Low", riskLevel: "Low", status: "New Lead", createdAt: now, updatedAt: now });
  await db.insert(productsTable).values({ id: "product-a", name: "Fictional product", sku: "000019", category: "LVP", unit: "sqft", inventoryType: "Inventory", quantityOnHand: 25, createdAt: now, updatedAt: now });
});
afterAll(async () => fixture.engine.close());
it("returns a persisted ignored decision on every import rather than reviving unresolved suggestions", async () => {
  await db.insert(mappings).values({ id: "ignored-a", entityType: "customer", localId: "job-a", quickbooksId: "ignored", realmId: "123", environment: "sandbox", status: "ignored", createdAt: now, updatedAt: now });
  expect(await review()).toMatchObject({ savedDecision: "ignored", expectedMappingVersion: expect.stringMatching(/^[a-f0-9]{64}$/), sourceFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(await review()).toMatchObject({ savedDecision: "ignored" });
  expect((await db.select().from(mappings))[0]).toMatchObject({ id: "ignored-a", status: "ignored", updatedAt: now });
});
it("saves Ignore without touching pending queues and recovers an identical lost reply without a second write", async () => {
  await db.insert(queue).values({ id: "pending", idempotencyKey: "pending", entityType: "customer", localId: "job-a", action: "create", status: "pending_approval", payload: {}, createdAt: now, updatedAt: now });
  const before = await db.select().from(queue), input = body(await review());
  const first = await put(input).expect(200), second = await put(input).expect(200);
  expect(second.body).toEqual(first.body);
  expect(await review()).toMatchObject({ savedDecision: "ignored" });
  expect(await db.select().from(queue)).toEqual(before);
  await request(app).post("/quickbooks/queue/approve").send({ ids: ["pending"] }).expect(409);
  expect(await db.select().from(queue)).toEqual(before);
  const receipts = (await db.select().from(auditEventsTable)).filter(row => row.details.requestKey === input.requestKey);
  expect(receipts).toHaveLength(1);
});
it("rejects stale mapping A to B to A and never rewrites an earlier receipt", async () => {
  const initial = body(await review()); await put(initial).expect(200);
  const ignored = await review(); await put(body(ignored, "link", "58")).expect(200);
  await put(body(await review())).expect(200);
  expect((await review()).expectedMappingVersion).not.toBe(ignored.expectedMappingVersion);
  await put(body(ignored, "link", "58")).expect(409);
  await put(initial).expect(409);
  expect((await review()).savedDecision).toBe("ignored");
});
it("rejects source and company changes after provider reads without writing a mapping", async () => {
  const input = body(await review(), "link", "58");
  fixture.afterRead = async () => { await db.update(jobsTable).set({ customerName: "Changed source", updatedAt: "2026-12-15T13:00:00Z" }).where(eq(jobsTable.id, "job-a")); };
  await put(input).expect(409); expect(await db.select().from(mappings)).toEqual([]);
  const fresh = body(await review(), "link", "58");
  fixture.afterRead = async () => { await db.delete(connections); await db.insert(connections).values(company("connection-b", "456")); };
  await put(fresh).expect(409); expect(await db.select().from(mappings)).toEqual([]);
});
it("never applies another company's Ignore and requires explicit fresh replacement review", async () => {
  await db.insert(mappings).values({ id: "foreign-a", entityType: "customer", localId: "job-a", quickbooksId: "ignored", realmId: "999", environment: "sandbox", status: "ignored", createdAt: now, updatedAt: now });
  const candidate = await review(); expect(candidate.savedDecision).toBe("other_company");
  await put(body(candidate)).expect(409);
  expect((await db.select().from(mappings))[0].realmId).toBe("999");
  await put({ ...body(candidate), confirmCompanyReplacement: true }).expect(200);
  expect(await review()).toMatchObject({ savedDecision: "ignored", savedCompany: { realmId: "123", environment: "sandbox" } });
});
it("holds related approved or retained attempts while allowing an unrelated failed history row", async () => {
  await db.insert(queue).values({ id: "unrelated", idempotencyKey: "unrelated", entityType: "invoice", localId: "other-invoice", action: "create", status: "failed", attempts: 1, payload: { quickBooksInvoiceCreateAttempt: { retained: true } }, createdAt: now, updatedAt: now });
  await put(body(await review())).expect(200);
  await db.insert(queue).values({ id: "related", idempotencyKey: "related", entityType: "customer", localId: "job-a", action: "create", status: "approved", payload: {}, createdAt: now, updatedAt: now });
  const before = await db.select().from(queue);
  await put(body(await review(), "link", "58")).expect(409);
  expect(await db.select().from(queue)).toEqual(before);
  expect((await review()).savedDecision).toBe("ignored");
});
it("requires the actual owner outside role preview and rejects missing review tokens", async () => {
  fixture.preview = "sales"; await request(app).post("/quickbooks/reconcile").expect(403);
  fixture.preview = null; await put({ decision: "ignore", connectionId: "connection-a" }).expect(400);
  expect(await db.select().from(mappings)).toEqual([]);
});
it("allows only one conflicting owner decision for the same reviewed version", async () => {
  const candidate = await review();
  const results = await Promise.all([put(body(candidate)), put(body(candidate, "link", "58"))]);
  expect(results.map(row => row.status).sort()).toEqual([200, 409]);
  expect((await db.select().from(mappings))).toHaveLength(1);
});

it("recovers an already-saved link receipt using local reads when the provider is now unavailable", async () => {
  const input = body(await review(), "link", "58");
  const first = await put(input).expect(200);
  expect(fixture.provider).toHaveBeenCalledTimes(1);
  fixture.provider.mockRejectedValue(new Error("Provider unavailable after the original confirmed mapping"));
  const recovered = await put(input).expect(200);
  expect(recovered.body).toEqual(first.body);
  expect(fixture.provider).toHaveBeenCalledTimes(1);
});

it("protects product identity even when a revision changes with the same timestamp", async () => {
  const version = await review("item");
  fixture.afterRead = async () => {
    await db.update(productsTable).set({ supplier: "Changed supplier", revision: 2 }).where(eq(productsTable.id, "product-a"));
  };
  await put(body(version, "link", "19"), "item").expect(409);
  expect(await db.select().from(mappings)).toEqual([]);
  expect((await review("item")).sourceFingerprint).not.toBe(version.sourceFingerprint);
});

it("returns useful guidance on a missing numeric item ID and retains the current decision", async () => {
  await put(body(await review("item")), "item").expect(200);
  const stored = await db.select().from(mappings);
  fixture.provider.mockRejectedValue(new QuickBooksRequestError("Private provider detail", 400, "ValidationFault", "610"));
  const response = await put(body(await review("item"), "link", "777"), "item").expect(409);
  expect(response.body.error).toMatch(/unavailable in this company/);
  expect(response.body.error).not.toContain("Private provider detail");
  expect(await db.select().from(mappings)).toEqual(stored);
});

it("permits exact same-link reaffirmation and retains completed history without rewriting its queue", async () => {
  await put(body(await review(), "link", "58")).expect(200);
  await db.insert(queue).values({ id: "complete", idempotencyKey: "complete", entityType: "customer", localId: "job-a", action: "create", status: "completed", attempts: 1, approvedAt: now, payload: { quickBooksGenericExportAttempt: { retained: true } }, createdAt: now, updatedAt: now });
  const saved = await db.select().from(mappings), before = await db.select().from(queue);
  await put(body(await review(), "link", "58")).expect(200);
  expect(await db.select().from(mappings)).toEqual(saved);
  await put(body(await review())).expect(200);
  expect(await db.select().from(queue)).toEqual(before);
  expect((await review()).savedDecision).toBe("ignored");
});

it("protects the old exact manual customer link contract while refusing retained work and saved decisions", async () => {
  const manual = { decision: "link", manualCustomerLink: true, connectionId: "connection-a", expectedCustomerId: null, expectedCustomerName: "Fictional customer", expectedQuickBooksName: "Fictional customer", quickbooksId: "58" };
  await db.insert(queue).values({ id: "approved", idempotencyKey: "approved", entityType: "customer", localId: "job-a", action: "create", status: "approved", payload: {}, createdAt: now, updatedAt: now });
  await put(manual).expect(409);
  expect(await db.select().from(mappings)).toEqual([]);
  await db.delete(queue);
  await put(body(await review())).expect(200);
  await put(manual).expect(409);
  const candidate = await review();
  const first = await put({ ...manual, ...body(candidate, "link", "58") }).expect(200);
  const second = await put(manual).expect(200);
  expect(second.body.id).toBe(first.body.id);
  expect((await review()).savedDecision).toBe("linked");
});
