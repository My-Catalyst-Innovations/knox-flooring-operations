import { readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import cookieParser from "cookie-parser";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ engine: null as any, query: vi.fn(), readItem: vi.fn() }));
vi.mock("@workspace/db", async () => {
  const schema = await import("@workspace/db/schema");
  const require = createRequire(fileURLToPath(new URL("../../../../lib/db/package.json", import.meta.url)));
  const { PGlite } = require("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  fixture.engine = new PGlite();
  return { ...schema, db: drizzle(fixture.engine, { schema }), withWorkspaceConnection: async (work: () => Promise<unknown>) => work() };
});
vi.mock("@workspace/db/workspace", () => ({
  workspaceEnvironment: () => ({ DEMO_MODE: "false", QUICKBOOKS_ENVIRONMENT: "sandbox" }),
  workspaceScopeKey: () => "reconciliation-fixture",
}));
vi.mock("../lib/auth", async original => ({
  ...await original<typeof import("../lib/auth")>(),
  getSession: async (cookie: string) => cookie === "fixture" ? ({
    user: { id: "fixture-owner", email: "owner@fixture.invalid", name: "Fictional Owner", role: "owner" },
    session: { csrfToken: "fixture", previewRole: null },
  }) : null,
}));
vi.mock("../lib/quickbooks", async original => ({
  ...await original<typeof import("../lib/quickbooks")>(),
  qboQuery: fixture.query,
  qboRequest: fixture.readItem,
}));

import { db, jobsTable, productsTable, quickbooksConnectionsTable, quickbooksEntityMappingsTable, quickbooksSyncJobsTable } from "@workspace/db";
import { SESSION_COOKIE } from "../lib/auth";
import { enforceRoleAccess, requireAuth } from "../middlewares/auth";
import router from "./quickbooks";

const app = express().use(express.json(), cookieParser(), requireAuth, enforceRoleAccess, router);
const timestamp = "2026-12-17T18:00:00Z";
const customer = { Id: "25", DisplayName: "Fictional customer", Active: true };
const remoteItem = { Id: "00019", Name: "Fictional flooring", Sku: "RX-01", Active: true, Type: "Inventory", SyncToken: "1" };
const company = { id: "connection-a", realmId: "1001", environment: "sandbox" };
const entityPath = "/quickbooks/entity-mappings";
const postReview = () => request(app).post("/quickbooks/reconcile").set("Cookie", `${SESSION_COOKIE}=fixture`).set("x-csrf-token", "fixture");
const putDecision = (type: string, id: string) => request(app).put(`${entityPath}/${type}/${id}`).set("Cookie", `${SESSION_COOKIE}=fixture`).set("x-csrf-token", "fixture");

beforeAll(async () => {
  const directory = new URL("../../../../lib/db/migrations/", import.meta.url);
  const files = (await readdir(directory)).filter(name => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort();
  for (const file of files) {
    const source = await readFile(new URL(file, directory), "utf8");
    for (const statement of source.split("--> statement-breakpoint").filter(value => value.trim())) {
      await fixture.engine.exec(statement);
    }
  }
}, 120_000);

beforeEach(async () => {
  await fixture.engine.exec("TRUNCATE quickbooks_connections, quickbooks_entity_mappings, quickbooks_sync_jobs, audit_events, jobs, products CASCADE");
  fixture.query.mockReset().mockImplementation(async (statement: string) => {
    if (statement.includes("from Customer")) return { QueryResponse: { Customer: [customer] } };
    if (statement.includes("from Item")) return { QueryResponse: { Item: [remoteItem] } };
    return { QueryResponse: {} };
  });
  fixture.readItem.mockReset().mockImplementation(async (path: string, options: RequestInit) => {
    if (path !== "/item/00019" || options.method && options.method !== "GET") throw new Error("Only the fixture item can be read");
    return { Item: remoteItem };
  });
  await db.insert(quickbooksConnectionsTable).values({
    ...company, companyName: "Fictional company", status: "connected",
    encryptedAccessToken: "fixture", encryptedRefreshToken: "fixture", accessTokenExpiresAt: "2099-01-01", refreshTokenExpiresAt: "2099-01-01",
    createdAt: timestamp, updatedAt: timestamp,
  });
  await db.insert(jobsTable).values({
    id: "job-a", jobNumber: "J-QBO03", customerName: customer.DisplayName, flooringType: "LVP",
    materialStatus: "Not Ordered", priorityLevel: "Low", riskLevel: "Low", status: "New Lead",
    createdAt: timestamp, updatedAt: timestamp,
  });
  await db.insert(productsTable).values({
    id: "product-a", name: remoteItem.Name, sku: remoteItem.Sku, category: "LVP", unit: "sqft",
    inventoryType: "Inventory", quantityOnHand: 25, createdAt: timestamp, updatedAt: timestamp,
  });
});

afterAll(async () => fixture.engine?.close());

it("preserves both saved Ignore decisions on repeat imports without modifying mappings or the export queue", async () => {
  const initial = (await postReview().expect(200)).body.candidates;
  expect(initial).toEqual([
    expect.objectContaining({ localId: "job-a", ignored: false }),
    expect.objectContaining({ localId: "product-a", ignored: false }),
  ]);
  await putDecision("customer", "job-a").send({ decision: "ignore", connectionId: company.id }).expect(200);
  await putDecision("item", "product-a").send({ decision: "ignore", connectionId: company.id }).expect(200);

  const stored = await db.select().from(quickbooksEntityMappingsTable);
  const first = (await postReview().expect(200)).body.candidates;
  const second = (await postReview().expect(200)).body.candidates;
  expect(first).toEqual([
    expect.objectContaining({ localId: "job-a", ignored: true, hasExistingLink: false, matches: [expect.objectContaining({ id: "25" })] }),
    expect.objectContaining({ localId: "product-a", ignored: true, matches: [expect.objectContaining({ id: "00019" })] }),
  ]);
  expect(second).toEqual(first);
  expect(await db.select().from(quickbooksEntityMappingsTable)).toEqual(stored);
  expect(await db.select().from(quickbooksSyncJobsTable)).toEqual([]);
  expect(fixture.readItem).not.toHaveBeenCalled();

  await putDecision("item", "product-a").send({ decision: "link", quickbooksId: "00019", connectionId: company.id }).expect(200);
  expect((await postReview().expect(200)).body.candidates[1]).toMatchObject({
    ignored: false, matches: [{ id: "00019", confidence: "exact" }],
  });
});

it("limits an ignored decision to its own realm and environment", async () => {
  await db.insert(quickbooksEntityMappingsTable).values([
    { entityType: "customer", localId: "job-a", realmId: "another-realm", environment: "sandbox" },
    { entityType: "item", localId: "product-a", realmId: company.realmId, environment: "production" },
  ].map(row => ({ ...row, id: row.localId, quickbooksId: "ignored", status: "ignored", createdAt: timestamp, updatedAt: timestamp })));
  const stored = await db.select().from(quickbooksEntityMappingsTable);
  const { candidates } = (await postReview().expect(200)).body;
  expect(candidates.map((candidate: { ignored: boolean }) => candidate.ignored)).toEqual([false, false]);
  expect(await db.select().from(quickbooksEntityMappingsTable)).toEqual(stored);
  expect(fixture.readItem).not.toHaveBeenCalled();
});
