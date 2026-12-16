import express from "express";
import pino from "pino";
import request from "supertest";
import { createRequire } from "node:module";
import { readdir, readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db, supplierProductAliasesTable } from "@workspace/db";
import { productsMatchingBarcode } from "../lib/product-barcode";
import products from "./products";

const fixture = vi.hoisted(() => ({ engine: null as any }));
vi.mock("@workspace/db", async () => {
  const schema = await import("@workspace/db/schema");
  const require = createRequire(new URL("../../../../lib/db/package.json", import.meta.url));
  const { PGlite } = require("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  fixture.engine = new PGlite();
  return { ...schema, db: drizzle(fixture.engine, { schema }) };
});

const log = pino({ level: "silent" });
const app = express().use(express.json(), (req, _res, next) => {
  req.auth = { userId: "fictional-operator", role: "operations" } as typeof req.auth;
  req.log = log;
  next();
}, products);
const client = request(app);
const product = (sku: string) => ({ name: sku, sku, category: "Tile", unit: "sqft" });
const preview = (csv: string) => client.post("/products/catalog-import/preview").send({ csv }).expect(200);
const header = "internal_sku,name,category,unit,unit_cost,sale_price";
const row = (sku: string) => `${sku},Fictional tile,Tile,sqft,1.50,2.00`;

beforeAll(async () => {
  const directory = new URL("../../../../lib/db/migrations/", import.meta.url);
  const migrations = (await readdir(directory)).filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort();
  expect(migrations).toContain("0032_product_barcodes.sql");
  for (const name of migrations) {
    const sql = await readFile(new URL(name, directory), "utf8");
    await fixture.engine.exec(sql);
  }
}, 120_000);

afterAll(async () => { await fixture.engine.close(); });

describe("product barcodes", () => {
  it("stores leading zeros, refuses a case-insensitive duplicate, and clears the barcode explicitly", async () => {
    const saved = await client.post("/products").send({ ...product("SITE-SKU"), barcode: "  000AbC  " }).expect(201);
    expect(saved.body).toMatchObject({ sku: "SITE-SKU", barcode: "000AbC" });
    const list = await client.get("/products").expect(200);
    expect(list.body.find((item: { id: string }) => item.id === saved.body.id)?.barcode).toBe("000AbC");
    await client.post("/products").send({ ...product("SECOND-SKU"), barcode: "000abc" })
      .expect(409, { error: "This barcode is already assigned to another product." });
    const second = await client.post("/products").send(product("SECOND-SKU")).expect(201);
    await client.patch(`/products/${second.body.id}`).send({ barcode: "000ABC" })
      .expect(409, { error: "This barcode is already assigned to another product." });
    await client.post("/products").send({ ...product("INVALID"), barcode: "abc\n123" }).expect(400);
    const unrelated = await client.patch(`/products/${saved.body.id}`).send({ notes: "Test note" }).expect(200);
    expect(unrelated.body.barcode).toBe("000AbC");
    await client.patch(`/products/${saved.body.id}`).send({ barcode: null }).expect(200);
    expect(await productsMatchingBarcode(db, "000abc")).toEqual([]);
    await client.patch(`/products/${second.body.id}`).send({ barcode: "000abc" }).expect(200);
  });

  it("accepts the optional CSV column, rejects duplicate new barcodes, and still imports a legacy file", async () => {
    const valid = `${header},barcode\n${row("IMPORT-NEW")},000777`;
    const validPreview = await preview(valid);
    expect(validPreview.body.rows[0]).toMatchObject({ sku: "IMPORT-NEW", barcode: "000777", status: "new" });
    await client.post("/products/catalog-import").send({ csv: valid, previewKey: validPreview.body.previewKey }).expect(201, { created: 1 });
    const duplicate = `${header},barcode\n${row("IMPORT-ONE")},dup\n${row("IMPORT-TWO")},DUP`;
    const duplicatePreview = await preview(duplicate);
    expect(duplicatePreview.body.rows[1]).toMatchObject({ status: "error", message: "This barcode is already assigned to another product." });
    await client.post("/products/catalog-import").send({ csv: duplicate, previewKey: duplicatePreview.body.previewKey }).expect(400);
    expect(await productsMatchingBarcode(db, "dup")).toEqual([]);
    const savedDuplicate = await preview(`${header},barcode\n${row("IMPORT-OTHER")},000777`);
    expect(savedDuplicate.body.rows[0]).toMatchObject({ status: "error" });
    const legacy = `${header}\n${row("LEGACY-007")}`;
    const legacyPreview = await preview(legacy);
    await client.post("/products/catalog-import").send({ csv: legacy, previewKey: legacyPreview.body.previewKey }).expect(201, { created: 1 });
    expect(await productsMatchingBarcode(db, "legacy-007")).toHaveLength(1);
  });

  it("deduplicates the same item across barcode, SKU and approved aliases, and keeps different items ambiguous", async () => {
    const saved = await client.post("/products").send({ ...product("000102"), barcode: "000102" }).expect(201);
    await db.insert(supplierProductAliasesTable).values({
      id: "fictional-alias", productId: saved.body.id, supplier: "Fictional supplier", supplierKey: "fictional supplier",
      supplierSku: "000102", supplierSkuKey: "000102", manufacturerPartNumber: "Mfr-003",
      approvedBy: "fictional-operator", approvedAt: "2026-12-16",
    });
    expect(await productsMatchingBarcode(db, " 000102 ")).toEqual([saved.body.id]);
    expect(await productsMatchingBarcode(db, "mfr-003")).toEqual([saved.body.id]);
    const another = await client.post("/products").send({ ...product("RIVAL"), barcode: "MFR-003" }).expect(201);
    expect(new Set(await productsMatchingBarcode(db, "Mfr-003"))).toEqual(new Set([saved.body.id, another.body.id]));
  });
});
