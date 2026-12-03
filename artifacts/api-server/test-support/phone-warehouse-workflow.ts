/** Authenticated HTTP against a disposable, loopback PostgreSQL database only. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { db, pool, usersTable, closeWorkspaceConnections } from "@workspace/db";
import { hashPassword } from "../src/lib/auth";
import app from "../src/app";

const database = new URL(process.env.DATABASE_URL!);
assert.equal(database.hostname, "127.0.0.1");
assert.match(database.pathname, /^\/phone_warehouse_[a-z0-9_]+$/);
const origin = process.env.APP_BASE_URL!;
const host = new URL(origin).hostname;
assert.equal(origin, process.env.PRACTICE_WORKSPACE_URL);
assert.equal(process.env.DEMO_MODE, "true");
assert.equal(process.env.BACKGROUND_WORKERS_ENABLED, "false");
assert.equal(process.env.COMMS_DELIVERY_MODE, "capture");
const originalFetch = globalThis.fetch;
let providerCalls = 0;
globalThis.fetch = (async () => { providerCalls++; throw Error("No external transport is allowed during warehouse practice verification"); }) as typeof fetch;
const password = `Fictional-only-${randomUUID()}`;
type Actor = { cookie: string; csrf: string };
const checks: string[] = [];
async function actor(role: "owner" | "operations" | "sales") {
  const id = randomUUID(), email = `${role}-${id}@phone.example.invalid`, now = new Date().toISOString();
  await db.insert(usersTable).values({ id, email, name: `Fictional phone ${role}`, role, passwordHash: await hashPassword(password), createdAt: now, updatedAt: now });
  const response = await request(app).post("/api/auth/login").set("Host", host).set("Origin", origin).send({ email, password });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return { cookie: response.headers["set-cookie"][0].split(";")[0], csrf: response.body.csrfToken };
}
async function call(actor: Actor, method: string, path: string, body?: unknown, status: number | number[] = 200) {
  const req = (request(app) as any)[method.toLowerCase()]("/api" + path)
    .set("Host", host).set("Origin", origin).set("Cookie", actor.cookie).set("x-csrf-token", actor.csrf);
  const response = await (body === undefined ? req : req.send(body));
  assert.ok((Array.isArray(status) ? status : [status]).includes(response.status), `${method} ${path}: ${response.status} ${JSON.stringify(response.body).slice(0, 500)}`);
  return response.body;
}
const tableCount = async (table: string) => Number((await pool.query(`select count(*) n from ${table}`)).rows[0].n);
try {
  assert.equal((await pool.query("select count(*)::int n from demo_baselines where id='phone-warehouse-v1'")).rows[0].n, 0, "Use a new disposable database for this test.");
  const owner = await actor("owner"), operations = await actor("operations"), sales = await actor("sales");
  const kitPath = "/inventory/phone-test-kit";
  assert.equal((await request(app).get("/api" + kitPath).set("Host", host)).status, 401);
  assert.equal((await request(app).post("/api" + kitPath).set("Host", host).set("Cookie", owner.cookie).send({})).status, 403);
  await call(sales, "GET", kitPath, undefined, 403);
  await call(operations, "POST", kitPath, {}, 403);
  await call(owner, "POST", "/auth/persona", { role: "operations" });
  await call(owner, "POST", kitPath, {}, 403);
  await call(owner, "POST", "/auth/persona", { role: null });
  assert.deepEqual((await call(owner, "GET", kitPath)).kit, null);
  for (const [name, value] of [["DEMO_MODE", "false"], ["BACKGROUND_WORKERS_ENABLED", "true"], ["COMMS_DELIVERY_MODE", "live"], ["QUICKBOOKS_CLIENT_ID", "synthetic-disabled-provider"]]) {
    const old = process.env[name]; process.env[name] = value;
    assert.equal((await call(owner, "GET", kitPath)).available, false);
    await call(owner, "POST", kitPath, {}, 403);
    if (old === undefined) delete process.env[name]; else process.env[name] = old;
  }
  checks.push("Authentication, CSRF, actual-owner creation and isolated-practice/provider gates reject unsafe access");

  const beforeWarehouses = await tableCount("warehouses"), beforeBins = await tableCount("warehouse_bins");
  await pool.query("insert into products(id,name,sku,category,unit,created_at,updated_at) values('phone-warehouse-v1-lvp','Fictional collision sentinel','COLLISION-ONLY','LVP','box',now(),now())");
  await call(owner, "POST", kitPath, {}, 409);
  assert.equal(await tableCount("warehouses"), beforeWarehouses); assert.equal(await tableCount("warehouse_bins"), beforeBins);
  assert.equal((await pool.query("select count(*)::int n from demo_baselines where id='phone-warehouse-v1'")).rows[0].n, 0);
  await pool.query("delete from products where id='phone-warehouse-v1-lvp'");
  checks.push("A late identifier collision rolls back the entire kit without partially-created warehouses or bins");
  const creations = await Promise.all([call(owner, "POST", kitPath, {}, [200, 201]), call(owner, "POST", kitPath, {}, [200, 201])]);
  assert.equal(creations.filter(result => result.created).length, 1);
  const kit = creations[0].kit;
  const [lvp, pad] = kit.products;
  const catalog = await call(operations, "GET", "/products");
  assert.equal(catalog.find((row: any) => row.id === lvp.id)?.category, "Vinyl Plank");
  assert.equal(catalog.find((row: any) => row.id === pad.id)?.unit, "each");
  assert.equal((await call(operations, "GET", "/jobs")).find((row: any) => row.id === kit.job.id)?.flooringType, "Luxury Vinyl Plank (LVP)");
  assert.equal((await call(operations, "GET", `/jobs/${kit.job.id}`)).id, kit.job.id);
  const receiving = kit.bins.find((bin: any) => bin.code.endsWith("Receiving A"));
  const staging = kit.bins.find((bin: any) => bin.code.endsWith("Staging B"));
  assert.equal((await pool.query("select count(*)::int n from audit_events where action='phone_warehouse.practice_created'")).rows[0].n, 1);
  assert.equal((await pool.query("select count(*)::int n from demo_record_origins where scenario_key='phone-warehouse-v1'")).rows[0].n, 13);
  const summary = async () => (await call(operations, "GET", "/inventory/summary")).find((row: any) => row.productId === lvp.id);
  const cost = async () => Number((await pool.query("select coalesce(sum(cost),0) cost from material_usage where job_id=$1", [kit.job.id])).rows[0].cost);
  assert.equal((await summary()).onHand, 0);
  assert.equal(await cost(), 0);
  checks.push("Concurrent preparation creates one versioned fictional kit, approved part aliases, one audit event and zero opening stock/cost; normal catalog and job APIs serialize all fixtures successfully");

  for (const code of [lvp.sku, lvp.manufacturerPartNumber, lvp.supplierSku, ` ${lvp.sku.toLowerCase()} `])
    assert.equal((await call(operations, "GET", `/inventory/resolve-code?code=${encodeURIComponent(code)}`)).productId, lvp.id);
  await call(operations, "GET", "/inventory/resolve-code?code=NOT-MAPPED", undefined, 409);
  await call(operations, "GET", "/inventory/resolve-code?code=%00bad", undefined, 400);
  await call(sales, "GET", `/inventory/resolve-code?code=${lvp.sku}`, undefined, 403);
  await pool.query("insert into supplier_product_aliases(id,product_id,supplier,supplier_key,supplier_sku,supplier_sku_key,approved_by,approved_at) values('phone-leadingzero',$1,'Fictional zero','fictional zero','001234567890','001234567890','fixture',now())", [lvp.id]);
  assert.equal((await call(operations, "GET", "/inventory/resolve-code?code=001234567890")).productId, lvp.id);
  await call(operations, "GET", "/inventory/resolve-code?code=1234567890", undefined, 409);
  await pool.query("insert into supplier_product_aliases(id,product_id,supplier,supplier_key,supplier_sku,supplier_sku_key,approved_by,approved_at) values('phone-ambiguous',$1,'Fictional ambiguous','fictional ambiguous',$2,$3,'fixture',now())", [pad.id, lvp.sku, lvp.sku.toLowerCase()]);
  await call(operations, "GET", `/inventory/resolve-code?code=${lvp.sku}`, undefined, 409);
  await pool.query("delete from supplier_product_aliases where id in ('phone-ambiguous','phone-leadingzero')");
  checks.push("Exact SKU, manufacturer and supplier matches resolve; unknown, ambiguous and control-character codes fail closed; leading zeroes remain significant");

  let order = (await call(operations, "GET", "/inventory/purchase-orders")).find((row: any) => row.id === kit.purchaseOrder.id);
  assert.equal(order.orderNumber, kit.purchaseOrder.orderNumber);
  const receiptInput = { revision: order.revision, reference: "Phone practice partial receipt", idempotencyKey: randomUUID(), lines: [{ lineId: order.lines[0].id, binId: receiving.id, quantity: 20 }] };
  const receipt = await call(operations, "POST", `/inventory/purchase-orders/${order.id}/receive`, receiptInput, 201);
  await call(operations, "POST", `/inventory/purchase-orders/${order.id}/receive`, receiptInput, 201);
  assert.equal((await summary()).onHand, 20); assert.equal(receipt.order.status, "Partially received");
  order = receipt.order;
  const completed = await call(operations, "POST", `/inventory/purchase-orders/${order.id}/receive`, { revision: order.revision, reference: "Phone practice remainder", idempotencyKey: randomUUID(), lines: [{ lineId: order.lines[0].id, binId: receiving.id, quantity: 30 }] }, 201);
  assert.equal(completed.order.status, "Received"); assert.equal((await summary()).stockValue, 2400);
  const move = { productId: lvp.id, warehouseId: kit.warehouse.id, fromBinId: receiving.id, toBinId: staging.id, quantity: 30, reason: "Phone practice move to staging", idempotencyKey: randomUUID() };
  await call(operations, "POST", "/inventory/bin-moves", move, 201);
  await call(operations, "POST", "/inventory/bin-moves", move, 201);
  assert.equal((await summary()).onHand, 50); assert.equal((await summary()).stockValue, 2400); assert.equal(await cost(), 0);
  checks.push("Partial PO receipts20+30 persist50boxes at $48=$2400; replays do not duplicate stock, bin move preserves quantity/value and creates no job cost");

  const reserveInput = { productId: lvp.id, warehouseId: kit.warehouse.id, jobId: kit.job.id, quantity: 30, idempotencyKey: randomUUID() };
  const reserved = await call(operations, "POST", "/inventory/reservations", reserveInput, 201);
  await call(operations, "POST", "/inventory/reservations", reserveInput, 201);
  assert.equal((await summary()).reserved, 30); assert.equal((await summary()).available, 20);
  await call(operations, "POST", "/inventory/reservations", { ...reserveInput, quantity: 21, idempotencyKey: randomUUID() }, 409);
  const issuePath = `/inventory/reservations/${reserved.id}`;
  const issueInput = { revision: reserved.revision, status: "Consumed", binId: staging.id, labelCode: lvp.sku };
  await call(operations, "PATCH", issuePath, { ...issueInput, labelCode: pad.sku }, 409);
  await Promise.all([call(operations, "PATCH", issuePath, issueInput), call(operations, "PATCH", issuePath, issueInput)]);
  assert.equal((await summary()).onHand, 20); assert.equal((await summary()).reserved, 0); assert.equal(await cost(), 1440);
  const issue = (await call(operations, "GET", `/inventory/movements?productId=${lvp.id}`)).find((row: any) => row.kind === "consume" && row.jobId === kit.job.id);
  const returnInput = { productId: lvp.id, warehouseId: kit.warehouse.id, binId: receiving.id, jobId: kit.job.id, kind: "return", quantity: 2, returnOfMovementId: issue.id, reason: "Phone practice unused boxes", idempotencyKey: randomUUID() };
  await Promise.all([call(operations, "POST", "/inventory/movements", returnInput, 201), call(operations, "POST", "/inventory/movements", returnInput, 201)]);
  assert.equal((await summary()).onHand, 22); assert.equal((await summary()).stockValue, 1056); assert.equal(await cost(), 1344);
  await call(operations, "POST", "/inventory/movements", { ...returnInput, quantity: 29, idempotencyKey: randomUUID() }, 409);
  checks.push("Reserve30 leaves20available; wrong-product issue/over-reservation rejected; concurrent issue and return retries post once, leaving22boxes/$1056 and $1344 net job cost");

  const subject = { productId: lvp.id, warehouseId: kit.warehouse.id, binId: receiving.id };
  const snap = await call(operations, "GET", `/inventory/stock-counts/snapshot?${new URLSearchParams(subject)}`);
  assert.equal(snap.bookedQuantity, 22);
  const countInput = { ...subject, snapshotKey: snap.snapshotKey, countedQuantity: 22, reason: "count", note: "Phone practice count matches", idempotencyKey: randomUUID() };
  const count = await call(operations, "POST", "/inventory/stock-counts", countInput, 201);
  await call(operations, "POST", "/inventory/stock-counts", countInput, 201);
  assert.equal(count.status, "Pending");
  await call(operations, "POST", `/inventory/stock-counts/${count.id}/reconcile`, {}, 403);
  assert.equal((await call(owner, "POST", `/inventory/stock-counts/${count.id}/reconcile`, {})).status, "Reconciled");
  assert.equal((await summary()).stockValue + await cost(), 2400);
  const unchanged = await call(owner, "POST", kitPath, {});
  assert.equal(unchanged.created, false); assert.equal((await summary()).onHand, 22); assert.equal(await cost(), 1344);
  checks.push("Count22 is pending until owner review; zero-variance reconciliation and repeated kit preparation preserve all saved progress and $2400 total accounting value");
  assert.equal(await tableCount("quickbooks_sync_jobs"), 0);
  assert.equal(await tableCount("demo_outbox"), 0);
  assert.equal(providerCalls, 0);
  console.log(JSON.stringify({ phoneWarehouse: "passed", checks, final: { boxes: 22, stockValue: 1056, netJobCost: 1344 }, providerCalls }));
} finally { globalThis.fetch = originalFetch; await closeWorkspaceConnections(); }
