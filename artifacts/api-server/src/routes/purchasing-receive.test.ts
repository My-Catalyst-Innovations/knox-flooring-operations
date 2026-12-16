import { readdir, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  engine: undefined as { exec(statement: string): Promise<unknown>; close(): Promise<void> } | undefined,
}));
vi.mock("@workspace/db", async () => {
  const schema = await import("@workspace/db/schema");
  const require = createRequire(fileURLToPath(new URL("../../../../lib/db/package.json", import.meta.url)));
  const { PGlite } = require("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  const engine = new PGlite();
  fixture.engine = engine;
  return { ...schema, db: drizzle(engine, { schema }) };
});
vi.mock("../lib/auth", () => ({ getSession: vi.fn(), SESSION_COOKIE: "fixture-session" }));

import {
  db, inventoryMovementsTable, inventoryReservationsTable, jobsTable, materialUsageTable, purchaseReceiptsTable,
  productsTable, supplierProductAliasesTable, warehouseBinsTable, warehousesTable,
  type AppRole,
} from "@workspace/db";
import router from "./purchasing";

const purchasing = "/inventory/purchase-orders";
const app = express().use(express.json());
app.use((req, _res, next) => {
  const role = (req.get("x-test-role") ?? "owner") as AppRole;
  req.auth = { role, actualRole: role, previewRole: null, userId: "receiver", email: "owner@example.test", name: "Receiver", csrfToken: "fixture" };
  Object.assign(req, { log: { error: vi.fn() } });
  next();
});
app.use(router);
const stamp = "2026-12-16T12:00:00.000Z";
const dates = { createdAt: stamp, updatedAt: stamp };
const warehouseId = "receive-warehouse";
const binId = "receiving-bin";
const otherBinId = "other-warehouse-bin";
let sequence = 0;

beforeAll(async () => {
  const dir = new URL("../../../../lib/db/migrations/", import.meta.url);
  const names = (await readdir(dir)).filter(name => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort();
  expect(names).toContain("0032_product_barcodes.sql");
  for (const name of names) {
    for (const statement of (await readFile(new URL(name, dir), "utf8")).split("--> statement-breakpoint")) {
      if (statement.trim()) await fixture.engine!.exec(statement);
    }
  }
  await db.insert(warehousesTable).values([
    { id: warehouseId, name: "Receiving warehouse", ...dates },
    { id: "another-warehouse", name: "Another warehouse", ...dates },
  ]);
  await db.insert(warehouseBinsTable).values([
    { id: binId, warehouseId, code: "A-01", ...dates },
    { id: otherBinId, warehouseId: "another-warehouse", code: "B-01", ...dates },
  ]);
  await db.insert(jobsTable).values(["job-a", "job-b"].map(id => ({
    id, jobNumber: id, customerName: "Fictional customer", flooringType: "Tile", status: "Approved",
    materialStatus: "Pending", priorityLevel: "Normal", riskLevel: "Low", ...dates,
  })));
}, 120_000);
afterAll(async () => { await fixture.engine?.close(); });

async function product() {
  const n = ++sequence;
  const id = "product-" + n;
  const sku = "SKU-" + n;
  const barcode = "00011" + n;
  await db.insert(productsTable).values({ id, sku, barcode, name: "Tile " + n, unit: "box", category: "Tile", cost: 9, ...dates });
  return { id, sku, barcode, name: "Tile " + n };
}

async function order(productId: string, quantity: number, unitCost = "3.50") {
  const created = await request(app).post(purchasing).send({
    warehouseId, supplier: "Fictional supplier", jobId: "job-a", lines: [{ productId, quantity, unitCost }],
  }).expect(201);
  const selected = await request(app).patch(purchasing + "/" + created.body.id)
    .send({ revision: created.body.revision, status: "Ordered" }).expect(200);
  return { id: selected.body.id as string, revision: selected.body.revision as number, lineId: selected.body.lines[0].id as string };
}

type Destination = { kind: "stock" } | { kind: "reserve" | "issue"; jobId: string };
type Split = { quantity: number; binId?: string | null; destination?: Destination; labelCode?: string; unitCost?: string; damagedQuantity?: number };
function requestBody(po: Awaited<ReturnType<typeof order>>, key: string, splits: Split[]) {
  return { reference: "Fictional shipment", revision: po.revision, idempotencyKey: key, lines: splits.map(row => ({ ...row, lineId: po.lineId })) };
}
const movementsFor = (productId: string) => db.select().from(inventoryMovementsTable).where(eq(inventoryMovementsTable.productId, productId));
const receive = (po: Awaited<ReturnType<typeof order>>) => request(app).post(purchasing + "/" + po.id + "/receive");
const scan = (po: Awaited<ReturnType<typeof order>>) => request(app).post(purchasing + "/" + po.id + "/receive/scan");

describe("purchase order barcode receiving", () => {
  it("returns one authorized outstanding line without writing stock or receipt records", async () => {
    const expected = await product();
    const po = await order(expected.id, 5);
    const response = await scan(po).set("x-test-role", "operations").send({ code: " " + expected.barcode + " " }).expect(200);
    expect(response.body).toEqual({ lineId: po.lineId, productId: expected.id, productName: expected.name, sku: expected.sku, unit: "box", remainingQuantity: 5 });
    await db.insert(supplierProductAliasesTable).values({
      id: "manufacturer-" + expected.id, productId: expected.id, supplier: "Test manufacturer", supplierKey: "test manufacturer",
      supplierSku: "supplier-" + expected.id, supplierSkuKey: "supplier-" + expected.id,
      manufacturerPartNumber: "00001337", approvedBy: "receiver", approvedAt: stamp,
    });
    expect((await scan(po).send({ code: "00001337" }).expect(200)).body).toEqual(response.body);
    await scan(po).set("x-test-role", "sales").send({ code: expected.barcode }).expect(403);
    await scan(po).send({ code: "does-not-exist" }).expect(404);
    await scan(po).send({ code: expected.barcode, productId: expected.id }).expect(400);
    expect(await movementsFor(expected.id)).toEqual([]);
    expect((await request(app).get(purchasing).expect(200)).body.find((row: { id: string }) => row.id === po.id).revision).toBe(po.revision);
  });

  it("holds codes for other products, ambiguous aliases and completed lines", async () => {
    const expected = await product();
    const outside = await product();
    const po = await order(expected.id, 1);
    await scan(po).send({ code: outside.barcode }).expect(409);
    await db.insert(supplierProductAliasesTable).values({
      id: "similar-" + outside.id, productId: outside.id, supplier: "Different supplier", supplierKey: "different supplier",
      supplierSku: "external-" + outside.id, supplierSkuKey: "external-" + outside.id,
      manufacturerPartNumber: expected.barcode, approvedBy: "receiver", approvedAt: stamp,
    });
    const held = await scan(po).send({ code: expected.barcode }).expect(409);
    expect(held.body.error).toContain("more than one product");
    await receive(po).send(requestBody(po, "unscanned-" + expected.id, [{ quantity: 1, binId }])).expect(201);
    await scan(po).send({ code: expected.sku }).expect(409);
  });

  it("records mixed stock, reservation and exact receipt-cost issue once, including replay and history", async () => {
    const item = await product();
    const older = await order(item.id, 3, "1.00");
    await receive(older).send(requestBody(older, "old-receipt-" + item.id, [{ quantity: 3, binId }])).expect(201);
    const po = await order(item.id, 9);
    const splits: Split[] = [
      { quantity: 2, binId, labelCode: item.barcode },
      { quantity: 3, binId, destination: { kind: "reserve", jobId: "job-a" } },
      { quantity: 4, binId, unitCost: "4.00", destination: { kind: "issue", jobId: "job-b" } },
    ];
    const input = requestBody(po, "mixed-receipt-" + item.id, splits);
    const first = (await receive(po).send(input).expect(201)).body;
    expect(first.order.status).toBe("Received");
    expect(first.order.lines[0].receivedQuantity).toBe(9);
    expect(first.receipt.lines).toEqual(expect.arrayContaining([
      expect.objectContaining({ quantity: 2, binId }),
      expect.objectContaining({ quantity: 3, destination: { kind: "reserve", jobId: "job-a" } }),
      expect.objectContaining({ quantity: 4, destination: { kind: "issue", jobId: "job-b" } }),
    ]));
    const receiptMovement = first.receipt.lines.find((row: { destination?: Destination }) => row.destination?.kind === "issue").movementId;
    const movements = await movementsFor(item.id);
    const issue = movements.find(movement => movement.kind === "consume")!;
    expect(issue).toMatchObject({ quantity: -4, warehouseId, binId, jobId: "job-b" });
    expect(issue.costAllocations).toEqual([expect.objectContaining({ sourceMovementId: receiptMovement, source: "purchase_order", unitCost: "4.000000", quantity: 4 })]);
    expect(Number(issue.issueUnitCost)).toBe(4);
    expect((await db.select().from(materialUsageTable).where(eq(materialUsageTable.movementId, issue.id)))[0])
      .toMatchObject({ jobId: "job-b", quantity: 4, cost: 16 });
    expect(await db.select().from(inventoryReservationsTable).where(eq(inventoryReservationsTable.productId, item.id)))
      .toEqual([expect.objectContaining({ warehouseId, jobId: "job-a", quantity: 3, status: "Active" })]);
    expect((await db.select().from(productsTable).where(eq(productsTable.id, item.id)))[0].quantityOnHand).toBe(8);
    const replay = (await receive(po).send({ ...input, lines: [...input.lines].reverse() }).expect(201)).body;
    expect(replay.receipt.id).toBe(first.receipt.id);
    expect(replay.receipt.lines).toEqual(first.receipt.lines);
    expect(await movementsFor(item.id)).toEqual(movements);
    await receive(po).send(requestBody(po, input.idempotencyKey, [
      splits[0], splits[1], { ...splits[2], destination: { kind: "issue", jobId: "job-a" } },
    ])).expect(409);
    const history = (await request(app).get(purchasing + "/" + po.id + "/receipts").expect(200)).body;
    expect(history[0].lines).toEqual(first.receipt.lines);
  });

  it("rejects stale mapped codes, a foreign bin and invalid mixed assignments without partial movements", async () => {
    const item = await product();
    const po = await order(item.id, 3);
    await scan(po).send({ code: item.barcode }).expect(200);
    await db.update(productsTable).set({ barcode: null }).where(eq(productsTable.id, item.id));
    const outside = await product();
    await db.update(productsTable).set({ barcode: item.barcode }).where(eq(productsTable.id, outside.id));
    await receive(po).send(requestBody(po, "stale-label-" + item.id, [
      { quantity: 2, binId },
      { quantity: 1, binId, labelCode: item.barcode, destination: { kind: "issue", jobId: "job-a" } },
    ])).expect(409);
    await receive(po).send(requestBody(po, "foreign-bin-" + item.id, [{ quantity: 3, binId: otherBinId }])).expect(409);
    await receive(po).send(requestBody(po, "bad-job-" + item.id, [
      { quantity: 2, binId },
      { quantity: 1, binId, destination: { kind: "reserve", jobId: "missing-job" } },
    ])).expect(404);
    await receive(po).send(requestBody(po, "damage-only-" + item.id, [
      { quantity: 0, damagedQuantity: 1, binId: null, destination: { kind: "issue", jobId: "job-a" } },
    ])).expect(400);
    expect(await movementsFor(item.id)).toEqual([]);
    expect(await db.select().from(inventoryReservationsTable).where(eq(inventoryReservationsTable.productId, item.id))).toEqual([]);
    expect(await db.select().from(materialUsageTable).where(eq(materialUsageTable.productId, item.id))).toEqual([]);
  });

  it("keeps equivalent stock requests idempotent and normalizes explicit stock", async () => {
    const item = await product();
    const po = await order(item.id, 2);
    const key = "legacy-stock-" + item.id;
    const first = (await receive(po).send(requestBody(po, key, [{ quantity: 2, binId }])).expect(201)).body;
    const replay = (await receive(po).send(requestBody(po, key, [{ quantity: 2, binId, destination: { kind: "stock" } }])).expect(201)).body;
    expect(first.receipt).toEqual(replay.receipt);
    const legacyHash = createHash("sha256").update(JSON.stringify([
      "Fictional shipment", [{ lineId: po.lineId, quantity: 2, binId }],
    ])).digest("hex");
    expect((await db.select().from(purchaseReceiptsTable).where(eq(purchaseReceiptsTable.id, first.receipt.id)))[0].requestHash).toBe(legacyHash);
    expect(await db.select().from(inventoryMovementsTable).where(and(
      eq(inventoryMovementsTable.productId, item.id), eq(inventoryMovementsTable.kind, "receipt"),
    ))).toHaveLength(1);
    const unbinned = await order(item.id, 1);
    const output = await receive(unbinned).send(requestBody(unbinned, "unbinned-stock-" + item.id, [{ quantity: 1 }])).expect(201);
    expect(output.body.receipt.lines[0].binId).toBeNull();
  });

  it("rolls back even a provisional receipt and stock movement when direct issue pricing fails", async () => {
    const item = await product();
    const po = await order(item.id, 1002);
    const key = "rollback-after-receipt-" + item.id;
    const denied = await receive(po).send(requestBody(po, key, [
      { quantity: 2, binId },
      { quantity: 1000, binId, unitCost: "999999999999", destination: { kind: "issue", jobId: "job-a" } },
    ])).expect(409);
    expect(denied.body.error).toContain("exceeds the supported amount");
    expect(await movementsFor(item.id)).toEqual([]);
    expect(await db.select().from(purchaseReceiptsTable).where(eq(purchaseReceiptsTable.orderId, po.id))).toEqual([]);
    const { body } = await scan(po).send({ code: item.barcode }).expect(200);
    expect(body.remainingQuantity).toBe(1002);
    await receive(po).send(requestBody(po, key, [{ quantity: 2, binId }])).expect(201);
    expect((await scan(po).send({ code: item.barcode }).expect(200)).body.remainingQuantity).toBe(1000);
  });
});
