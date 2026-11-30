/** Real authenticated HTTP + isolated PostgreSQL. No external provider calls. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { db, pool, usersTable, closeWorkspaceConnections } from "@workspace/db";
import { hashPassword } from "../src/lib/auth";
import app from "../src/app";

const database = new URL(process.env.DATABASE_URL!);
assert.equal(database.hostname, "127.0.0.1");
assert.match(database.pathname, /^\/opening_cost_[a-f0-9]{32}$/);
const originalFetch = globalThis.fetch;
let providerCalls = 0;
globalThis.fetch = (async () => { providerCalls++; throw Error("Provider transport is forbidden in opening-cost verification"); }) as typeof fetch;
const password = "Fictional-opening-cost-test-only";
type Actor = { cookie: string; csrf: string };
async function login(role: string): Promise<Actor> {
  const response = await request(app).post("/api/auth/login").set("Origin", "https://opening.example.invalid").send({ email: `${role}@opening.example.invalid`, password });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return { cookie: response.headers["set-cookie"][0].split(";")[0], csrf: response.body.csrfToken };
}
async function call(actor: Actor, method: string, path: string, body?: unknown, status = 200) {
  const req = (request(app) as any)[method.toLowerCase()]("/api" + path).set("Cookie", actor.cookie).set("Origin", "https://opening.example.invalid").set("x-csrf-token", actor.csrf);
  const response = await (body === undefined ? req : req.send(body));
  assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(response.body).slice(0, 500)}`);
  return response.body;
}
const checks: string[] = [];
try {
  const hash = await hashPassword(password);
  for (const role of ["owner", "operations", "sales"] as const) await db.insert(usersTable).values({ id: role, email: `${role}@opening.example.invalid`, name: role, role, passwordHash: hash, createdAt: "2026-11-30", updatedAt: "2026-11-30" });
  await pool.query("INSERT INTO warehouses(id,name,created_at,updated_at) VALUES('main','MAIN','2026-11-30','2026-11-30'),('truck','TRUCK','2026-11-30','2026-11-30')");
  await pool.query("INSERT INTO customers(id,name,created_at,updated_at) VALUES('customer','Fictional opening-cost customer','2026-11-30','2026-11-30')");
  await pool.query("INSERT INTO jobs(id,job_number,customer_id,customer_name,flooring_type,material_status,priority_level,risk_level,status,created_at,updated_at) VALUES('job','J-OPEN','customer','Fictional opening-cost customer','Tile','Received','Medium','Low','In Progress','2026-11-30','2026-11-30')");
  const owner = await login("owner"), operations = await login("operations"), sales = await login("sales");
  const route = "/products/catalog-import";
  const csv = "internal_sku,name,category,unit,unit_cost,sale_price,supplier,warehouse,on_hand,coverage_per_unit,source_item_id\nOPEN-48,Fictional opening tile,Tile,box,48,75,Fictional supplier,MAIN,3,20,\nOPEN-48,Fictional opening tile,Tile,box,48,75,Fictional supplier,TRUCK,2,20,";
  await call(sales, "POST", route + "/preview", { csv }, 403);
  const preview = await call(operations, "POST", route + "/preview", { csv });
  assert.equal(preview.newProducts, 1); assert.equal(preview.errors.length, 0);
  assert.deepEqual(await call(operations, "POST", route, { csv, previewKey: preview.previewKey }, 201), { created: 1 });
  const product = (await call(operations, "GET", "/products")).find((row: any) => row.sku === "OPEN-48");
  const summary = async () => (await call(operations, "GET", "/inventory/summary")).find((row: any) => row.productId === product.id);
  const openings = (await pool.query("SELECT * FROM inventory_movements WHERE product_id=$1 ORDER BY warehouse_id", [product.id])).rows;
  assert.equal(openings.length, 2);
  for (const movement of openings) {
    assert.equal(movement.acquisition_unit_cost, "48.000000");
    assert.equal(movement.cost_allocations.length, 1);
    assert.equal(movement.cost_allocations[0].source, "reviewed_opening");
    assert.equal(movement.cost_allocations[0].sourceMovementId, movement.id);
    assert.equal(movement.cost_allocations[0].unitCost, "48.000000");
    assert.equal(movement.cost_allocations[0].quantity, movement.quantity);
    assert.match(movement.reason, new RegExp(preview.previewKey));
  }
  assert.equal((await summary()).onHand, 5); assert.equal((await summary()).stockValue, 240); assert.equal((await summary()).valueEstimated, false);
  checks.push("3 MAIN + 2 TRUCK at reviewed $48 = 5 boxes and $240 fixed acquisition value with explicit source provenance");
  await call(operations, "PATCH", `/products/${product.id}`, { cost: 60, revision: product.revision });
  assert.equal((await summary()).stockValue, 240); assert.equal((await summary()).valueEstimated, false);
  assert.deepEqual((await pool.query("SELECT * FROM inventory_movements WHERE product_id=$1 ORDER BY warehouse_id", [product.id])).rows, openings);
  checks.push("catalog edit 48 to 60 leaves original opening layers and $240 stock value unchanged");
  const replay = await call(operations, "POST", route + "/preview", { csv });
  assert.equal(replay.newProducts, 0);
  assert.deepEqual(await call(operations, "POST", route, { csv, previewKey: replay.previewKey }), { created: 0 });
  const changedCsv = csv.replaceAll(",48,75,", ",99,75,");
  const changed = await call(operations, "POST", route + "/preview", { csv: changedCsv });
  assert.equal(changed.newProducts, 0);
  assert.deepEqual(await call(operations, "POST", route, { csv: changedCsv, previewKey: changed.previewKey }), { created: 0 });
  assert.equal((await summary()).stockValue, 240);
  checks.push("original and changed-cost import replay create no additional quantities or layers");
  const issueInput = { productId: product.id, warehouseId: "main", jobId: "job", kind: "consume", quantity: 2, reason: "Fictional opening cost issue", idempotencyKey: randomUUID() };
  const issue = await call(operations, "POST", "/inventory/movements", issueInput, 201);
  assert.equal(Number(issue.issueUnitCost), 48); assert.equal(issue.costAllocations[0].source, "reviewed_opening");
  assert.equal((await summary()).onHand, 3); assert.equal((await summary()).stockValue, 144);
  const cost = async () => Number((await pool.query("SELECT sum(cost) cost FROM material_usage WHERE job_id='job'")).rows[0].cost);
  assert.equal(await cost(), 96);
  await call(operations, "POST", "/inventory/movements", issueInput, 201);
  assert.equal(await cost(), 96);
  checks.push("two-box issue uses original $48 and charges $96 once despite catalog $60 and replay");
  const returnInput = { productId: product.id, warehouseId: "main", jobId: "job", kind: "return", quantity: 1, returnOfMovementId: issue.id, reason: "Fictional linked return", idempotencyKey: randomUUID() };
  const returned = await call(operations, "POST", "/inventory/movements", returnInput, 201);
  assert.equal(returned.costAllocations[0].unitCost, "48.000000");
  assert.equal((await summary()).onHand, 4); assert.equal((await summary()).stockValue, 192); assert.equal(await cost(), 48);
  await call(operations, "POST", "/inventory/movements", returnInput, 201);
  assert.equal((await summary()).stockValue + await cost(), 240); assert.equal(await cost(), 48);
  checks.push("linked return reverses $48, leaves 4 boxes/$192 and $48 net job cost; replay conserves $240");
  await assert.rejects(pool.query("UPDATE inventory_movements SET acquisition_unit_cost=60 WHERE id=$1", [openings[0].id]), /immutable/);
  await assert.rejects(pool.query("DELETE FROM inventory_movements WHERE id=$1", [openings[0].id]), /immutable/);
  checks.push("reviewed opening rows refuse direct cost rewrite and deletion");
  const unknown = await call(owner, "POST", "/products", { name: "Fictional unknown legacy cost", sku: "UNKNOWN", category: "Tile", unit: "box", cost: 12, quantityOnHand: 1 }, 201);
  const unknownSummary = (await call(owner, "GET", "/inventory/summary")).find((row: any) => row.productId === unknown.id);
  assert.equal(unknownSummary.valueEstimated, true);
  const unknownOpening = (await pool.query("SELECT acquisition_unit_cost,cost_allocations FROM inventory_movements WHERE product_id=$1", [unknown.id])).rows[0];
  assert.deepEqual(unknownOpening, { acquisition_unit_cost: null, cost_allocations: null });
  checks.push("unreviewed opening cost stays null and honestly estimated rather than silently backfilled");
  assert.equal((await pool.query("SELECT count(*)::int n FROM quickbooks_sync_jobs WHERE status NOT IN ('pending_approval','superseded')")).rows[0].n, 0);
  assert.equal(providerCalls, 0);
  console.log(JSON.stringify({ openingCost: "passed", checks, providerCalls }));
} finally { globalThis.fetch = originalFetch; await closeWorkspaceConnections(); }
