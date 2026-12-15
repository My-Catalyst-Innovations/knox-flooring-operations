import express from "express";
import request from "supertest";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { readFile, readdir } from "node:fs/promises";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ engine: null as any, database: null as any, items: [] as any[], role: "owner", preview: null as any, afterCatalog: undefined as undefined | (() => Promise<void>), query: vi.fn(), provider: vi.fn() }));
vi.mock("@workspace/db", async () => {
  const schema = await import("@workspace/db/schema");
  const require = createRequire(fileURLToPath(new URL("../../../../lib/db/package.json", import.meta.url)));
  const native = process.env.QBO_QUANTITY_POLICY_TEST_DATABASE_URL;
  if (native) {
    const url = new URL(native);
    if (url.hostname !== "127.0.0.1" || url.protocol !== "postgresql:" || !/^\/qbo_quantity_policy_[a-f0-9]{32}$/.test(url.pathname)) throw new Error("Disposable quantity-policy database boundary refused");
    const { Pool } = require("pg"); const { drizzle } = await import("drizzle-orm/node-postgres");
    const pool = new Pool({ connectionString: native, max: 2 });
    fixture.engine = { exec: (sql: string) => pool.query(sql), close: () => pool.end() }; fixture.database = drizzle(pool, { schema });
  } else {
    const { PGlite } = require("@electric-sql/pglite"); const { drizzle } = await import("drizzle-orm/pglite");
    fixture.engine = new PGlite(); fixture.database = drizzle(fixture.engine, { schema });
  }
  return { ...schema, db: fixture.database, withWorkspaceConnection: async (work: any) => work() };
});
vi.mock("@workspace/db/workspace", () => ({ workspaceEnvironment: () => ({ QUICKBOOKS_ENVIRONMENT: "sandbox", DEMO_MODE: "false" }), workspaceScopeKey: () => "quantity-policy-http-fixture" }));
vi.mock("../lib/auth", () => ({ audit: vi.fn(), getSession: vi.fn(), SESSION_COOKIE: "fixture" }));
vi.mock("../lib/quickbooks", async original => ({ ...await original<any>(), qboQuery: fixture.query, qboRequest: fixture.provider }));
vi.mock("../lib/quickbooks-worker", async original => ({ ...await original<any>(), processQuickBooksQueue: vi.fn() }));
import { db, jobsTable, productsTable, quickbooksConnectionsTable as connections, quickbooksCompanyQuantityPoliciesTable as policies, quickbooksEntityMappingsTable as mappings, quickbooksSyncJobsTable as queue } from "@workspace/db";
import router from "./quickbooks";
import stockRouter from "./quickbooks-inventory-reconciliation";
const app = express().use(express.json(), (req, _res, next) => {
  req.auth = { userId: "owner", email: "owner@fixture.invalid", name: "Fictional Owner", role: fixture.role, actualRole: fixture.role, previewRole: fixture.preview, csrfToken: "fixture" } as any;
  next();
}, router, stockRouter).use((error: any, _req: any, res: any, _next: any) => res.status(error.status ?? 500).json({ error: error.message }));
const now = "2026-12-14T12:00:00Z";
const company = (id = "connection-a", realmId = "123") => ({ id, realmId, environment: "sandbox", status: "connected", companyName: "Fictional company", encryptedAccessToken: "synthetic", encryptedRefreshToken: "synthetic", accessTokenExpiresAt: "2099-01-01", refreshTokenExpiresAt: "2099-01-01", createdAt: now, updatedAt: now });
const save = (mode: string, expectedRevision = 0, connectionId = "connection-a") => request(app).put("/quickbooks/quantity-policy").send({ mode, expectedRevision, connectionId });
const link = (decision = "link", quickbooksId = "17") => ({ expect: async (status: number) => {
  const imported = await request(app).post("/quickbooks/reconcile").expect(200);
  const candidate = imported.body.candidates.find((row: any) => row.entityType === "item" && row.localId === "product-a");
  return request(app).put("/quickbooks/entity-mappings/item/product-a").send({ decision, quickbooksId, connectionId: "connection-a", expectedMappingVersion: candidate.expectedMappingVersion, sourceFingerprint: candidate.sourceFingerprint, requestKey: crypto.randomUUID() }).expect(status);
} });
beforeAll(async () => {
  const directory = new URL("../../../../lib/db/migrations/", import.meta.url);
  for (const name of (await readdir(directory)).filter(name => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort())
    for (const statement of (await readFile(new URL(name, directory), "utf8")).split("--> statement-breakpoint").filter(statement => statement.trim())) await fixture.engine.exec(statement);
}, 120_000);
beforeEach(async () => {
  await fixture.engine.exec("TRUNCATE quickbooks_company_quantity_policies,quickbooks_connections,quickbooks_entity_mappings,quickbooks_sync_jobs,products CASCADE");
  fixture.items = [{ Id: "17", Type: "NonInventory", Active: true, Name: "Fictional floor", Sku: "FLOOR", SyncToken: "0" }, { Id: "18", Type: "Inventory", Active: true, Name: "Fictional tracked floor", Sku: "TRACKED", SyncToken: "0" }];
  fixture.role = "owner"; fixture.preview = null; fixture.afterCatalog = undefined;
  fixture.query.mockReset().mockImplementation(async () => { const rows = structuredClone(fixture.items); const callback = fixture.afterCatalog; fixture.afterCatalog = undefined; await callback?.(); return { QueryResponse: { Item: rows } }; });
  fixture.provider.mockReset().mockImplementation(async (path, init) => { if (init?.method && init.method !== "GET") throw new Error("No provider write is permitted in this HTTP fixture"); return { Item: fixture.items.find(item => `/item/${item.Id}` === path) }; });
  await db.insert(connections).values(company());
  await db.insert(productsTable).values({ id: "product-a", name: "Fictional floor", sku: "FLOOR", category: "LVP", unit: "sqft", inventoryType: "Inventory", quantityOnHand: 25, createdAt: now, updatedAt: now });
});
afterAll(async () => fixture.engine.close());

it("opens an existing company as unreviewed without changing rows or stock", async () => {
  const result = await request(app).get("/quickbooks/quantity-policy").expect(200);
  expect(result.body).toMatchObject({ mode: "unreviewed", revision: 0, connectionId: "connection-a", realmId: "123", environment: "sandbox" });
  expect(await db.select().from(policies)).toEqual([]);
  expect((await db.select().from(productsTable))[0]).toMatchObject({ inventoryType: "Inventory", quantityOnHand: 25 });
});
it("keeps normal customer approval usable while the quantity choice is unreviewed", async () => {
  await db.insert(jobsTable).values({ id: "job-a", jobNumber: "J-ONLY-CUSTOMER", customerName: "Fictional customer", flooringType: "Tile", materialStatus: "Not Ordered", priorityLevel: "Low", riskLevel: "Low", status: "Approved", createdAt: now, updatedAt: now }).onConflictDoNothing();
  await db.insert(queue).values({ id: "customer-review", idempotencyKey: "customer-review", entityType: "customer", localId: "job-a", action: "create", status: "pending_approval", payload: {}, createdAt: now, updatedAt: now });
  await request(app).post("/quickbooks/queue/approve").send({ ids: ["customer-review"] }).expect(200);
  expect((await db.select().from(queue))[0].status).toBe("approved");
  expect(await db.select().from(policies)).toEqual([]);
  expect(fixture.provider).not.toHaveBeenCalled();
});
it("lets Works retain physical stock while the owner links an existing NonInventory item and explicitly saves Off", async () => {
  await link().expect(200);
  const result = await save("works_only").expect(200);
  expect(result.body).toMatchObject({ mode: "works_only", revision: 1, inventoryMappings: 0, unverifiedMappings: 0, mappings: [{ itemType: "NonInventory", compatibleWithWorksOnly: true }] });
  expect((await db.select().from(productsTable))[0]).toMatchObject({ inventoryType: "Inventory", quantityOnHand: 25 });
  expect(fixture.provider.mock.calls.every(([, init]) => !init?.method || init.method === "GET")).toBe(true);
});
it("shows Non-inventory stock comparison as not tracked rather than a failed reconciliation", async () => {
  await link().expect(200); await save("works_only").expect(200);
  const result = await request(app).get("/quickbooks/stock-reconciliation").expect(200);
  expect(result.body).toMatchObject({ adjustmentEnabled: false, rows: [{ itemType: "NonInventory", status: "not_tracked", quickBooksOnHand: null, difference: null, localOnHand: 25 }] });
});
it("refuses Inventory links until reviewed On and refuses Off until those existing links are reconciled", async () => {
  await link("link", "18").expect(409);
  await save("qbo_quantities").expect(200);
  await link("link", "18").expect(200);
  const refused = await save("works_only", 1).expect(409);
  expect(refused.body.error).toContain("Reconcile existing Inventory");
  expect((await db.select().from(policies))[0]).toMatchObject({ mode: "qbo_quantities", revision: 1 });
  expect((await db.select().from(mappings))[0].quickbooksId).toBe("18");
});
it.each(["relink", "approve", "", "LINK"])("cannot bypass item validation using decision %s", async decision => {
  await save("works_only").expect(200);
  await link(decision, "18").expect(400);
  expect(await db.select().from(mappings)).toEqual([]);
});
it("retains the saved realm choice across reconnect and does not apply it to another realm", async () => {
  await save("works_only").expect(200);
  await db.delete(connections); await db.insert(connections).values(company("connection-b"));
  expect((await request(app).get("/quickbooks/quantity-policy").expect(200)).body).toMatchObject({ connectionId: "connection-b", mode: "works_only", revision: 1 });
  await db.delete(connections); await db.insert(connections).values(company("connection-c", "456"));
  expect((await request(app).get("/quickbooks/quantity-policy").expect(200)).body).toMatchObject({ realmId: "456", mode: "unreviewed", revision: 0 });
  expect(await db.select().from(policies)).toHaveLength(1);
});
it("rejects stale revisions and preserves monotonic A to B to A approvals", async () => {
  await save("works_only").expect(200);
  await save("qbo_quantities", 0).expect(409);
  await save("qbo_quantities", 1).expect(200);
  expect((await save("works_only", 2).expect(200)).body.revision).toBe(3);
});
it("rejects a mapping changed during the provider impact read before committing Off", async () => {
  await save("qbo_quantities").expect(200); await link().expect(200);
  fixture.afterCatalog = async () => { await db.update(mappings).set({ quickbooksId: "18" }).where(eq(mappings.localId, "product-a")); };
  const result = await save("works_only", 1).expect(409);
  expect(result.body.error).toContain("product links changed");
  expect((await db.select().from(policies))[0]).toMatchObject({ mode: "qbo_quantities", revision: 1 });
});
it("reserves the policy approval sidecar from user-provided queue payloads", async () => {
  await request(app).post("/quickbooks/queue").send({ entityType: "invoice", localId: "invoice-a", payload: { quickBooksQuantityPolicyApproval: { mode: "qbo_quantities" } } }).expect(400);
  expect(await db.select().from(queue)).toEqual([]);
});
it("requires the actual owner outside role preview to save a choice", async () => {
  fixture.role = "admin"; await save("works_only").expect(403);
  fixture.role = "owner"; fixture.preview = "admin"; await save("works_only").expect(403);
  expect(await db.select().from(policies)).toEqual([]);
});
