import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash, createHmac } from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { request as httpRequest } from "node:http";
import pg from "pg";
import { loadMigrations, loadExpectedColumns, loadExpectedForeignKeys, runMigrations, MIGRATION_LOCK } from "./migration-runner.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const execute = promisify(execFile);
const migrations = await loadMigrations();
const migrationOptions = { migrations, expectedColumns: await loadExpectedColumns(), expectedForeignKeys: await loadExpectedForeignKeys() };
const baselineSchema = JSON.parse(await readFile(new URL("../migrations/meta/0000_snapshot.json", import.meta.url), "utf8"));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const safeEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|systemroot|windir|comspec|temp|tmp|home|userprofile|appdata|localappdata)$/i.test(key)));

async function unusedPort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
async function connect(connectionString) { const client = new pg.Client({ connectionString }); await client.connect(); return client; }
async function snapshot(client) {
  const { rows } = await client.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename");
  const data = {};
  for (const { tablename } of rows) {
    assert.match(tablename, /^[a-z_]+$/);
    data[tablename] = (await client.query(`SELECT * FROM "${tablename}" AS row ORDER BY to_jsonb(row)::text`)).rows;
  }
  return data;
}
async function legacySnapshot(client) {
  const data = {};
  for (const table of ["jobs", "invoices", "products", "proposals", "leads"]) {
    const columns = Object.keys(baselineSchema.tables[`public.${table}`].columns).map(column => `"${column}"`).join(",");
    data[table] = (await client.query(`SELECT ${columns} FROM ${table} ORDER BY id`)).rows;
  }
  return data;
}
async function stop(child) {
  if (!child || child.exitCode !== null) return;
  child.kill();
  await Promise.race([new Promise(resolve => child.once("exit", resolve)), sleep(5000)]);
}

test("real PostgreSQL migration, HTTP workflows, concurrency and backup recovery", { timeout: 180000 }, async t => {
  assert.ok(process.env.TEST_DATABASE_URL, "TEST_DATABASE_URL is required; use a disposable local PostgreSQL server.");
  assert.ok(process.env.PG_BIN, "PG_BIN is required so the backup is actually restored and verified.");
  const source = new URL(process.env.TEST_DATABASE_URL);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(source.hostname), "Release tests refuse non-loopback databases.");
  const suffix = `${Date.now()}_${randomUUID().slice(0, 8)}`;
  const names = [`catalyst_release_${suffix}`, `catalyst_restore_${suffix}`];
  const connections = names.map(name => { const url = new URL(source); url.pathname = `/${name}`; return url.toString(); });
  const admin = await connect(source.toString());
  const temporary = await mkdtemp(path.join(tmpdir(), "catalyst-release-"));
  let database, restored, server, logs = "";
  const executable = name => path.join(process.env.PG_BIN, name + (process.platform === "win32" ? ".exe" : ""));
  const pgEnvironment = databaseName => ({ ...safeEnvironment, PGHOST: source.hostname, PGPORT: source.port || "5432", PGUSER: decodeURIComponent(source.username), PGPASSWORD: decodeURIComponent(source.password), PGDATABASE: databaseName, PGSSLMODE: "disable" });
  const run = async (name, fn) => { let failure; await t.test(name, async () => { try { await fn(); } catch (error) { failure = error; throw error; } }); if (failure) throw failure; };
  try {
    for (const name of names) { assert.match(name, /^catalyst_(release|restore)_\d+_[a-f0-9]+$/); await admin.query(`CREATE DATABASE "${name}"`); }
    database = await connect(connections[0]);
    await database.query(migrations[0].sql);
    await database.query("INSERT INTO jobs (id,job_number,customer_name,address,city,flooring_type,material_status,priority_level,risk_level,status,est_start_date,share_token,est_revenue,created_at,updated_at) VALUES ('legacy-job','J-100','Same name','100 Test Way','Knoxville','Tile','Ordered','Medium','Low','Scheduled','2020-01-02','preserve-share-token',900,'2019-01-01','2020-01-01'),('other-job','J-101','Same name','200 Test Way','Knoxville','Tile','Ordered','Medium','Low','Approved',null,'preserve-other-token',200,'2019-01-01','2020-01-01')");
    await database.query("INSERT INTO invoices (id,invoice_number,job_id,customer_name,total,paid_amount,balance_amount,status,created_at,updated_at) VALUES ('legacy-invoice','I-100','legacy-job','Same name',900,300,600,'Partial','2019-01-01','2020-01-01')");
    await database.query("INSERT INTO products (id,name,category,unit,cost,price,quantity_on_hand,created_at,updated_at) VALUES ('area-product','Fixture flooring','Tile','sqft',2,4,215.25,'2019-01-01','2020-01-01'),('box-product','Fixture boxes','Tile','box',10,20,12.5,'2019-01-01','2020-01-01')");
    await database.query("INSERT INTO proposals (id,job_id,customer_name,flooring_type,status,estimated_price,share_token,created_at) VALUES ('legacy-proposal','legacy-job','Original recipient','Tile','Sent',900,'proposal-token','2019-01-01')");
    const before = await legacySnapshot(database);
    await run("pg_dump restores the baseline exactly before migration", async () => {
      const backup = path.join(temporary, "baseline.dump");
      await execute(executable("pg_dump"), ["--format=custom", "--no-owner", "--no-acl", `--file=${backup}`], { env: pgEnvironment(names[0]), windowsHide: true });
      await execute(executable("pg_restore"), ["--exit-on-error", "--no-owner", "--no-acl", `--dbname=${names[1]}`, backup], { env: pgEnvironment(names[1]), windowsHide: true });
      restored = await connect(connections[1]);
      assert.deepEqual(await snapshot(restored), await snapshot(database));
      t.diagnostic(`Baseline backup verified: SHA-256 ${createHash("sha256").update(await readFile(backup)).digest("hex")}`);
    });
    await run("both original and restored databases adopt additive migrations without data changes", async () => {
      await runMigrations(database, migrationOptions);
      await runMigrations(restored, { migrations: migrations.filter(({ id }) => id < "0020_") });
      await restored.query("INSERT INTO warehouses (id,name,created_at,updated_at) VALUES ('pre-cost-review-warehouse','Pre-migration cost review fixture','2020-01-01','2020-01-01')");
      await restored.query("INSERT INTO inventory_movements (id,product_id,warehouse_id,job_id,quantity,kind,issue_unit_cost,reason,actor_user_id,idempotency_key,created_at) VALUES ('pre-cost-review-issue','area-product','pre-cost-review-warehouse','legacy-job',-50,'consume',2,'Historical issue','historical-owner','pre-cost-review-issue','2020-01-01')");
      await restored.query("INSERT INTO physical_stock_pieces (id,product_id,label,kind,width_inches,length_inches,quantity,warehouse_id,issued_movement_id,created_at,updated_at) VALUES ('pre-cost-review-available','area-product','PRE-COST-AVAILABLE','Roll',120,120,100,'pre-cost-review-warehouse',NULL,'2020-01-01','2020-01-01'),('pre-cost-review-issued','area-product','PRE-COST-ISSUED','Roll',120,60,50,'pre-cost-review-warehouse','pre-cost-review-issue','2020-01-01','2020-01-01')");
      const oldPieces = (await restored.query("SELECT to_jsonb(p) AS piece FROM physical_stock_pieces p ORDER BY id")).rows;
      await runMigrations(restored, migrationOptions);
      const preserved = (await restored.query("SELECT to_jsonb(p)-'cost_allocations'-'cost_reviewed_by'-'cost_reviewed_at' AS piece FROM physical_stock_pieces p ORDER BY id")).rows;
      assert.deepEqual(preserved, oldPieces);
      assert.equal((await restored.query("SELECT count(*)::int AS n FROM physical_stock_pieces WHERE cost_allocations IS NULL AND cost_reviewed_by IS NULL AND cost_reviewed_at IS NULL")).rows[0].n, 2);
      await restored.query("DELETE FROM physical_stock_pieces WHERE warehouse_id='pre-cost-review-warehouse'");
      await restored.query("DELETE FROM inventory_movements WHERE id='pre-cost-review-issue'");
      await restored.query("DELETE FROM warehouses WHERE id='pre-cost-review-warehouse'");
      assert.deepEqual(await legacySnapshot(database), before); assert.deepEqual(await legacySnapshot(restored), before);
      assert.equal((await database.query("SELECT count(*)::int AS n FROM customers")).rows[0].n, 2);
      assert.equal((await database.query("SELECT customer_id FROM proposals WHERE id='legacy-proposal'")).rows[0].customer_id, "legacy:job:legacy-job");
      assert.equal((await database.query("SELECT sold_at FROM jobs WHERE id='legacy-job'")).rows[0].sold_at, null);
      assert.deepEqual((await runMigrations(database, migrationOptions)).applied, []);
    });
    await run("two PostgreSQL sessions cannot migrate concurrently", async () => {
      const competitor = await connect(connections[0]);
      try { await database.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK]); await assert.rejects(runMigrations(competitor, migrationOptions), /Another release/); }
      finally { await database.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK]); await competitor.end(); }
    });
    const port = await unusedPort(); const base = `http://127.0.0.1:${port}/api`; const password = `Release-${randomUUID()}`;
    const testAdapter = process.env.CATALYST_ISOLATED_TEST === "true";
    const apiEnvironment = { ...safeEnvironment, ...(testAdapter ? { CATALYST_ISOLATED_TEST: "true" } : {}), DATABASE_URL: connections[0], HOST: "127.0.0.1", PORT: String(port), NODE_ENV: "test", APP_BASE_URL: `http://127.0.0.1:${port}`, BACKGROUND_WORKERS_ENABLED: "false", DEMO_MODE: "true", DEMO_ACCESS_ENABLED: "false", OWNER_EMAIL: "owner@release.test", OWNER_NAME: "Release test owner", OWNER_INITIAL_PASSWORD: password, LOG_LEVEL: "silent" };
    const emailSigningKey = Buffer.from("synthetic-release-signing-key-for-email");
    apiEnvironment.RESEND_WEBHOOK_SECRET = `whsec_${emailSigningKey.toString("base64")}`;
    server = spawn(process.execPath, [path.join(root, `artifacts/api-server/${testAdapter ? "dist-test" : "dist"}/index.mjs`)], { cwd: root, windowsHide: true, env: apiEnvironment, stdio: ["ignore", "pipe", "pipe"] });
    server.stdout.on("data", data => { logs = (logs + data).slice(-16000); }); server.stderr.on("data", data => { logs = (logs + data).slice(-16000); });
    await run("API startup is ready without seeding or rewriting historical schedules", async () => {
      let ready = false;
      for (let attempt = 0; attempt < 100; attempt++) { try { ready = (await fetch(`${base}/healthz`)).ok; } catch {} if (ready) break; if (server.exitCode !== null) break; await sleep(100); }
      assert.ok(ready, `API did not become ready: ${logs}`); assert.deepEqual(await legacySnapshot(database), before);
      assert.equal((await database.query("SELECT count(*)::int AS n FROM settings")).rows[0].n, 0);
    });
    async function request(session, route, method = "GET", data, expected = 200, instance = base) {
      // Ordinary fixture edits use the version they just read. Tests that pass
      // an explicit version (including undefined to test absence) are untouched.
      if (method === "PATCH" && [200, 400, 409].includes(expected) && data && /^\/(jobs|leads)\/[^/]+$/.test(route) && !Object.hasOwn(data, "revision")) {
        const current = await request(session, route, "GET", undefined, 200, instance);
        data = { ...data, revision: current.revision };
      }
      if (method === "PATCH" && [200, 400, 409].includes(expected) && data && /^\/invoices\/[^/]+$/.test(route) && !Object.hasOwn(data, "expectedUpdatedAt")) {
        const current = (await request(session, "/invoices", "GET", undefined, 200, instance)).find(row => row.id === route.split("/")[2]);
        data = { ...data, expectedUpdatedAt: current?.updatedAt };
      }
      if (method === "PATCH" && [200, 400, 409].includes(expected) && data && /^\/proposals\/[^/]+$/.test(route) && !Object.hasOwn(data, "revision")) {
        const current = (await request(session, "/proposals", "GET", undefined, 200, instance)).find(row => row.id === route.split("/")[2]);
        data = { ...data, revision: current?.revision };
      }
      const response = await fetch(instance + route, { method, headers: { "Content-Type": "application/json", ...(session ? { Cookie: session.cookie, "x-csrf-token": session.csrf } : {}) }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
      const body = response.status === 204 ? null : await response.json();
      assert.equal(response.status, expected, `${method} ${route}: ${JSON.stringify(body)}`); return body;
    }
    async function login(email, accountPassword = password) {
      const response = await fetch(`${base}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password: accountPassword }) });
      const body = await response.json(); assert.equal(response.status, 200, JSON.stringify(body));
      return { cookie: response.headers.get("set-cookie").split(";")[0], csrf: body.csrfToken };
    }
    const owner = await login("owner@release.test");
    for (const role of ["sales", "operations", "installer"]) await database.query("INSERT INTO users (id,email,password_hash,name,role,created_at,updated_at) SELECT $1,$2,password_hash,$1,$1,created_at,updated_at FROM users WHERE email='owner@release.test'", [role, `${role}@release.test`]);
    const sales = await login("sales@release.test"), operations = await login("operations@release.test"), installer = await login("installer@release.test");
    await run("lead and task creation retries are atomic, actor scoped and safe after a discarded 201", async () => {
      const lead = { customerName: "Fictional keyed creation", email: "creation@example.invalid", flooringInterest: "Tile", estimatedValue: 100, source: "Referral", stage: "New", requestKey: randomUUID() };
      const race = await Promise.all(Array.from({ length: 6 }, () => request(owner, "/leads", "POST", lead, 201)));
      assert.equal(new Set(race.map(row => row.id)).size, 1);
      assert.equal((await database.query("SELECT count(*)::int AS n FROM creation_requests WHERE request_key=$1", [lead.requestKey])).rows[0].n, 1);
      await request(owner, "/leads", "POST", { ...lead, estimatedValue: 101 }, 409);
      const distinct = await request(owner, "/leads", "POST", { ...lead, requestKey: randomUUID() }, 201);
      assert.notEqual(distinct.id, race[0].id, "Identical legitimate entries with new keys remain possible");
      const otherActor = await request(sales, "/leads", "POST", lead, 201);
      assert.notEqual(otherActor.id, race[0].id, "Keys never replay another user's create response");
      await request(owner, "/leads", "POST", { ...lead, requestKey: "short" }, 400);

      const task = { title: "Fictional lost-response task", startAt: "2026-12-07T15:00:00.000Z", endAt: "2026-12-07T16:00:00.000Z", relatedLeadId: race[0].id, requestKey: randomUUID() };
      // Discard the successful response without reading its document, as happens
      // when a device loses the connection after the server commits.
      await new Promise((resolve, reject) => {
        const outbound = httpRequest(base + "/tasks", { method: "POST", headers: { "Content-Type": "application/json", Cookie: owner.cookie, "x-csrf-token": owner.csrf } }, response => {
          try { assert.equal(response.statusCode, 201); response.destroy(); resolve(); } catch (error) { reject(error); }
        });
        outbound.on("error", reject); outbound.end(JSON.stringify(task));
      });
      const retries = await Promise.all(Array.from({ length: 6 }, () => request(owner, "/tasks", "POST", task, 201)));
      assert.equal(new Set(retries.map(row => row.id)).size, 1);
      assert.equal((await database.query("SELECT count(*)::int AS n FROM tasks WHERE title=$1", [task.title])).rows[0].n, 1);
      await request(owner, "/tasks", "POST", { ...task, title: "Different details" }, 409);
      const differentOperation = await request(owner, "/tasks", "POST", { ...task, requestKey: lead.requestKey }, 201);
      assert.notEqual(differentOperation.id, retries[0].id);

      const scopedKey = randomUUID();
      await database.query("INSERT INTO creation_requests(id,workspace_key,actor_user_id,operation,request_key,payload_hash,resource_id,created_at) SELECT $1,'other-isolated-company',id,'lead.create',$2,$3,'not-in-this-company',$4 FROM users WHERE email='owner@release.test'", [randomUUID(), scopedKey, "a".repeat(64), new Date().toISOString()]);
      const scoped = await request(owner, "/leads", "POST", { ...lead, requestKey: scopedKey }, 201);
      assert.notEqual(scoped.id, "not-in-this-company");
      await request(owner, `/leads/${scoped.id}`, "DELETE", undefined, 204);
      await request(owner, "/leads", "POST", { ...lead, requestKey: scopedKey }, 410);

      const counts = async () => (await database.query("SELECT (SELECT count(*)::int FROM leads) AS leads,(SELECT count(*)::int FROM customers) AS customers,(SELECT count(*)::int FROM tasks) AS tasks,(SELECT count(*)::int FROM creation_requests) AS receipts")).rows[0];
      const before = await counts();
      await database.query("CREATE FUNCTION reject_creation_fixture() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Synthetic receipt failure'; END $$; CREATE TRIGGER reject_creation_fixture BEFORE INSERT ON creation_requests FOR EACH ROW EXECUTE FUNCTION reject_creation_fixture()");
      try {
        await request(owner, "/leads", "POST", { ...lead, customerName: "Fictional rolled-back creation", email: "rollback-creation@example.invalid", requestKey: randomUUID() }, 500);
        await request(owner, "/tasks", "POST", { ...task, requestKey: randomUUID() }, 500);
        assert.deepEqual(await counts(), before, "The business row, linked customer and receipt roll back together");
      } finally { await database.query("DROP TRIGGER reject_creation_fixture ON creation_requests; DROP FUNCTION reject_creation_fixture()"); }
      for (const id of [retries[0].id, differentOperation.id]) await request(owner, `/tasks/${id}`, "DELETE", undefined, 204);
      for (const id of [race[0].id, distinct.id, otherActor.id]) await request(owner, `/leads/${id}`, "DELETE", undefined, 204);
      await database.query("DELETE FROM creation_requests");
      await database.query("DELETE FROM customers WHERE email='creation@example.invalid'");
    });
    await run("lead job and invoice edits require their opened version and reject lost-update races", async () => {
      const job = await request(owner, "/jobs", "POST", {
        customerName: "Fictional concurrency fixture", phone: "", email: "fixture@example.invalid", address: "", city: "Knoxville",
        flooringType: "Carpet", rooms: [], squareFootage: 100, crewAssigned: "", materialStatus: "Not Ordered",
        laborEstimate: 0, materialEstimate: 0, estRevenue: 100, estGrossProfit: 100, grossMarginPct: 100,
        notes: "Original", priorityLevel: "Low", riskLevel: "Low", status: "New Lead",
      }, 201);
      const lead = await request(owner, "/leads", "POST", { customerName: "Fictional concurrency lead", flooringInterest: "Tile", estimatedValue: 100, source: "Referral", stage: "New", notes: "Original" }, 201);
      for (const [kind, record] of [["jobs", job], ["leads", lead]]) {
        const route = `/${kind}/${record.id}`;
        await request(owner, route, "PATCH", { revision: undefined, notes: "Missing version" }, 428);
        const winner = await request(owner, route, "PATCH", { revision: record.revision, notes: "Newer note" });
        await request(owner, route, "PATCH", { revision: record.revision, notes: "Old overwritten note", phone: "8655550100" }, 409);
        const after = await request(owner, route);
        assert.equal(after.notes, "Newer note"); assert.equal(after.revision, winner.revision);
        const race = await Promise.all(["First contender", "Second contender"].map(async notes => {
          const response = await fetch(base + route, { method: "PATCH", headers: { "Content-Type": "application/json", Cookie: owner.cookie, "x-csrf-token": owner.csrf }, body: JSON.stringify({ revision: winner.revision, notes }) });
          return { status: response.status, body: await response.json() };
        }));
        assert.deepEqual(race.map(row => row.status).sort(), [200, 409]);
        assert.equal((await request(owner, route)).notes, race.find(row => row.status === 200).body.notes);
      }
      for (const invalid of [{ squareFootage: -1 }, { estRevenue: -1 }, { email: "not-an-email" }, { customerName: " " }]) {
        await request(owner, `/jobs/${job.id}`, "PATCH", invalid, 400);
      }
      const unchanged = await request(owner, `/jobs/${job.id}`);
      assert.equal(unchanged.squareFootage, 100); assert.equal(unchanged.estRevenue, 100); assert.equal(unchanged.email, "fixture@example.invalid");
      const invoice = await request(owner, "/invoices", "POST", { jobId: job.id, jobNumber: job.jobNumber, customerName: job.customerName, status: "Draft", issueDate: "2026-11-30", dueDate: "2026-12-30", depositAmount: 0, notes: "Original invoice note", lineItems: [{ id: randomUUID(), description: "Fictional installation", category: "Labor", quantity: 1, unitPrice: 80 }] }, 201);
      const invoiceRoute = `/invoices/${invoice.id}`;
      await request(owner, invoiceRoute, "PATCH", { expectedUpdatedAt: undefined, notes: "Missing version" }, 428);
      const winningInvoice = await request(owner, invoiceRoute, "PATCH", { expectedUpdatedAt: invoice.updatedAt, notes: "New invoice note" });
      await request(owner, invoiceRoute, "PATCH", { expectedUpdatedAt: invoice.updatedAt, notes: "Original invoice note", lineItems: invoice.lineItems.map(line => ({ ...line, unitPrice: 81 })) }, 409);
      const currentInvoice = (await request(owner, "/invoices")).find(row => row.id === invoice.id);
      assert.equal(currentInvoice.notes, "New invoice note"); assert.equal(currentInvoice.total, 80);
      assert.notEqual(winningInvoice.updatedAt, invoice.updatedAt);
      const race = await Promise.all(["First invoice contender", "Second invoice contender"].map(async notes => {
        const response = await fetch(base + invoiceRoute, { method: "PATCH", headers: { "Content-Type": "application/json", Cookie: owner.cookie, "x-csrf-token": owner.csrf }, body: JSON.stringify({ expectedUpdatedAt: winningInvoice.updatedAt, notes }) });
        return { status: response.status, body: await response.json() };
      }));
      assert.deepEqual(race.map(row => row.status).sort(), [200, 409]);
      assert.equal((await request(owner, "/invoices")).find(row => row.id === invoice.id).notes, race.find(row => row.status === 200).body.notes);
      const ownerId=(await database.query("SELECT id FROM users WHERE email='owner@release.test'")).rows[0].id;
      const jobHistory=(await database.query("SELECT actor_user_id,details FROM audit_events WHERE action='job.updated' AND entity_id=$1 ORDER BY created_at,id", [job.id])).rows;
      assert.equal(jobHistory.length, 2, "Only successful job edits create actor history");
      assert.ok(jobHistory.every(row => row.actor_user_id === ownerId && row.details.afterRevision === row.details.beforeRevision + 1));
      assert.equal(jobHistory[0].details.changes.notes.before, "Original");
      assert.equal(jobHistory[0].details.changes.notes.after, "Newer note");
      const invoiceHistory=(await database.query("SELECT actor_user_id,details FROM audit_events WHERE action='invoice.updated' AND entity_id=$1 ORDER BY created_at,id", [invoice.id])).rows;
      assert.equal(invoiceHistory.length, 2, "Stale or missing versions do not create invoice history");
      assert.ok(invoiceHistory.every(row => row.actor_user_id === ownerId && row.details.beforeUpdatedAt !== row.details.afterUpdatedAt));
      assert.equal(invoiceHistory[0].details.changes.notes.before, "Original invoice note");
      assert.equal(invoiceHistory[0].details.changes.notes.after, "New invoice note");
      const visibleHistory=await request(owner, `/record-history?entityType=invoice&entityId=${invoice.id}`);
      assert.equal(visibleHistory.events.length, 2);
      assert.ok(visibleHistory.events.every(row => row.actor === "Release test owner" && row.entityId === invoice.id));
      await request(null, "/record-history", "GET", undefined, 401);
      for(const staff of [sales, operations, installer]) await request(staff, "/record-history", "GET", undefined, 403);
      assert.deepEqual((await request(owner, "/record-history?entityId=unknown-record")).events, []);
      const beforeAuditFailure = {
        job: (await database.query("SELECT * FROM jobs WHERE id=$1", [job.id])).rows[0],
        invoice: (await database.query("SELECT * FROM invoices WHERE id=$1", [invoice.id])).rows[0],
        jobs: (await database.query("SELECT count(*)::int n FROM audit_events WHERE action='job.updated' AND entity_id=$1", [job.id])).rows[0].n,
        invoices: (await database.query("SELECT count(*)::int n FROM audit_events WHERE action='invoice.updated' AND entity_id=$1", [invoice.id])).rows[0].n,
        queue: (await database.query("SELECT count(*)::int n FROM quickbooks_sync_jobs")).rows[0].n,
      };
      await database.query("CREATE FUNCTION reject_record_edit_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action IN ('job.updated','invoice.updated') THEN RAISE EXCEPTION 'Synthetic audit write failure'; END IF; RETURN NEW; END $$");
      await database.query("CREATE TRIGGER reject_record_edit_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION reject_record_edit_audit()");
      try {
        await request(owner, `/jobs/${job.id}`, "PATCH", { revision: beforeAuditFailure.job.revision, notes: "Must roll back without audit" }, 500);
        await request(owner, invoiceRoute, "PATCH", { expectedUpdatedAt: beforeAuditFailure.invoice.updated_at, notes: "Must roll back invoice without audit" }, 500);
        assert.deepEqual((await database.query("SELECT * FROM jobs WHERE id=$1", [job.id])).rows[0], beforeAuditFailure.job);
        assert.deepEqual((await database.query("SELECT * FROM invoices WHERE id=$1", [invoice.id])).rows[0], beforeAuditFailure.invoice);
        assert.equal((await database.query("SELECT count(*)::int n FROM audit_events WHERE action='job.updated' AND entity_id=$1", [job.id])).rows[0].n, beforeAuditFailure.jobs);
        assert.equal((await database.query("SELECT count(*)::int n FROM audit_events WHERE action='invoice.updated' AND entity_id=$1", [invoice.id])).rows[0].n, beforeAuditFailure.invoices);
        assert.equal((await database.query("SELECT count(*)::int n FROM quickbooks_sync_jobs")).rows[0].n, beforeAuditFailure.queue);
      } finally {
        await database.query("DROP TRIGGER reject_record_edit_audit ON audit_events");
        await database.query("DROP FUNCTION reject_record_edit_audit()");
      }
    });
    await run("live work guides enforce persisted user assignments, read without seeding, and save only explicit authorized updates", async () => {
      const path = "/work-guides/jobs/legacy-job";
      await request(null, "/work-guides/jobs", "GET", undefined, 401);
      await request(sales, "/work-guides/jobs", "GET", undefined, 403);
      assert.deepEqual((await request(installer, "/work-guides/jobs")).jobs, []);
      await request(installer, path, "GET", undefined, 404);
      await database.query("INSERT INTO tasks(id,title,assignee_id,related_job_id,start_at,end_at,status,created_at,updated_at) VALUES('guide-assignment','Real fixture installation','installer','legacy-job','2026-11-23T14:00:00Z','2026-11-23T16:00:00Z','Open','2026-11-23T12:00:00Z','2026-11-23T12:00:00Z')");
      await database.query("INSERT INTO job_photos(id,job_id,stage,object_path,created_at) VALUES('guide-other-photo','other-job','Completed','/objects/uploads/guide-photo-fixture','2026-11-23T16:00:00Z')");
      const originalGuideJob = (await database.query("SELECT scope_of_work,rooms FROM jobs WHERE id='legacy-job'")).rows[0];
      try {
        // Real jsonb can contain legacy keys outside the TypeScript Room shape.
        await database.query("UPDATE jobs SET scope_of_work=$1,rooms=$2::jsonb WHERE id='legacy-job'", ["Tile installation\nEstimated price: $4.46", JSON.stringify([
          { id: "guide-safe-room", name: "Assigned room", length: 10, width: 12, scope: "Estimated price: $8.88", unitCost: 999, providerId: "private-provider-sentinel", nested: { accessToken: "private-token-sentinel", margin: 40 } },
        ])]);
        const beforeRead = await snapshot(database);
        assert.deepEqual((await request(installer, "/work-guides/jobs")).jobs.map(job => job.id), ["legacy-job"]);
        const guide = await request(installer, path);
        assert.equal(guide.job.id, "legacy-job"); assert.equal(guide.warehouse, null); assert.deepEqual(guide.orders, []);
        assert.equal(guide.installation[0].verified, true); assert.equal(guide.installation[1].verified, false);
        assert.equal(guide.installation.find(step => step.key === "photos").verified, false);
        assert.equal(guide.installation.at(-1).verified, false);
        const workOrder = await request(installer, `${path}/work-order`);
        assert.equal(workOrder.job.id, "legacy-job"); assert.equal(workOrder.tasks[0].id, "guide-assignment");
        assert.deepEqual(guide.job.rooms, [{ id: "guide-safe-room", name: "Assigned room", length: 10, width: 12 }]);
        assert.deepEqual(workOrder.job.rooms, guide.job.rooms);
        assert.equal(guide.job.scopeOfWork, "Flooring: Tile. 1 recorded room(s). Confirm installation instructions with the office.");
        assert.equal(workOrder.job.scopeOfWork, guide.job.scopeOfWork);
        assert.doesNotMatch(JSON.stringify([guide, workOrder]), /actualRevenue|estRevenue|hourlyCost|estimateSnapshot|shareToken|preserve-share-token|unitCost|workerExternalId|quickbooks|encrypted/i);
        assert.doesNotMatch(JSON.stringify([guide, workOrder]), /Estimated price|4\.46|8\.88|private-provider-sentinel|private-token-sentinel|"nested"|"margin"/i);
        const officeWorkOrder = await request(operations, `${path}/work-order`);
        assert.equal(officeWorkOrder.job.scopeOfWork, guide.job.scopeOfWork);
        assert.deepEqual(officeWorkOrder.job.rooms, guide.job.rooms);
        assert.equal((await request(owner, "/jobs/legacy-job")).scopeOfWork, "Tile installation\nEstimated price: $4.46", "Office job scope remains intact");
        await request(installer, "/work-guides/jobs/other-job", "GET", undefined, 404);
        await request(installer, `${path}?order=other-order`, "GET", undefined, 403);
        await request(installer, "/work-guides/jobs?companyId=other", "GET", undefined, 400);
        assert.equal((await fetch(base + `${path}/complete`, { method: "POST", headers: { Cookie: installer.cookie, "x-csrf-token": installer.csrf } })).status, 404);
        assert.deepEqual(await snapshot(database), beforeRead, "opening/refreshing work guides must not seed or mutate any table");
        const update = { id: randomUUID(), message: "Actual fixture installation handoff" };
        await request({ ...installer, csrf: "wrong" }, `${path}/updates`, "POST", update, 403);
        const saved = await request(installer, `${path}/updates`, "POST", update, 201);
        assert.deepEqual(await request(installer, `${path}/updates`, "POST", update), saved);
        await request(installer, `${path}/updates`, "POST", { ...update, message: "Different payload" }, 409);
        await request(installer, "/work-guides/jobs/other-job/updates", "POST", { id: randomUUID(), message: "Wrong job" }, 404);
        assert.equal((await request(installer, path)).installation[1].verified, true);
        const closeoutJob = (await database.query("SELECT status,completed_at,completion_checklist FROM jobs WHERE id='legacy-job'")).rows[0];
        const closeoutSettings = (await database.query("SELECT transition_policy FROM settings WHERE id=1")).rows[0];
        try {
          await database.query("UPDATE job_photos SET job_id='legacy-job' WHERE id='guide-other-photo'");
          assert.equal((await request(installer, path)).installation.find(step => step.key === "photos").verified, true);
          await database.query("INSERT INTO settings(id,transition_policy) VALUES(1,$1::jsonb) ON CONFLICT(id) DO UPDATE SET transition_policy=EXCLUDED.transition_policy", [JSON.stringify({ requiredCompletionChecks: ["walkthrough"] })]);
          await database.query("UPDATE jobs SET status='Completed',completed_at='2026-11-23T17:00:00Z',completion_checklist='{}'::jsonb WHERE id='legacy-job'");
          assert.equal((await request(installer, path)).installation.find(step => step.key === "closeout").verified, false);
          await database.query("UPDATE jobs SET completion_checklist=$1::jsonb WHERE id='legacy-job'", [JSON.stringify({ walkthrough: true })]);
          assert.equal((await request(installer, path)).installation.find(step => step.key === "closeout").verified, true);
          await database.query("UPDATE jobs SET status='In Progress' WHERE id='legacy-job'");
          assert.equal((await request(installer, path)).installation.find(step => step.key === "closeout").verified, false);
        } finally {
          await database.query("UPDATE jobs SET status=$1,completed_at=$2,completion_checklist=$3::jsonb WHERE id='legacy-job'", [closeoutJob.status, closeoutJob.completed_at, JSON.stringify(closeoutJob.completion_checklist)]);
          if (closeoutSettings) await database.query("UPDATE settings SET transition_policy=$1::jsonb WHERE id=1", [closeoutSettings.transition_policy === null ? null : JSON.stringify(closeoutSettings.transition_policy)]);
          else await database.query("DELETE FROM settings WHERE id=1");
        }
        await database.query("UPDATE tasks SET booking_id='wrong-booking' WHERE id='guide-assignment'");
        await request(installer, path, "GET", undefined, 404);
        await database.query("UPDATE tasks SET booking_id=NULL,status='Cancelled' WHERE id='guide-assignment'");
        await request(installer, path, "GET", undefined, 404);
        await database.query("UPDATE tasks SET status='Unexpected legacy status' WHERE id='guide-assignment'");
        await request(installer, path, "GET", undefined, 404);
        await database.query("UPDATE tasks SET status='Open' WHERE id='guide-assignment'");
        await request(owner, "/auth/persona", "POST", { role: "installer" });
        try { await request(owner, path, "GET", undefined, 404); }
        finally { await request(owner, "/auth/persona", "POST", { role: null }); }
        const competitor = await connect(connections[0]);
        const racedId = randomUUID();
        try {
          await competitor.query("BEGIN");
          await competitor.query("UPDATE tasks SET assignee_id='operations' WHERE id='guide-assignment'");
          const pending = request(installer, `${path}/updates`, "POST", { id: racedId, message: "Must not survive revoked assignment" }, 404);
          await sleep(30);
          await competitor.query("COMMIT");
          await pending;
          assert.equal((await database.query("SELECT count(*)::int AS n FROM job_updates WHERE id=$1", [racedId])).rows[0].n, 0);
        } finally { await competitor.query("ROLLBACK"); await competitor.end(); }
        assert.deepEqual((await request(installer, "/work-guides/jobs")).jobs, []);
      } finally {
        await database.query("DELETE FROM job_updates WHERE job_id='legacy-job' AND message='Actual fixture installation handoff'");
        await database.query("DELETE FROM tasks WHERE id='guide-assignment'");
        await database.query("DELETE FROM job_photos WHERE id='guide-other-photo'");
        await database.query("UPDATE jobs SET scope_of_work=$1,rooms=$2::jsonb WHERE id='legacy-job'", [originalGuideJob.scope_of_work, JSON.stringify(originalGuideJob.rooms)]);
      }
    });
    await run("personal profiles preserve account permissions and edit only the signed-in user", async () => {
      await request(null, "/auth/profile", "GET", undefined, 401);
      const original = await request(installer, "/auth/profile");
      assert.equal(original.id, "installer");
      assert.equal(original.email, "installer@release.test");
      assert.equal(original.phone, ""); assert.equal(original.jobTitle, "");
      assert.deepEqual(Object.keys(original).sort(), ["email", "id", "jobTitle", "name", "phone", "role"]);
      const data = { name: "Profile-only Installer", phone: "+1 (865) 555-0100", jobTitle: "Floor installer" };
      await request({ ...installer, csrf: "invalid" }, "/auth/profile", "PATCH", data, 403);
      for (const forbidden of [{ role: "owner" }, { email: "owner@release.test" }, { userId: "sales" }, { passwordHash: "overwrite" }])
        await request(installer, "/auth/profile", "PATCH", { ...data, ...forbidden }, 400);
      await request(installer, "/auth/profile", "PATCH", { ...data, jobTitle: "Invalid\nrole" }, 400);
      const changed = await request(installer, "/auth/profile", "PATCH", data);
      assert.equal(changed.id, "installer"); assert.equal(changed.role, "installer");
      assert.equal(changed.email, original.email); assert.equal(changed.phone, data.phone);
      const session = await request(installer, "/auth/session");
      assert.equal(session.user.id, "installer"); assert.equal(session.user.name, data.name);
      assert.equal((await request(sales, "/auth/profile")).name, "sales");
      await request(owner, "/auth/persona", "POST", { role: "installer" });
      try { await request(owner, "/auth/profile", "PATCH", data, 403); }
      finally { await request(owner, "/auth/persona", "POST", { role: null }); }
      await request(installer, "/auth/profile", "PATCH", { name: original.name, phone: original.phone, jobTitle: original.jobTitle });
      assert.equal((await database.query("SELECT count(*)::int AS n FROM audit_events WHERE action='auth.profile_updated' AND actor_user_id='installer'")).rows[0].n, 2);
    });
    await run("owner setup reads and configuration exports exclude records and credentials without mutating PostgreSQL", async () => {
      for (const path of ["/company-setup/readiness", "/company-setup/configuration-export"]) {
        await request(null, path, "GET", undefined, 401);
        for (const session of [sales, operations, installer]) await request(session, path, "GET", undefined, 403);
      }
      assert.equal((await database.query("SELECT count(*)::int AS n FROM settings")).rows[0].n, 0);
      const empty = await request(owner, "/company-setup/readiness");
      assert.equal(empty.configurationExportAvailable, false);
      await request(owner, "/company-setup/configuration-export", "GET", undefined, 404);
      assert.equal((await database.query("SELECT count(*)::int AS n FROM settings")).rows[0].n, 0);
      await database.query("INSERT INTO settings (id,company_name,email,owner_name,company_logo_url,google_calendar_sync_token,estimate_policy,transition_policy) VALUES (1,$1,$2,$3,$4,$5,$6,$7)",
        ["Configuration fixture", "office@company.example", "OWNER_SECRET_MARKER", "https://blob.example/private?sig=SAS_SECRET_MARKER", "GOOGLE_SECRET_MARKER",
          JSON.stringify({version:1,reviewed:true,targetMarginPercent:35,laborRates:{Carpet:1.5},accessToken:"NESTED_TOKEN_MARKER",customer:{name:"CUSTOMER_SECRET_MARKER"}}),
          JSON.stringify({requireReceivedMaterials:true,requiredCompletionChecks:["cleanup"],providerId:"PROVIDER_ID_MARKER"})]);
      try {
        await request(owner, "/auth/persona", "POST", {role:"sales"});
        await request(owner, "/company-setup/configuration-export", "GET", undefined, 403);
        await request(owner, "/auth/persona", "POST", {role:null});
        const beforeRead = await snapshot(database);
        const readiness = await request(owner, "/company-setup/readiness");
        assert.equal(readiness.clientProductionAcceptanceComplete, false);
        assert.equal(readiness.steps.find(step => step.key === "pricing_policy").state, "complete");
        assert.equal(readiness.steps.find(step => step.key === "provider_acceptance").state, "acceptance_pending");
        assert.equal(readiness.steps.find(step => step.key === "catalog_acceptance").state, "acceptance_pending");
        await request(owner, "/company-setup/configuration-export?workspace=other", "GET", undefined, 400);
        const response = await fetch(base + "/company-setup/configuration-export", {headers:{Cookie:owner.cookie}});
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("cache-control"), "no-store, no-cache, must-revalidate");
        assert.match(response.headers.get("content-disposition"), /^attachment; filename="catalyst-works-company-configuration-v1.json"$/);
        const exported = await response.json();
        assert.equal(exported.schemaVersion, 1); assert.equal(exported.restoreSupported, false);
        assert.equal(exported.configuration.company.name, "Configuration fixture");
        assert.deepEqual(exported.configuration.estimates.pricingPolicy.laborRates, {Carpet:1.5});
        const encoded = JSON.stringify(exported);
        assert.doesNotMatch(encoded, /OWNER_SECRET|SAS_SECRET|GOOGLE_SECRET|NESTED_TOKEN|CUSTOMER_SECRET|PROVIDER_ID|legacy-job|legacy-invoice|owner@release/);
        assert.deepEqual(await snapshot(database), beforeRead);
      } finally {
        await request(owner, "/auth/persona", "POST", {role:null});
        await database.query("DELETE FROM settings WHERE id=1");
      }
    });
    await run("installer HTTP access requires a personal assignment and excludes financial and self-assignment paths", async () => {
      const ids = ["installer-access-own", "installer-access-other", "installer-access-booked"];
      const taskIds = ["installer-own-task", "installer-other-task", "installer-booked-task", "installer-foreign-booked-task"];
      const now = new Date().toISOString();
      for (const id of ids) await database.query("INSERT INTO jobs (id,job_number,customer_name,address,city,flooring_type,scope_of_work,rooms,material_status,priority_level,risk_level,status,share_token,est_revenue,notes,created_at,updated_at) VALUES ($1,$1,'Assigned customer','Test site','Knoxville','Tile','Estimated price: $4.46; internal cost: $2.90',$2,'Ordered','Medium','Low','Approved','private-share-marker',900,'private-financial-notes',$3,$3)", [id, JSON.stringify([{ id: "room", name: "Office", length: 10, width: 12, scope: "Estimated price: $4.46", cost: 900, providerId: "forbidden-room-provider" }]), now]);
      await database.query("INSERT INTO tasks (id,title,description,assignee_id,start_at,end_at,status,related_job_id,google_event_id,created_at,updated_at) VALUES ($1,'Own task','private task note','installer',$5,$5,'Open',$3,'private-google-event',$5,$5),($2,'Foreign task','foreign note','operations',$5,$5,'Open',$4,NULL,$5,$5)", [taskIds[0], taskIds[1], ids[0], ids[1], now]);
      const lists = await request(installer, "/jobs");
      assert.deepEqual(lists.map(row => row.id), [ids[0]]);
      const safe = await request(installer, `/jobs/${ids[0]}`);
      for (const field of ["shareToken", "estimateSnapshot", "notes", "email", "phone", "customerId", "siteId", "actualRevenue", "actualLaborCost", "estRevenue", "trackedLaborCost", "trackedExpenseCost"]) assert.equal(field in safe, false, field);
      assert.deepEqual(safe.rooms, [{ id: "room", name: "Office", length: 10, width: 12 }]);
      assert.equal(safe.scopeOfWork,"Flooring: Tile. 1 recorded room(s). Confirm installation instructions with the office.");
      for(const result of [safe,lists]) assert.doesNotMatch(JSON.stringify(result),/Estimated price|internal cost|\$4\.46|\$2\.90/);
      assert.equal((await request(owner, `/jobs/${ids[0]}`)).shareToken, "private-share-marker");
      assert.match((await request(owner, `/jobs/${ids[0]}`)).scopeOfWork,/Estimated price: \$4\.46/);
      assert.equal((await request(operations, `/jobs/${ids[0]}`)).estRevenue, 900);
      assert.equal((await request(sales, `/jobs/${ids[0]}`)).estRevenue, 900);
      const tasks = await request(installer, "/tasks");
      assert.deepEqual(tasks.map(row => row.id), [taskIds[0]]);
      assert.ok(tasks.every(row => !("googleEventId" in row) && !("description" in row) && !("relatedLeadId" in row) && !("assigneeId" in row)));
      for (const suffix of ["", "/updates", "/entry-context", "/photos", "/labor", "/materials", "/material-usage"]) await request(installer, `/jobs/${ids[1]}${suffix}`, "GET", undefined, 404);
      const before = (await database.query("SELECT (SELECT count(*) FROM jobs) jobs,(SELECT count(*) FROM tasks) tasks,(SELECT count(*) FROM quickbooks_sync_jobs) queue,(SELECT count(*) FROM communications) messages,(SELECT count(*) FROM crew_bookings) bookings")).rows[0];
      for (const [route,method,data] of [
        ["/jobs","POST",{}], [`/jobs/${ids[0]}`,"DELETE"], [`/jobs/${ids[0]}`,"PATCH",{ revision: 1, status: "Completed", actualRevenue: 1 }],
        ["/tasks","POST",{ title:"Grant myself access",relatedJobId:ids[1],assigneeId:"installer" }], [`/tasks/${taskIds[0]}`,"DELETE"],
        [`/jobs/${ids[0]}/transition`,"POST",{revision:1,targetStage:"Completed"}], [`/jobs/${ids[0]}/materials`,"POST",{name:"Unapproved",quantity:1,unit:"sqft"}],
        [`/jobs/${ids[0]}/material-usage`,"POST",{material:"Unapproved cost",quantity:1,cost:99}], [`/jobs/${ids[0]}/labor/x`,"PATCH",{hours:99}],
        [`/jobs/${ids[0]}/photos/x`,"DELETE"], [`/jobs/${ids[0]}/accounting-costs`,"GET"], ["/integrations/health","GET"],
        ["/storage/files/portal-photo?recordId="+ids[0],"POST",{}], ["/storage/public-objects/anything","GET"],
      ]) await request(installer, route, method, data, 403);
      await request(installer, `/tasks/${taskIds[0]}`, "PATCH", { assigneeId:"installer",relatedJobId:ids[1] }, 400);
      await request(installer, `/tasks/${taskIds[0]}`, "PATCH", { status:"Cancelled" }, 400);
      await request(installer, `/tasks/${taskIds[1]}`, "PATCH", { status:"Done" }, 404);
      assert.deepEqual((await database.query("SELECT (SELECT count(*) FROM jobs) jobs,(SELECT count(*) FROM tasks) tasks,(SELECT count(*) FROM quickbooks_sync_jobs) queue,(SELECT count(*) FROM communications) messages,(SELECT count(*) FROM crew_bookings) bookings")).rows[0], before);
      await request(installer, `/tasks/${taskIds[0]}`, "PATCH", { status:"Done" });
      const update = { id: randomUUID(), message: "Assigned field update" };
      await request({ ...installer, csrf:"wrong" }, `/jobs/${ids[0]}/updates`, "POST", update, 403);
      await request(installer, `/jobs/${ids[0]}/updates`, "POST", { ...update, authorId:"operations" }, 400);
      const posted = await request(installer, `/jobs/${ids[0]}/updates`, "POST", update, 201);
      assert.deepEqual(await request(installer, `/jobs/${ids[0]}/updates`, "POST", update), posted);
      await request(operations, `/jobs/${ids[0]}/updates`, "POST", { id:randomUUID(),message:"Office-only note" }, 201);
      assert.deepEqual(await request(installer, `/jobs/${ids[0]}/updates`), [posted]);
      await request(owner, "/auth/persona", "POST", { role:"installer" });
      try { assert.deepEqual(await request(owner,"/jobs"), []); await request(owner,`/jobs/${ids[0]}`,"GET",undefined,404); await request(owner,"/tasks/assignees","GET",undefined,403); }
      finally { await request(owner,"/auth/persona","POST",{role:null}); }
      // Unknown or cancelled task statuses cannot preserve a grant.
      for (const status of ["Cancelled","Canceled","unexpected"]) { await database.query("UPDATE tasks SET status=$1 WHERE id=$2",[status,taskIds[0]]); await request(installer,`/jobs/${ids[0]}`,"GET",undefined,404); }
      await database.query("UPDATE tasks SET status='Open' WHERE id=$1",[taskIds[0]]);
      // A reassignment committed while a mutation waits on the grant must win.
      const rival = await connect(connections[0]);
      try {
        await rival.query("BEGIN"); await rival.query("UPDATE tasks SET assignee_id='operations' WHERE id=$1",[taskIds[0]]);
        const pending = request(installer,`/jobs/${ids[0]}/updates`,"POST",{id:randomUUID(),message:"Revoked while waiting"},404);
        await sleep(100); await rival.query("COMMIT"); await pending;
      } finally { await rival.query("ROLLBACK"); await rival.end(); }
      assert.equal((await database.query("SELECT count(*)::int n FROM job_updates WHERE message='Revoked while waiting'")).rows[0].n,0);
      const crewId="installer-access-crew", bookingId="installer-access-booking", otherBookingId="installer-access-foreign-booking";
      await database.query("INSERT INTO crews (id,name,created_at,updated_at) VALUES ($1,'Assigned crew',$2,$2)",[crewId,now]);
      await database.query("INSERT INTO tasks (id,title,start_at,end_at,status,related_job_id,booking_id,created_at,updated_at) VALUES ($1,'Assigned booking',$4,$4,'Open',$3,$5,$4,$4),($2,'Foreign booking',$4,$4,'Open',$3,$6,$4,$4)",[taskIds[2],taskIds[3],ids[2],now,bookingId,otherBookingId]);
      for(const [id,taskId] of [[bookingId,taskIds[2]],[otherBookingId,taskIds[3]]]) await database.query("INSERT INTO crew_bookings (id,crew_id,job_id,task_id,start_at,end_at,planned_labor_hours,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$5,2,$5,$5)",[id,crewId,ids[2],taskId,now]);
      await database.query("INSERT INTO users (id,email,password_hash,name,role,active,created_at,updated_at) SELECT 'installer-inactive','inactive@installer.test',password_hash,'Inactive staff','installer',false,created_at,updated_at FROM users WHERE id='installer'");
      await database.query("INSERT INTO users (id,email,password_hash,name,role,active,created_at,updated_at) SELECT 'installer-pending','pending@installer.test','!staff-invitation-pending','Pending staff','installer',true,created_at,updated_at FROM users WHERE id='installer'");
      const assignees=await request(operations,"/tasks/assignees");
      assert.ok(assignees.some(row=>row.id==="installer")); assert.ok(assignees.every(row=>Object.keys(row).sort().join(",")==="id,name,role"));
      assert.ok(assignees.every(row=>!["installer-inactive","installer-pending"].includes(row.id)));
      await request(sales,"/tasks/assignees","GET",undefined,403);
      let assignment=await request(operations,`/tasks/${taskIds[2]}/assignment`);
      for(const payload of [{...assignment,assigneeId:"installer",bookingRevision:999},{...assignment,assigneeId:"installer",updatedAt:"stale"}]) {
        const {assigneeId,updatedAt,bookingRevision}=payload; await request(operations,`/tasks/${taskIds[2]}/assignment`,"PATCH",{assigneeId,updatedAt,bookingRevision},409);
      }
      const approval={assigneeId:"installer",updatedAt:assignment.updatedAt,bookingRevision:assignment.bookingRevision};
      await request(operations,`/tasks/${taskIds[2]}/assignment`,"PATCH",{...approval,assigneeId:"foreign-company-user"},400);
      for(const assigneeId of ["installer-inactive","installer-pending"]) await request(operations,`/tasks/${taskIds[2]}/assignment`,"PATCH",{...approval,assigneeId},400);
      await request(operations,`/tasks/${taskIds[2]}/assignment`,"PATCH",{...approval,startAt:now},400);
      await request(owner,"/auth/persona","POST",{role:"operations"});
      try { await request(owner,`/tasks/${taskIds[2]}/assignment`,"PATCH",approval,403); } finally { await request(owner,"/auth/persona","POST",{role:null}); }
      const beforeBooking=(await database.query("SELECT * FROM crew_bookings WHERE id=$1",[bookingId])).rows[0];
      assignment=await request(operations,`/tasks/${taskIds[2]}/assignment`,"PATCH",approval);
      assert.ok(Date.parse(assignment.updatedAt)>Date.parse(approval.updatedAt),"Assignment version must advance even when the clock has not advanced");
      assert.deepEqual((await database.query("SELECT * FROM crew_bookings WHERE id=$1",[bookingId])).rows[0],beforeBooking);
      const context=await request(installer,`/jobs/${ids[2]}/entry-context`); assert.deepEqual(context.bookings.map(row=>row.id),[bookingId]); assert.deepEqual(context.callbacks,[]);
      const time={date:"2026-11-23",crewId,bookingId,hours:1.5,notes:"Ordinary team time"};
      await request(installer,`/jobs/${ids[2]}/labor`,"POST",{...time,hourlyCost:99},400);
      await request(installer,`/jobs/${ids[2]}/labor`,"POST",{...time,bookingId:otherBookingId},403);
      const timeRow=await request(installer,`/jobs/${ids[2]}/labor`,"POST",time,201);
      for(const field of ["hourlyCost","costReviewed","accountingStatus","workerExternalId","serviceItemExternalId","notes"]) assert.equal(field in timeRow,false,field);
      const savedTime=(await database.query("SELECT * FROM labor_entries WHERE id=$1",[timeRow.id])).rows[0]; assert.equal(savedTime.cost_reviewed,false); assert.equal(savedTime.worker_external_id,null);
      await database.query("UPDATE crew_bookings SET task_id=$1 WHERE id=$2",[taskIds[3],bookingId]);
      await request(installer,`/jobs/${ids[2]}`,"GET",undefined,404); await request(operations,`/tasks/${taskIds[2]}/assignment`,"GET",undefined,404);
      await database.query("UPDATE crew_bookings SET task_id=$1 WHERE id=$2",[taskIds[2],bookingId]);
      await database.query("UPDATE tasks SET status='unexpected' WHERE id=$1",[taskIds[2]]);
      await request(installer,`/jobs/${ids[2]}`,"GET",undefined,404); await request(operations,`/tasks/${taskIds[2]}/assignment`,"GET",undefined,404);
      await database.query("UPDATE tasks SET status='Open' WHERE id=$1",[taskIds[2]]);
      await database.query("UPDATE crew_bookings SET status='Cancelled' WHERE id=$1",[bookingId]);
      await request(installer,`/jobs/${ids[2]}`,"GET",undefined,404);
      await request(operations,`/tasks/${taskIds[2]}/assignment`,"PATCH",{assigneeId:null,updatedAt:assignment.updatedAt,bookingRevision:1},404);
      await database.query("DELETE FROM labor_entries WHERE job_id=ANY($1)",[ids]); await database.query("DELETE FROM job_updates WHERE job_id=ANY($1)",[ids]);
      await database.query("DELETE FROM crew_bookings WHERE id=ANY($1)",[[bookingId,otherBookingId]]); await database.query("DELETE FROM tasks WHERE id=ANY($1)",[taskIds]); await database.query("DELETE FROM crews WHERE id=$1",[crewId]); await database.query("DELETE FROM jobs WHERE id=ANY($1)",[ids]);
      await database.query("DELETE FROM users WHERE id=ANY($1)",[["installer-inactive","installer-pending"]]);
    });
    await run("Installer field observations, labor retries and completion handoffs preserve assignment and ledger boundaries", async () => {
      const jobId = "field-action-job", taskId = "field-action-task", crewId = "field-action-crew", bookingId = "field-action-booking", materialId = "field-action-material";
      const now = new Date().toISOString();
      await database.query("INSERT INTO jobs(id,job_number,customer_name,address,city,flooring_type,material_status,priority_level,risk_level,status,created_at,updated_at) VALUES($1,'J-FIELD','Fictional field test','Test site','Knoxville','LVP','Received','Medium','Low','In Progress',$2,$2)", [jobId, now]);
      await database.query("INSERT INTO crews(id,name,created_at,updated_at) VALUES($1,'Fictional field crew',$2,$2)", [crewId, now]);
      await database.query("INSERT INTO tasks(id,title,assignee_id,related_job_id,booking_id,start_at,end_at,status,created_at,updated_at) VALUES($1,'Fictional install','installer',$2,$3,$4,$4,'Open',$4,$4)", [taskId, jobId, bookingId, now]);
      await database.query("INSERT INTO crew_bookings(id,crew_id,job_id,task_id,start_at,end_at,planned_labor_hours,status,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$5,4,'Confirmed',$5,$5)", [bookingId, crewId, jobId, taskId, now]);
      await database.query("INSERT INTO job_materials(id,job_id,name,quantity,unit,created_at) VALUES($1,$2,'Fictional LVP',30,'box',$3)", [materialId, jobId, now]);
      try {
        const unchanged = async () => (await database.query("SELECT (SELECT count(*) FROM material_usage) usage,(SELECT count(*) FROM inventory_movements) movements,(SELECT count(*) FROM quickbooks_sync_jobs) exports,(SELECT status FROM jobs WHERE id=$1) stage", [jobId])).rows[0];
        const before = await unchanged();
        const observation = { id: randomUUID(), materialId, quantity: 12, notes: "Fictional field quantity; no stock movement" };
        await request({ ...installer, csrf: "wrong" }, `/jobs/${jobId}/material-observations`, "POST", observation, 403);
        await request(installer, `/jobs/other-job/material-observations`, "POST", observation, 404);
        await request(installer, `/jobs/${jobId}/material-observations`, "POST", { ...observation, materialId: "other-material" }, 404);
        const observed = await Promise.all(Array.from({ length: 4 }, () => request(installer, `/jobs/${jobId}/material-observations`, "POST", observation, 201)));
        assert.equal(new Set(observed.map(row => row.id)).size, 1);
        assert.equal(observed[0].details.inventoryChanged, false);
        assert.equal((await database.query("SELECT count(*)::int n FROM audit_events WHERE entity_id=$1 AND action='installer.material.observed'", [jobId])).rows[0].n, 1);
        assert.equal((await database.query("SELECT count(*)::int n FROM job_updates WHERE job_id=$1", [jobId])).rows[0].n, 1);
        await request(installer, `/jobs/${jobId}/material-observations`, "POST", { ...observation, quantity: 13 }, 409);
        assert.deepEqual(await unchanged(), before);
        const time = { id: randomUUID(), date: now.slice(0, 10), crewId, bookingId, hours: 3, notes: "Fictional crew time" };
        const times = await Promise.all(Array.from({ length: 4 }, () => request(installer, `/jobs/${jobId}/labor`, "POST", time, 201)));
        assert.equal(new Set(times.map(row => row.id)).size, 1);
        for (const row of times) for (const field of ["hourlyCost", "notes", "accountingStatus"]) assert.equal(field in row, false);
        assert.equal((await database.query("SELECT count(*)::int n FROM labor_entries WHERE job_id=$1", [jobId])).rows[0].n, 1);
        await request(installer, `/jobs/${jobId}/labor`, "POST", { ...time, hours: 4 }, 409);
        const completion = { id: randomUUID(), summary: "Fictional room ready for office walkthrough", scopeReviewed: true, laborReviewed: true, materialsReviewed: true, photosReviewed: true };
        await request(installer, `/jobs/${jobId}/completion-requests`, "POST", completion, 409);
        await request(installer, `/tasks/${taskId}`, "PATCH", { status: "Done" });
        const handoffs = await Promise.all(Array.from({ length: 4 }, () => request(installer, `/jobs/${jobId}/completion-requests`, "POST", completion, 201)));
        assert.equal(new Set(handoffs.map(row => row.id)).size, 1);
        assert.ok(handoffs.every(row => row.jobCompleted === false));
        const reviews = (await database.query("SELECT * FROM tasks WHERE related_job_id=$1 AND id<>$2", [jobId, taskId])).rows;
        assert.equal(reviews.length, 1); assert.equal(reviews[0].assignee_id, null); assert.equal(reviews[0].status, "Open"); assert.match(reviews[0].description, /\/jobs\/field-action-job/);
        assert.equal((await database.query("SELECT count(*)::int n FROM audit_events WHERE entity_id=$1 AND action='installer.completion.requested'", [jobId])).rows[0].n, 1);
        assert.equal((await request(installer, `/jobs/${jobId}/completion-requests`)).length, 1);
        await request(installer, `/jobs/${jobId}/completion-requests`, "POST", { ...completion, summary: "Changed handoff" }, 409);
        assert.deepEqual(await unchanged(), before);
        await database.query("UPDATE tasks SET assignee_id='operations' WHERE id=$1", [taskId]);
        await request(installer, `/jobs/${jobId}/completion-requests`, "GET", undefined, 404);
        await request(installer, `/jobs/${jobId}/material-observations`, "POST", { ...observation, id: randomUUID() }, 404);
      } finally {
        await database.query("DELETE FROM audit_events WHERE entity_id=$1", [jobId]);
        await database.query("DELETE FROM labor_entries WHERE job_id=$1", [jobId]);
        await database.query("DELETE FROM job_updates WHERE job_id=$1", [jobId]);
        await database.query("DELETE FROM job_materials WHERE job_id=$1", [jobId]);
        await database.query("DELETE FROM crew_bookings WHERE id=$1", [bookingId]);
        await database.query("DELETE FROM tasks WHERE related_job_id=$1", [jobId]);
        await database.query("DELETE FROM crews WHERE id=$1", [crewId]);
        await database.query("DELETE FROM jobs WHERE id=$1", [jobId]);
      }
    });
    await run("Installer training exposes only its lesson and persists invitation preferences without broad demo access", async () => {
      const status = await request(installer, "/demo/training/status");
      assert.deepEqual(status.lessons.map(lesson => lesson.key), ["installer"]);
      assert.deepEqual(status.pageGuides.map(guide => guide.key), ["installer-work"]);
      assert.equal(status.baseline, null);
      for (const route of ["/demo/status", "/demo/outbox", "/demo/reset/preview", "/demo/audio/owner-reports"]) await request(installer, route, "GET", undefined, 403);
      await request(installer, "/demo/missions/owner/start", "POST", {}, 403);
      await request({ ...installer, csrf: "wrong" }, "/demo/preferences", "PUT", { welcomeDismissed: true }, 403);
      await request(installer, "/demo/preferences", "PUT", { welcomeDismissed: true, voiceEnabled: false });
      const relogin = await login("installer@release.test");
      assert.equal((await request(relogin, "/demo/training/status")).preferences.welcomeDismissed, true);
      assert.equal((await database.query("SELECT welcome_dismissed FROM training_preferences WHERE user_id='installer'")).rows[0].welcome_dismissed, true);
    });
    await run("Outlook linked changes require explicit owner review and conditional writes against real PostgreSQL", async () => {
      await request(operations, "/calendar/outlook/reviews", "GET", undefined, 403);
      await request(sales, "/calendar/outlook/reviews/fixture/resolve", "POST", { bookingRevision: 1, reviewRevision: 1, action: "use_outlook", note: "Unauthorized" }, 403);
      await request(owner, "/calendar/outlook/reviews/fixture/resolve", "POST", { bookingRevision: 1, reviewRevision: 1, action: "use_outlook", note: "" }, 400);
      assert.deepEqual(await request(owner, "/calendar/outlook/reviews"), { reviews: [] });
      const { build } = createRequire(path.join(root, "artifacts/api-server/package.json"))("esbuild");
      const runner = path.join(temporary, "outlook-review-workflow.mjs");
      await build({ entryPoints: [path.join(root, "artifacts/api-server/test-support/outlook-review-workflow.ts")], outfile: runner,
        bundle: true, platform: "node", format: "esm", logLevel: "silent", external: ["pg-native"],
        alias: { argon2: path.join(root, "artifacts/api-server/test-support/argon2-node.mjs") },
        banner: { js: "import {createRequire as fixtureRequire} from 'node:module'; globalThis.require=fixtureRequire(import.meta.url);" } });
      const result = await execute(process.execPath, [runner], { timeout: 20000, windowsHide: true, env: { ...safeEnvironment,
        DATABASE_URL: connections[0], CATALYST_ISOLATED_TEST: "true", NODE_ENV: "production", LOG_LEVEL: "silent", OUTLOOK_CLIENT_ID: "isolated-fixture-app",
        OUTLOOK_CLIENT_SECRET: "synthetic-fixture-secret", OUTLOOK_REDIRECT_URI: "https://fixture.example.invalid/api/calendar/outlook/callback",
        OUTLOOK_ENCRYPTION_KEY: "synthetic-local-fixture-encryption-key-only", BACKGROUND_WORKERS_ENABLED: "false" } });
      assert.match(result.stdout, /Outlook review PostgreSQL\/Graph simulation passed/);
      assert.deepEqual(await request(owner, "/calendar/outlook/reviews"), { reviews: [] });
    });
    await run("private job documents and selected Microsoft folders retain permission, source and immutable upload boundaries", async () => {
      await request(installer, "/jobs/other-job/files", "GET", undefined, 403);
      await request(sales, "/microsoft/files/status", "GET", undefined, 403);
      await request(installer, "/storage/files/job-document?recordId=other-job", "POST", {}, 403);
      await request(sales, "/jobs/other-job/microsoft-files/sync", "POST", { sourceType: "document", sourceId: "fixture", idempotencyKey: randomUUID() }, 403);
      await request(owner, "/jobs/other-job/documents", "POST", { objectPath: "https://external.example.invalid/document.pdf", idempotencyKey: randomUUID() }, 400);
      const { build } = createRequire(path.join(root, "artifacts/api-server/package.json"))("esbuild");
      const runner = path.join(temporary, "microsoft-files-workflow.mjs");
      await build({ entryPoints: [path.join(root, "artifacts/api-server/test-support/microsoft-files-workflow.ts")], outfile: runner,
        bundle: true, platform: "node", format: "esm", logLevel: "silent", external: ["pg-native"],
        alias: { argon2: path.join(root, "artifacts/api-server/test-support/argon2-node.mjs") },
        banner: { js: "import {createRequire as fixtureRequire} from 'node:module'; globalThis.require=fixtureRequire(import.meta.url);" } });
      const result = await execute(process.execPath, [runner], { timeout: 20000, windowsHide: true, env: { ...safeEnvironment,
        DATABASE_URL: connections[0], CATALYST_ISOLATED_TEST: "true", NODE_ENV: "production", LOG_LEVEL: "silent", BACKGROUND_WORKERS_ENABLED: "false",
        MICROSOFT_FILES_CLIENT_ID: "files-fixture-app", MICROSOFT_FILES_CLIENT_SECRET: "synthetic-files-fixture-secret",
        MICROSOFT_FILES_REDIRECT_URI: "https://fixture.example.invalid/api/microsoft/files/callback", MICROSOFT_FILES_ENCRYPTION_KEY: "synthetic-files-fixture-encryption-key-only",
        AZURE_STORAGE_ACCOUNT_URL: "https://fixtureaccount.blob.core.windows.net", AZURE_STORAGE_CONTAINER: "fixture-private",
        IDENTITY_ENDPOINT: "http://127.0.0.1:8181/token", IDENTITY_HEADER: "synthetic-fixture-identity" } });
      assert.match(result.stdout, /Microsoft files PostgreSQL\/Blob\/Graph simulation passed/);
      assert.deepEqual((await request(owner, "/jobs/other-job/files")).documents, []);
    });
    for (const [fixtureName,label,marker] of [
      ["installer-storage-workflow","private installer files revalidate assignment through writes and both reassignment races","Installer PostgreSQL/storage simulation passed"],
      ["job-accounting-workflow","reviewed individual time and receipt expenses preserve approval, source costs and unknown outcomes","Job accounting PostgreSQL/router/provider simulation passed"],
      ["quickbooks-projects-workflow","true Projects enforce granted scopes, ownership and single-submission reconciliation","True Projects PostgreSQL/router/GraphQL simulation passed"],
    ]) await run(label,async()=>{
      await request(operations,"/jobs/other-job/accounting-costs","GET",undefined,403);
      const {build}=createRequire(path.join(root,"artifacts/api-server/package.json"))("esbuild");
      const runner=path.join(temporary,`${fixtureName}.mjs`);
      await build({entryPoints:[path.join(root,`artifacts/api-server/test-support/${fixtureName}.ts`)],outfile:runner,bundle:true,platform:"node",format:"esm",logLevel:"silent",external:["pg-native"],alias:{argon2:path.join(root,"artifacts/api-server/test-support/argon2-node.mjs")},banner:{js:"import {createRequire as fixtureRequire} from 'node:module'; globalThis.require=fixtureRequire(import.meta.url);"}});
      const result=await execute(process.execPath,[runner],{timeout:30_000,windowsHide:true,env:{...safeEnvironment,DATABASE_URL:connections[0],CATALYST_ISOLATED_TEST:"true",NODE_ENV:"production",LOG_LEVEL:"silent",BACKGROUND_WORKERS_ENABLED:"false",DEMO_MODE:"false",QUICKBOOKS_ENVIRONMENT:"sandbox",QUICKBOOKS_CLIENT_ID:"synthetic-cost-fixture",QUICKBOOKS_CLIENT_SECRET:"synthetic-cost-fixture-secret",QUICKBOOKS_REDIRECT_URI:"https://fixture.example.invalid/api/quickbooks/callback",QUICKBOOKS_ENCRYPTION_KEY:"synthetic-fixture-only-encryption-key",AZURE_STORAGE_ACCOUNT_URL:"https://fixtureaccount.blob.core.windows.net",AZURE_STORAGE_CONTAINER:"fixture-private",IDENTITY_ENDPOINT:"http://127.0.0.1:8181/token",IDENTITY_HEADER:"synthetic-fixture-identity"}});
      assert.ok(result.stdout.includes(marker));
    });
    await run("email capture binds the sender provider to the saved request and never claims Microsoft delivery", async () => {
      const capability = await request(owner, "/communications/email/status");
      assert.equal(capability.mode, "capture");
      assert.deepEqual(capability.outlook, { connected: false, mailboxEmail: null });
      const message = {
        to: "microsoft-check@example.invalid", subject: "Internal Microsoft sender rehearsal",
        body: "Fictional rehearsal. No external delivery.", provider: "outlook", idempotencyKey: randomUUID(),
      };
      const captured = await request(owner, "/communications/email", "POST", message, 201);
      assert.equal(captured.status, "captured");
      assert.equal(captured.emailProvider, "outlook");
      assert.equal(captured.providerMessageId, `demo:${captured.id}`);
      assert.equal((await request(owner, "/communications/email", "POST", message)).id, captured.id);
      await request(owner, "/communications/email", "POST", { ...message, provider: "resend" }, 409);
      const { rows } = await database.query("SELECT email_provider,status,provider_message_id FROM communications WHERE id=$1", [captured.id]);
      assert.deepEqual(rows, [{ email_provider: "outlook", status: "captured", provider_message_id: `demo:${captured.id}` }]);
      await request(installer, "/communications/email", "POST", { ...message, idempotencyKey: randomUUID() }, 403);
    });
    await run("explicit SMS capture persists one linked outbox record under concurrent retries without dispatch", async () => {
      const message = { to: "+18655550123", body: "Fictional portal text captured locally", customerName: "Fictional capture", customerKey: "job:other-job", idempotencyKey: randomUUID() };
      const capability = await request(owner, "/communications/sms/status");
      assert.equal(capability.captureAvailable, true);
      await request({ ...owner, csrf: "wrong" }, "/communications/sms/capture", "POST", message, 403);
      for (const actor of [operations, installer]) await request(actor, "/communications/sms/capture", "POST", message, 403);
      await request(owner, "/communications/sms/capture", "POST", { ...message, customerKey: "job:not-in-this-workspace" }, 404);
      await request(owner, "/communications/sms/capture", "POST", { ...message, idempotencyKey: undefined }, 400);
      const captures = await Promise.all(Array.from({ length: 5 }, async () => {
        const response = await fetch(base + "/communications/sms/capture", { method: "POST", headers: { "Content-Type": "application/json", Cookie: owner.cookie, "x-csrf-token": owner.csrf }, body: JSON.stringify(message) });
        const body = await response.json(); assert.ok([200, 201].includes(response.status), JSON.stringify(body)); return body;
      }));
      const captured = captures[0]; assert.equal(new Set(captures.map(row => row.id)).size, 1);
      assert.ok(captures.every(row => row.status === "captured" && row.providerMessageId === `demo:${captured.id}`));
      assert.equal((await database.query("SELECT count(*)::int n FROM communications WHERE id=$1 AND customer_key='job:other-job' AND status='captured'", [captured.id])).rows[0].n, 1);
      assert.deepEqual((await database.query("SELECT status,external_delivery FROM demo_outbox WHERE id=$1", [captured.id])).rows, [{ status: "captured", external_delivery: false }]);
      await request(owner, "/communications/sms/capture", "POST", { ...message, body: "Changed text" }, 409);
      const salesCapture = await request(sales, "/communications/sms/capture", "POST", { ...message, idempotencyKey: randomUUID() }, 201);
      assert.equal(salesCapture.status, "captured");
      for (const id of [captured.id, salesCapture.id]) { await database.query("DELETE FROM demo_outbox WHERE id=$1", [id]); await database.query("DELETE FROM communications WHERE id=$1", [id]); }
    });
    await run("simultaneous practice starts, resumes and restarts retain a single active run per mission", async () => {
      const practicePort = await unusedPort();
      const host = "practice.release.test";
      const env = { ...apiEnvironment, PORT: String(practicePort), APP_BASE_URL: `https://${host}`, PRACTICE_WORKSPACE_URL: `https://${host}`, COMMS_DELIVERY_MODE: "capture" };
      delete env.RESEND_WEBHOOK_SECRET;
      const practiceServer = spawn(process.execPath, [path.join(root, `artifacts/api-server/${testAdapter ? "dist-test" : "dist"}/index.mjs`)], {
        env, cwd: root, windowsHide: true, stdio: "ignore",
      });
      const call = (route, method = "GET", data, expected = 200, requestHost = host) => new Promise((resolve, reject) => {
        const body = data === undefined ? "" : JSON.stringify(data);
        const req = httpRequest({ hostname: "127.0.0.1", port: practicePort, path: `/api${route}`, method,
          headers: { Host: requestHost, Cookie: owner.cookie, "x-csrf-token": owner.csrf, ...(body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : {}) },
        }, (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("error", reject);
          res.on("end", () => {
            try {
              const raw = Buffer.concat(chunks).toString("utf8");
              assert.equal(res.statusCode, expected, `${method} ${route}: ${raw}`);
              resolve(JSON.parse(raw));
            } catch (error) { reject(error); }
          });
        });
        req.setTimeout(4000, () => req.destroy(new Error("Practice workspace request timed out")));
        req.on("error", reject);
        req.end(body);
      });
      try {
        let ready = false;
        for (let attempt = 0; attempt < 100 && practiceServer.exitCode === null; attempt++) {
          try { ready = (await call("/healthz")).status === "ok"; } catch {}
          if (ready) break;
          await sleep(100);
        }
        assert.ok(ready, "Standalone practice runtime started");
        const mission = "/demo/missions/executive";
        assert.equal((await call("/demo/status")).practice.enabled, true);
        await call(`${mission}/start`, "POST", {}, 403, "unrelated.release.test");
        const activeExecutive = async () => {
          const status = await call("/demo/status");
          assert.equal(status.progress.filter((row) => row.missionKey === "executive").length, 1);
          const active = status.runs.filter((run) => run.status === "active" && run.missionKey === "executive");
          assert.equal(active.length, 1);
          return active[0];
        };
        const starts = await Promise.all(Array.from({ length: 4 }, () => call(`${mission}/start`, "POST", {}, 201)));
        const first = await activeExecutive();
        assert.equal(new Set(starts.map(({ id }) => id)).size, 4);
        const old = starts.find(({ id }) => id !== first.id);
        assert.equal((await call("/demo/status")).runs.find(({ id }) => id === old.id).status, "dismissed");
        await call(`${mission}/verify`, "POST", { runId: first.id, stepId: "executive-dashboard" });
        await call(`${mission}/exit`, "POST", { runId: first.id });
        const second = await call(`${mission}/start`, "POST", {}, 201);
        const other = await call("/demo/missions/owner/start", "POST", {}, 201);
        const resumed = await call(mission, "PUT", { runId: first.id, status: "active", currentStep: 1 });
        assert.deepEqual(resumed.checkpoints, ["executive-dashboard"]);
        assert.equal((await activeExecutive()).id, first.id);
        assert.equal((await call("/demo/status")).runs.find(({ id }) => id === second.id).status, "paused");
        await Promise.all([
          call(mission, "PUT", { runId: second.id, status: "active", currentStep: 0 }),
          call(`${mission}/restart`, "POST", { runId: old.id }),
        ]);
        assert.ok([second.id, old.id].includes((await activeExecutive()).id));
        assert.equal((await call("/demo/status")).runs.find(({ id }) => id === other.id).status, "active");
      } finally { await stop(practiceServer); }
    });
    await run("signed email events update only matching messages and preserve terminal results on replay", async () => {
      const messageId = createHash("sha256").update("internal-email-receipt").digest("hex");
      const providerId = randomUUID();
      await database.query("INSERT INTO communications (id,channel,direction,to_address,status,created_at) VALUES ($1,'email','outbound','receipt@example.invalid','queued',$2)", [messageId, new Date().toISOString()]);
      const postEvent = async (type, to = "receipt@example.invalid", valid = true) => {
        const timestamp = String(Math.floor(Date.now() / 1000));
        const eventId = "msg_" + randomUUID();
        const correlationSignature = createHmac("sha256", apiEnvironment.RESEND_WEBHOOK_SECRET).update(messageId).digest("hex");
        const raw = JSON.stringify({ type, data: { email_id: providerId, to: [to], tags: {
          communication_id: messageId, communication_signature: correlationSignature,
        } } });
        const signature = createHmac("sha256", emailSigningKey).update(`${eventId}.${timestamp}.${raw}`).digest("base64");
        return fetch(`${base}/communications/email/webhook`, { method: "POST", headers: {
          "Content-Type": "application/json", "svix-id": eventId, "svix-timestamp": timestamp,
          "svix-signature": valid ? `v1,${signature}` : "v1,invalid",
        }, body: raw });
      };
      const saved = async () => (await database.query("SELECT status, provider_message_id AS provider, error_message AS error FROM communications WHERE id=$1", [messageId])).rows[0];
      assert.equal((await postEvent("email.delivered", "receipt@example.invalid", false)).status, 401);
      assert.equal((await postEvent("email.delivered", "someone-else@example.invalid")).status, 204);
      assert.equal((await saved()).status, "queued");
      assert.equal((await postEvent("email.delivered")).status, 204);
      assert.deepEqual(await saved(), { status: "delivered", provider: providerId, error: null });
      await Promise.all([postEvent("email.sent"), postEvent("email.delivered")]);
      assert.equal((await saved()).status, "delivered");
      assert.equal((await postEvent("email.complained")).status, 204);
      await postEvent("email.delivered");
      assert.equal((await saved()).status, "failed");
      assert.match((await saved()).error, /suppressed/);
      await database.query("DELETE FROM communications WHERE id=$1", [messageId]);
    });
    await run("actual role sessions and CSRF enforce API permissions", async () => {
      await request(null, "/customers", "GET", undefined, 401);
      await request(sales, "/customers"); await request(sales, "/inventory/reservations", "POST", {}, 403);
      await request(sales, "/products", "POST", {}, 403);
      await request(sales, "/products/area-product", "PATCH", { price: 1 }, 403);
      await request(sales, "/products/area-product", "DELETE", undefined, 403);
      await request(operations, "/crews"); await request(operations, "/customers", "GET", undefined, 403);
      await request(installer, "/jobs"); await request(installer, "/bookings", "GET", undefined, 403);
      await request(installer, "/jobs/legacy-job", "PATCH", { actualRevenue: 1 }, 403);
      await request({ ...owner, csrf: "incorrect" }, "/customers", "POST", { name: "Blocked" }, 403);
      await request(owner, "/auth/persona", "POST", { role: "sales" });
      await request(owner, "/customers/legacy%3Ajob%3Alegacy-job/merge", "POST", { targetId: "legacy:job:other-job", revision: 1 }, 403);
      await request(owner, "/auth/persona", "POST", { role: null });
    });
    await run("named staff invitations expire, redeem once, enforce roles, and revoke sessions", async () => {
      const staff = "/auth/staff";
      const person = { name: "Release warehouse teammate", email: "Invite-Ops@Release.Test", role: "operations" };
      const passwordForInvite = `Invite-${randomUUID()}`;
      await request(null, staff, "GET", undefined, 401);
      await request(sales, staff, "GET", undefined, 403);
      await request(operations, `${staff}/invitations`, "POST", person, 403);
      await request({ ...owner, csrf: "incorrect" }, `${staff}/invitations`, "POST", person, 403);
      const currentOwner = (await request(owner, "/auth/session")).user;
      await request(owner, `${staff}/${currentOwner.userId}/deactivate`, "POST", undefined, 409);
      await request(owner, "/auth/persona", "POST", { role: "operations" });
      await request(owner, `${staff}/invitations`, "POST", person, 403);
      await request(owner, "/auth/persona", "POST", { role: null });

      const first = await request(owner, `${staff}/invitations`, "POST", person, 201);
      assert.equal(first.staff.email, "invite-ops@release.test");
      assert.equal(first.staff.active, false);
      assert.equal(first.staff.invitationPending, true);
      assert.ok(Date.parse(first.expiresAt) > Date.now());
      await request(null, "/auth/login", "POST", { email: first.staff.email, password: passwordForInvite }, 401);
      await request(null, "/auth/password/reset", "POST", { token: first.token, password: passwordForInvite }, 400);
      await request(owner, `${staff}/invitations`, "POST", { ...person, email: first.staff.email }, 409);
      const stored = (await database.query("SELECT token_hash FROM password_reset_tokens WHERE user_id=$1", [first.staff.id])).rows[0].token_hash;
      assert.equal(stored, `staff:${createHash("sha256").update(first.token).digest("hex")}`);
      await database.query("UPDATE password_reset_tokens SET expires_at=$1 WHERE user_id=$2", ["2000-01-01T00:00:00.000Z", first.staff.id]);
      await request(null, `${staff}/accept`, "POST", { token: first.token, password: passwordForInvite }, 400);

      const replacement = await request(owner, `${staff}/${first.staff.id}/invitation`, "POST", undefined, 201);
      const renewed = await request(owner, `${staff}/${first.staff.id}/invitation`, "POST", undefined, 201);
      assert.notEqual(replacement.token, renewed.token);
      await request(null, `${staff}/accept`, "POST", { token: replacement.token, password: passwordForInvite }, 400);
      const accept = () => fetch(`${base}${staff}/accept`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: renewed.token, password: passwordForInvite }),
      });
      const results = await Promise.all([accept(), accept()]);
      assert.deepEqual(results.map(({ status }) => status).sort(), [204, 400]);
      const namedOps = await login(first.staff.email, passwordForInvite);
      const signedIn = (await request(namedOps, "/auth/session")).user;
      assert.equal(signedIn.userId, first.staff.id);
      assert.equal(signedIn.role, "operations");
      await request(namedOps, "/inventory/warehouses");
      await request(namedOps, staff, "GET", undefined, 403);
      const listed = (await request(owner, staff)).find(member => member.id === first.staff.id);
      assert.equal(listed.active, true);
      assert.equal(listed.invitationPending, false);
      assert.equal("passwordHash" in listed || "token" in listed, false);

      const secondOwner = await request(owner, `${staff}/invitations`, "POST", { name: "Release second owner", email: "second-owner@release.test", role: "owner" }, 201);
      await request(null, `${staff}/accept`, "POST", { token: secondOwner.token, password: passwordForInvite }, 204);
      const namedOwner = await login(secondOwner.staff.email, passwordForInvite);
      assert.equal((await request(namedOwner, "/auth/session")).user.role, "owner");
      await request(namedOwner, staff);
      await request(namedOwner, `${staff}/${secondOwner.staff.id}/deactivate`, "POST", undefined, 409);
      await request(owner, `${staff}/${first.staff.id}/deactivate`, "POST");
      await request(namedOps, "/auth/session", "GET", undefined, 401);
      await request(null, "/auth/login", "POST", { email: first.staff.email, password: passwordForInvite }, 401);
      await request(owner, `${staff}/${secondOwner.staff.id}/deactivate`, "POST");
      await request(namedOwner, "/auth/session", "GET", undefined, 401);
      await request(owner, `${staff}/${currentOwner.userId}/deactivate`, "POST", undefined, 409);
    });
    let customer, draft, jobId;
    await run("customer creation, locations and stale edits preserve distinct identities", async () => {
      customer = await request(sales, "/customers", "POST", { name: "Estimate customer", email: "estimate@release.test" }, 201);
      const duplicate = await request(sales, "/customers", "POST", { name: "Estimate customer" }, 201); assert.notEqual(customer.id, duplicate.id);
      const site = await request(sales, `/customers/${customer.id}/sites`, "POST", { label: "Main site", address: "123 Fixture Road", city: "Knoxville" }, 201); assert.equal(site.customerId, customer.id);
      const changed = await request(sales, `/customers/${customer.id}`, "PATCH", { revision: customer.revision, phone: "555-0100" });
      await request(sales, `/customers/${customer.id}`, "PATCH", { revision: customer.revision, phone: "stale" }, 409); customer = changed;
      const unknown = await request(owner, "/metrics?from=2020-01-01&to=2020-02-01");
      assert.equal(unknown.soldRevenue, 0); assert.equal(unknown.jobsSold, 0); assert.equal(unknown.capacityHours, null); assert.equal(unknown.scheduledUtilization, null); assert.ok(unknown.missingSoldDates >= 2);
    });
    await run("customer site corrections preserve identity and reject stale or unauthorized changes", async () => {
      const site = await request(sales, `/customers/${customer.id}/sites`, "POST", { label: "Correction fixture", address: "1 Old Road", city: "Knoxville", state: "TN", zip: "37901" }, 201);
      const path = `/customers/${customer.id}/sites/${site.id}`;
      const corrected = { label: "Installation address", address: "2 Correct Road", city: "Maryville", state: "TN", zip: "37801", expectedUpdatedAt: site.updatedAt };
      await request(null, path, "PATCH", corrected, 401);
      await request(operations, path, "PATCH", corrected, 403);
      await request(installer, path, "PATCH", corrected, 403);
      await request(sales, path, "PATCH", { ...corrected, expectedUpdatedAt: undefined }, 400);
      const other = await request(sales, "/customers", "POST", { name: "Other site owner" }, 201);
      await request(sales, `/customers/${other.id}/sites/${site.id}`, "PATCH", corrected, 404);
      const saved = await request(sales, path, "PATCH", corrected);
      assert.equal(saved.id, site.id); assert.equal(saved.customerId, customer.id); assert.equal(saved.createdAt, site.createdAt);
      assert.ok(Date.parse(saved.updatedAt) > Date.parse(site.updatedAt));
      for (const field of ["label", "address", "city", "state", "zip"]) assert.equal(saved[field], corrected[field]);
      await request(sales, path, "PATCH", { ...corrected, address: "Stale overwrite" }, 409);
      const contenders = await Promise.all(["3 First Road", "4 Second Road"].map(async address => {
        const response = await fetch(base + path, { method: "PATCH", headers: { "Content-Type": "application/json", Cookie: sales.cookie, "x-csrf-token": sales.csrf }, body: JSON.stringify({ ...corrected, address, expectedUpdatedAt: saved.updatedAt }) });
        return { status: response.status, body: await response.json(), address };
      }));
      assert.deepEqual(contenders.map(result => result.status).sort(), [200, 409]);
      const winner = contenders.find(result => result.status === 200);
      const reloaded = (await request(sales, `/customers/${customer.id}/sites`)).find(row => row.id === site.id);
      assert.deepEqual(reloaded, winner.body); assert.equal(reloaded.address, winner.address);
      assert.equal(reloaded.customerId, site.customerId); assert.equal(reloaded.createdAt, site.createdAt);
      const audits = (await database.query("SELECT actor_user_id,details FROM audit_events WHERE action='customer.site_corrected' AND entity_id=$1 ORDER BY created_at", [site.id])).rows;
      assert.equal(audits.length, 2); assert.ok(audits.every(row => row.actor_user_id === "sales"));
      assert.deepEqual(audits[0].details.before, site); assert.deepEqual(audits[0].details.after, saved);
      assert.equal(audits[1].details.before.updatedAt, saved.updatedAt); assert.deepEqual(audits[1].details.after, reloaded);
    });
    await run("profile validation and stage changes preserve existing leads under concurrent creation", async () => {
      const before = await request(owner, "/settings");
      for (const invalid of [{ companyName: " " }, { email: "not-an-email" }, { leadStages: [] }, { leadStages: ["New", "new"] }, { leadStages: [" "] }, { leadStages: ["Won"] }]) {
        await request(owner, "/settings", "PATCH", invalid, 400);
      }
      assert.deepEqual(await request(owner, "/settings"), before);
      const stage = "Fictional stage policy fixture";
      await request(owner, "/settings", "PATCH", { leadStages: [...before.leadStages, stage] });
      const leadInput = { customerName: "Fictional stage policy lead", flooringInterest: "Tile", estimatedValue: 0, source: "Referral", stage };
      const lead = await request(sales, "/leads", "POST", leadInput, 201);
      const refusal = await request(owner, "/settings", "PATCH", { leadStages: before.leadStages }, 409);
      assert.match(refusal.error, /Move existing leads/);
      assert.equal((await request(owner, `/leads/${lead.id}`)).stage, stage);
      await request(owner, `/leads/${lead.id}`, "PATCH", { stage: before.leadStages[0] });
      await request(owner, "/settings", "PATCH", { leadStages: before.leadStages });
      await request(sales, "/leads", "POST", leadInput, 409);
      const unchangedCount = (await database.query("SELECT count(*)::int AS n FROM leads WHERE stage=$1", [stage])).rows[0].n;
      assert.equal(unchangedCount, 0);
      await request(owner, "/settings", "PATCH", { leadStages: [...before.leadStages, stage] });
      const race = await Promise.all([
        fetch(base + "/settings", { method: "PATCH", headers: { "Content-Type": "application/json", Cookie: owner.cookie, "x-csrf-token": owner.csrf }, body: JSON.stringify({ leadStages: before.leadStages }) }),
        fetch(base + "/leads", { method: "POST", headers: { "Content-Type": "application/json", Cookie: sales.cookie, "x-csrf-token": sales.csrf }, body: JSON.stringify(leadInput) }),
      ]);
      const outcomes = race.map(response => response.status);
      assert.ok((outcomes[0] === 200 && outcomes[1] === 409) || (outcomes[0] === 409 && outcomes[1] === 201), `Stage race must serialize safely: ${outcomes}`);
      const remaining = (await database.query("SELECT id FROM leads WHERE stage=$1", [stage])).rows;
      const configured = (await request(owner, "/settings")).leadStages;
      assert.ok(remaining.length === 0 || configured.includes(stage), "Every remaining lead has a board column");
      for (const row of remaining) await request(owner, `/leads/${row.id}`, "PATCH", { stage: before.leadStages[0] });
      await request(owner, "/settings", "PATCH", { leadStages: before.leadStages });
      assert.ok((await database.query("SELECT count(*)::int AS n FROM audit_events WHERE action='settings.pipeline_stages_updated' AND actor_user_id=(SELECT id FROM users WHERE email='owner@release.test')")).rows[0].n >= 4);
    });
    await run("proposal quantities and competing edits preserve the opened version and actor audit", async () => {
      const input = { customerId: customer.id, customerName: customer.name, projectLocation: "Synthetic concurrency fixture", flooringType: "Tile", roomList: [], totalSqFt: 100, scopeOfWork: "Proposal edit fixture", estimatedPrice: 800, expectedTimeline: "After approval", materialAssumptions: "Fixture", exclusions: "None", warrantyNote: "Fixture", status: "Draft", depositType: "none", depositValue: 0 };
      const firstLine = { id: randomUUID(), name: "Fictional line", unit: "box", quantity: 1, unitPrice: 80 };
      const originalCount = (await database.query("SELECT count(*)::int AS n FROM proposals")).rows[0].n;
      for (const quantity of [0, -1, null, "2"]) await request(sales, "/proposals", "POST", { ...input, lineItems: [{ ...firstLine, quantity }] }, 400);
      assert.equal((await database.query("SELECT count(*)::int AS n FROM proposals")).rows[0].n, originalCount);
      const proposal = await request(sales, "/proposals", "POST", { ...input, lineItems: [firstLine] }, 201);
      const route = `/proposals/${proposal.id}`;
      const queueCount = async () => (await database.query("SELECT count(*)::int AS n FROM quickbooks_sync_jobs WHERE local_id=$1", [proposal.id])).rows[0].n;
      const initialQueue = await queueCount();
      await request(owner, route, "PATCH", { revision: undefined, status: "Sent" }, 428);
      for (const quantity of [0, -1, null, "2"]) await request(owner, route, "PATCH", { revision: proposal.revision, lineItems: [{ ...firstLine, quantity }] }, 400);
      assert.equal(await queueCount(), initialQueue);
      const winner = await request(sales, route, "PATCH", { revision: proposal.revision, lineItems: [{ ...firstLine, quantity: 2 }], status: "Sent" });
      const addedLine = { ...firstLine, id: randomUUID(), name: "Additional fictional line", unitPrice: 50 };
      await request(owner, route, "PATCH", { revision: proposal.revision, lineItems: [firstLine, addedLine], status: "Expired" }, 409);
      const kept = (await request(owner, "/proposals")).find(row => row.id === proposal.id);
      assert.equal(kept.status, "Sent"); assert.equal(kept.lineItems[0].quantity, 2); assert.equal(kept.revision, winner.revision);
      assert.equal(await queueCount(), initialQueue + 1);
      const merged = await request(owner, route, "PATCH", { revision: kept.revision, lineItems: [...kept.lineItems, addedLine] });
      assert.equal(merged.lineItems.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0), 210);
      const race = await Promise.all([[sales, "Sales reviewed terms"], [owner, "Owner reviewed terms"]].map(async ([session, paymentTerms]) => {
        const response = await fetch(base + route, { method: "PATCH", headers: { "Content-Type": "application/json", Cookie: session.cookie, "x-csrf-token": session.csrf }, body: JSON.stringify({ revision: merged.revision, paymentTerms }) });
        return { status: response.status, body: await response.json() };
      }));
      assert.deepEqual(race.map(row => row.status).sort(), [200, 409]);
      const final = (await request(owner, "/proposals")).find(row => row.id === proposal.id);
      assert.equal(final.paymentTerms, race.find(row => row.status === 200).body.paymentTerms); assert.equal(final.revision, merged.revision + 1);
      assert.equal(await queueCount(), initialQueue + 3);
      const auditRows = (await database.query("SELECT actor_user_id,details FROM audit_events WHERE action='proposal.updated' AND entity_id=$1 ORDER BY (details->>'afterRevision')::int", [proposal.id])).rows;
      const ownerId = (await database.query("SELECT id FROM users WHERE email='owner@release.test'")).rows[0].id;
      assert.equal(auditRows.length, 3);
      assert.equal(auditRows[0].actor_user_id, "sales"); assert.equal(auditRows[0].details.beforeRevision, proposal.revision); assert.equal(auditRows[0].details.afterRevision, winner.revision);
      assert.deepEqual(auditRows[0].details.changes.lineItems, { before: [firstLine], after: [{ ...firstLine, quantity: 2 }] });
      assert.equal(auditRows[1].actor_user_id, ownerId); assert.equal(auditRows[1].details.afterRevision, merged.revision);
      assert.equal(auditRows[2].actor_user_id, final.paymentTerms === "Sales reviewed terms" ? "sales" : ownerId);
      assert.equal(auditRows[2].details.changes.paymentTerms.after, final.paymentTerms);
      // A database-side audit failure must roll back the row update in the same
      // transaction; the isolated database is discarded by this harness.
      await database.query("CREATE FUNCTION reject_proposal_edit_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='proposal.updated' THEN RAISE EXCEPTION 'Synthetic proposal audit interruption'; END IF; RETURN NEW; END $$");
      await database.query("CREATE TRIGGER reject_proposal_edit_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION reject_proposal_edit_audit()");
      try { await request(owner, route, "PATCH", { revision: final.revision, paymentTerms: "Must roll back" }, 500); }
      finally { await database.query("DROP TRIGGER reject_proposal_edit_audit ON audit_events"); await database.query("DROP FUNCTION reject_proposal_edit_audit()"); }
      const rolledBack = (await request(owner, "/proposals")).find(row => row.id === proposal.id);
      assert.equal(rolledBack.revision, final.revision); assert.equal(rolledBack.paymentTerms, final.paymentTerms); assert.equal(await queueCount(), initialQueue + 3);
    });
    await run("proposal deposits validate complete terms without inventing payments", async () => {
      const input = { customerId: customer.id, customerName: customer.name, projectLocation: "Synthetic proposal location", flooringType: "Tile", roomList: [], totalSqFt: 100, scopeOfWork: "Deposit validation fixture", estimatedPrice: 1000, expectedTimeline: "After approval", materialAssumptions: "Fixture stock", exclusions: "None", warrantyNote: "Fixture terms", status: "Draft", depositType: "none", depositValue: 0 };
      const invalidTerms = [
        { depositType: "amount", depositValue: -1 },
        { depositType: "percent", depositValue: -1 },
        { depositType: "percent", depositValue: 101 },
        { depositType: "amount", depositValue: 1001 },
        { depositType: "amount", depositValue: Number.NaN },
        { depositType: "percent", depositValue: "NaN" },
      ];
      const countBefore = (await database.query("SELECT count(*)::int AS n FROM proposals")).rows[0].n;
      for (const terms of invalidTerms) await request(sales, "/proposals", "POST", { ...input, ...terms }, 400);
      assert.equal((await database.query("SELECT count(*)::int AS n FROM proposals")).rows[0].n, countBefore);
      const proposal = await request(sales, "/proposals", "POST", input, 201);
      for (const terms of invalidTerms) {
        await request(sales, `/proposals/${proposal.id}`, "PATCH", { ...terms, revision: proposal.revision }, 400);
        const persisted = (await request(sales, "/proposals")).find(row => row.id === proposal.id);
        assert.equal(persisted.revision, proposal.revision); assert.equal(persisted.depositType, "none"); assert.equal(persisted.depositValue, 0); assert.equal(persisted.estimatedPrice, 1000);
      }
      const invoicesBeforeTerms = (await database.query("SELECT count(*)::int AS n FROM invoices")).rows[0].n;
      const valid = await request(sales, `/proposals/${proposal.id}`, "PATCH", { revision: proposal.revision, depositType: "percent", depositValue: 20 });
      assert.equal(valid.depositType, "percent"); assert.equal(valid.depositValue, 20);
      assert.equal((await database.query("SELECT count(*)::int AS n FROM invoices")).rows[0].n, invoicesBeforeTerms);
      await request(sales, `/proposals/${proposal.id}`, "PATCH", { revision: valid.revision, status: "Accepted" });
      const conversion = await request(sales, `/proposals/${proposal.id}/convert`, "POST", {});
      assert.deepEqual(conversion.invoice, { id: conversion.invoice.id, financialAccess: "restricted" });
      const convertedInvoice = (await request(owner, "/invoices")).find(row => row.id === conversion.invoice.id);
      assert.equal(convertedInvoice.total, 1000); assert.equal(convertedInvoice.depositAmount, 0); assert.equal(convertedInvoice.paidAmount, 0); assert.equal(convertedInvoice.balanceAmount, 1000);
      const fixed = await request(sales, "/proposals", "POST", { ...input, depositType: "amount", depositValue: 200 }, 201);
      await request(sales, `/proposals/${fixed.id}`, "PATCH", { revision: fixed.revision, estimatedPrice: 199 }, 400);
      const fixedReloaded = (await request(sales, "/proposals")).find(row => row.id === fixed.id);
      assert.equal(fixedReloaded.estimatedPrice, 1000); assert.equal(fixedReloaded.depositValue, 200); assert.equal(fixedReloaded.revision, fixed.revision);
    });
    await run("draft save/reload and concurrent conversion produce one exact priced job", async () => {
      const inputs = { customerName: customer.name, customerId: customer.id, city: "Knoxville", flooringType: "Tile", rooms: [{ id: "room-1", name: "Room", length: 10, width: 10 }], wastePercent: 10, laborRate: 5, laborOverrideReason: "Reviewed release fixture rate", targetMarginPercent: 25, lines: [{ productId: "area-product", name: "Fixture flooring", sku: "", unit: "sqft", cost: 2, price: 4, coveragePerUnit: 1, orderMultiple: 1, minimumOrderQty: 0 }], allowances: [{ id: "prep", name: "Prep", cost: 30 }], notes: "Synthetic test", policyVersion: 1, productivitySqFtPerHour: 25 };
      const id = randomUUID(); draft = await request(sales, "/estimate-drafts", "POST", { id, title: "Reviewed test estimate", inputs }, 201);
      assert.equal(draft.snapshot.valid, true); assert.equal(draft.snapshot.totalCost, 750); assert.equal(draft.snapshot.sellingPrice, 1000); assert.equal(draft.snapshot.lines[0].quantity, 110);
      assert.deepEqual((await request(sales, `/estimate-drafts/${id}`)).snapshot, draft.snapshot);
      const conversions = await Promise.all([request(sales, `/estimate-drafts/${id}/convert`, "POST", { revision: draft.revision, target: "job" }), request(sales, `/estimate-drafts/${id}/convert`, "POST", { revision: draft.revision, target: "job" })]);
      jobId = conversions[0].jobId; assert.equal(jobId, conversions[1].jobId);
      const salesJob = await request(sales, `/jobs/${jobId}`);
      assert.equal(salesJob.estRevenue, 1000); assert.equal(salesJob.estLaborHours, 4);
      assert.equal(salesJob.financialAccess, "restricted"); assert.equal(salesJob.laborEstimate, null); assert.equal(salesJob.materialEstimate, null);
      // This account owns its draft but has no salesperson mapping. The Owner
      // verifies persisted job arithmetic without granting unrelated finance.
      const job = await request(owner, `/jobs/${jobId}`); assert.equal(job.laborEstimate, 500); assert.equal(job.materialEstimate, 250);
      await request(sales, `/estimate-drafts/${id}/convert`, "POST", { revision: draft.revision, target: "proposal" }, 409);
    });
    await run("explicit draft discard checks ownership and revision, rolls back on audit failure and prevents autosave resurrection", async () => {
      const input = { id: randomUUID(), title: "Fictional discard fixture", inputs: draft.inputs };
      const saved = await request(sales, "/estimate-drafts", "POST", input, 201);
      const route = `/estimate-drafts/${saved.id}`;
      await request(owner, route, "DELETE", { revision: saved.revision }, 404);
      await request(installer, route, "DELETE", { revision: saved.revision }, 403);
      await request(sales, route, "DELETE", {}, 428);
      await request(sales, route, "DELETE", { revision: null }, 409);
      const newer = await request(sales, route, "PATCH", { revision: saved.revision, title: "Newer saved estimate" });
      await request(sales, route, "DELETE", { revision: saved.revision }, 409);
      assert.equal((await request(sales, route)).title, newer.title);
      await database.query("CREATE FUNCTION reject_discard_fixture() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='estimate.discarded' THEN RAISE EXCEPTION 'Synthetic discard audit failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER reject_discard_fixture BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION reject_discard_fixture()");
      try {
        await request(sales, route, "DELETE", { revision: newer.revision }, 500);
        assert.equal((await request(sales, route)).revision, newer.revision);
        assert.equal((await database.query("SELECT count(*)::int AS n FROM audit_events WHERE id=$1", [`estimate-discard:${saved.id}`])).rows[0].n, 0);
      } finally { await database.query("DROP TRIGGER reject_discard_fixture ON audit_events; DROP FUNCTION reject_discard_fixture()"); }
      await request(sales, route, "DELETE", { revision: newer.revision }, 204);
      await request(sales, route, "DELETE", { revision: newer.revision }, 204);
      assert.ok(!(await request(sales, "/estimate-drafts")).some(row => row.id === saved.id));
      assert.equal((await database.query("SELECT count(*)::int AS n FROM estimate_drafts WHERE id=$1", [saved.id])).rows[0].n, 0);
      const audit = (await database.query("SELECT actor_user_id,details FROM audit_events WHERE id=$1", [`estimate-discard:${saved.id}`])).rows;
      assert.equal(audit.length, 1); assert.equal(audit[0].actor_user_id, "sales"); assert.equal(audit[0].details.revision, newer.revision);
      await request(sales, "/estimate-drafts", "POST", input, 410);
      await request(sales, `/estimate-drafts/${draft.id}`, "DELETE", { revision: draft.revision }, 409);
      assert.equal((await request(sales, `/estimate-drafts/${draft.id}`)).state, "Converted");
      assert.ok(await request(sales, `/jobs/${jobId}`));

      const racing = { ...input, id: randomUUID() };
      const raw = async (method, path, body) => {
        const response = await fetch(base + path, { method, headers: { "Content-Type": "application/json", Cookie: sales.cookie, "x-csrf-token": sales.csrf }, body: JSON.stringify(body) });
        return { status: response.status, body: response.status === 204 ? null : await response.json() };
      };
      const race = await Promise.all([raw("POST", "/estimate-drafts", racing), raw("DELETE", `/estimate-drafts/${racing.id}`, { revision: null })]);
      assert.ok((race[0].status === 410 && race[1].status === 204) || (race[0].status === 201 && race[1].status === 409), JSON.stringify(race));
      if (race[0].status === 201) await request(sales, `/estimate-drafts/${racing.id}`, "DELETE", { revision: race[0].body.revision }, 204);
      await request(sales, "/estimate-drafts", "POST", racing, 410);
      assert.equal((await database.query("SELECT count(*)::int AS n FROM estimate_drafts WHERE id=$1", [racing.id])).rows[0].n, 0);
      const editing = await request(sales, "/estimate-drafts", "POST", { ...input, id: randomUUID() }, 201);
      const editRace = await Promise.all([raw("PATCH", `/estimate-drafts/${editing.id}`, { revision: editing.revision, title: "Concurrent retained change" }), raw("DELETE", `/estimate-drafts/${editing.id}`, { revision: editing.revision })]);
      assert.ok((editRace[0].status === 200 && editRace[1].status === 409) || (editRace[0].status === 404 && editRace[1].status === 204), JSON.stringify(editRace));
      if (editRace[0].status === 200) {
        assert.equal((await request(sales, `/estimate-drafts/${editing.id}`)).title, "Concurrent retained change");
        await request(sales, `/estimate-drafts/${editing.id}`, "DELETE", { revision: editRace[0].body.revision }, 204);
      }
    });
    await run("concurrent accepted-quote conversion preserves total and does not invent a paid deposit", async () => {
      const quoteInputs = { ...draft.inputs, lines: draft.inputs.lines.map((line) => ({ ...line, sku: "FIXTURE-AREA" })) };
      const quoteDraft = await request(sales, "/estimate-drafts", "POST", { title: "Quote path", inputs: quoteInputs }, 201);
      const converted = await request(sales, `/estimate-drafts/${quoteDraft.id}/convert`, "POST", { revision: quoteDraft.revision, target: "proposal" });
      const quote = (await request(sales, "/proposals")).find(row => row.id === converted.proposalId);
      assert.equal(quote.lineItems.reduce((cents, line) => cents + Math.round(line.lineTotal * 100), 0), 100000);
      await request(null, `/public/quotes/${quote.shareToken}`, "GET", undefined, 404);
      await request(sales, `/proposals/${quote.id}`, "PATCH", { revision: quote.revision, status: "Sent" });
      const publicQuote = await request(null, `/public/quotes/${quote.shareToken}`);
      assert.equal(publicQuote.lineItems.reduce((cents, line) => cents + Math.round(line.lineTotal * 100), 0), Math.round(publicQuote.estimatedPrice * 100));
      assert.equal("estimateSnapshot" in publicQuote, false);
      assert.ok(publicQuote.lineItems.every(line => !("cost" in line) && !("productId" in line)));
      await request(sales, `/proposals/${converted.proposalId}`, "PATCH", { status: "Accepted", depositType: "percent", depositValue: 25 });
      const result = await Promise.all([request(sales, `/proposals/${converted.proposalId}/convert`, "POST", {}), request(sales, `/proposals/${converted.proposalId}/convert`, "POST", {})]);
      assert.equal(result[0].job.id, result[1].job.id); assert.equal(result[0].invoice.id, result[1].invoice.id);
      for (const response of result) assert.deepEqual(response.invoice, { id: response.invoice.id, financialAccess: "restricted" });
      const invoice = (await request(owner, "/invoices")).find(row => row.id === result[0].invoice.id);
      assert.equal(invoice.total, 1000); assert.equal(invoice.paidAmount, 0); assert.equal(invoice.depositAmount, 0); assert.equal(invoice.balanceAmount, 1000);
      assert.deepEqual(invoice.lineItems.map((line) => line.description), quote.lineItems.map((line) => `${line.name} (${line.unit})`));
      assert.deepEqual(invoice.lineItems.map((line) => line.quantity), quote.lineItems.map((line) => line.quantity));
      assert.deepEqual(invoice.lineItems.map((line) => line.unitPrice), quote.lineItems.map((line) => line.unitPrice));
      assert.equal(invoice.lineItems[0].productId, "area-product");
      assert.equal(invoice.lineItems[0].sku, "FIXTURE-AREA");
      assert.equal(invoice.lineItems[1].productId, undefined);
      assert.equal(invoice.lineItems.reduce((cents, line) => cents + Math.round(line.quantity * line.unitPrice * 100), 0), 100000);
      const legacyEditLines = invoice.lineItems.map(({ productId, sku, ...line }) => line);
      const edited = await request(owner, `/invoices/${invoice.id}`, "PATCH", { lineItems: legacyEditLines, notes: "Reviewed invoice" });
      assert.deepEqual(edited.lineItems, invoice.lineItems);
      assert.equal(edited.total, 1000);
      assert.equal(edited.balanceAmount, 1000);
      assert.deepEqual((await request(owner, "/invoices")).find((row) => row.id === invoice.id).lineItems, invoice.lineItems);
    });
    await run("lead conversion is idempotent and retains contact/project facts", async () => {
      const lead = await request(sales, "/leads", "POST", { customerName: "Lead customer", phone: "555-0199", address: "1 Lead Way", city: "Knoxville", flooringInterest: "Tile", estimatedValue: 1200, estimatedSqft: 150, source: "Referral", stage: "New" }, 201);
      const result = await Promise.all([request(sales, `/leads/${lead.id}/convert`, "POST", { revision: lead.revision }), request(sales, `/leads/${lead.id}/convert`, "POST", { revision: lead.revision })]);
      assert.equal(result[0].id, result[1].id); assert.equal(result[0].phone, "555-0199"); assert.equal(result[0].address, "1 Lead Way"); assert.equal(result[0].estRevenue, 1200);
      assert.equal(result[0].financialAccess, "restricted"); assert.equal(result[0].actualRevenue, null);
      assert.equal((await request(owner, `/jobs/${result[0].id}`)).actualRevenue, 0);
    });
    await run("public accept and decline cannot overwrite each other's terminal response", async () => {
      for (const firstAction of ["accept", "decline"]) {
        const id = randomUUID(), token = randomUUID();
        await database.query("INSERT INTO proposals (id,customer_id,customer_name,flooring_type,status,estimated_price,share_token,created_at) VALUES ($1,$2,'Concurrent response','Tile','Sent',1000,$3,'2026-10-23')", [id, customer.id, token]);
        const blocker = await connect(connections[0]); let first, second;
        const respond = action => fetch(`${base}/public/quotes/${token}/${action}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ signature: "Reviewed Customer", revision: 1 }) });
        const waitForBlockedUpdates = async count => {
          let waiting = 0;
          for (let attempt = 0; attempt < 100; attempt++) {
            waiting = (await database.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%update%proposals%'")).rows[0].n;
            if (waiting >= count) break; await sleep(20);
          }
          assert.ok(waiting >= count, "Both response reads completed before their competing updates");
        };
        try {
          await blocker.query("BEGIN"); await blocker.query("SELECT id FROM proposals WHERE id=$1 FOR UPDATE", [id]);
          first = respond(firstAction); await waitForBlockedUpdates(1);
          second = respond(firstAction === "accept" ? "decline" : "accept"); await waitForBlockedUpdates(2);
          await blocker.query("COMMIT");
          assert.deepEqual((await Promise.all([first, second])).map(response => response.status), [200, 409]);
          const saved = (await database.query("SELECT status,signature,accepted_at,declined_at,revision FROM proposals WHERE id=$1", [id])).rows[0];
          assert.equal(saved.status, firstAction === "accept" ? "Accepted" : "Declined"); assert.equal(saved.revision, 2);
          assert.equal(saved.signature, firstAction === "accept" ? "Reviewed Customer" : "");
          assert.equal(firstAction === "accept" ? saved.declined_at : saved.accepted_at, null);
        } finally { await blocker.query("ROLLBACK"); await blocker.end(); await Promise.allSettled([first, second].filter(Boolean)); }
      }
    });
    await run("public responses require the terms revision actually displayed to the customer", async () => {
      const source = await request(sales, "/estimate-drafts", "POST", { inputs: draft.inputs }, 201);
      const converted = await request(sales, `/estimate-drafts/${source.id}/convert`, "POST", { revision: source.revision, target: "proposal" });
      const sent = await request(sales, `/proposals/${converted.proposalId}`, "PATCH", { status: "Sent" });
      const viewed = await request(null, `/public/quotes/${sent.shareToken}`);
      await request(sales, `/proposals/${sent.id}`, "PATCH", { revision: viewed.revision, paymentTerms: "Updated terms require review" });
      await request(null, `/public/quotes/${sent.shareToken}/accept`, "POST", { signature: "Retained Customer", revision: viewed.revision }, 409);
      await request(null, `/public/quotes/${sent.shareToken}/decline`, "POST", { revision: viewed.revision }, 409);
      await request(null, `/public/quotes/${sent.shareToken}/accept`, "POST", { signature: "Missing reviewed revision" }, 400);
      const current = await request(null, `/public/quotes/${sent.shareToken}`);
      assert.equal(current.status, "Viewed"); assert.equal(current.signature, ""); assert.equal(current.paymentTerms, "Updated terms require review");
      const accepted = await request(null, `/public/quotes/${sent.shareToken}/accept`, "POST", { signature: "Retained Customer", revision: current.revision });
      assert.equal(accepted.status, "Accepted"); assert.equal(accepted.signature, "Retained Customer");
    });
    await run("accepted quotes reuse the linked job and create one invoice on retry", async () => {
      const linkedId = randomUUID(), quoteId = randomUUID();
      await database.query("INSERT INTO jobs (id,job_number,customer_id,customer_name,flooring_type,status,material_status,priority_level,risk_level,created_at,updated_at) VALUES ($1,'LINKED-100',$2,$3,'Tile','Estimate Completed','Not Ordered','Low','Low','2026-10-23','2026-10-23')", [linkedId, customer.id, customer.name]);
      await database.query("INSERT INTO proposals (id,job_id,customer_id,customer_name,flooring_type,status,estimated_price,share_token,created_at,accepted_at) VALUES ($1,$2,$3,$4,'Tile','Accepted',300,$5,'2026-10-23','2026-10-24')", [quoteId, linkedId, customer.id, customer.name, randomUUID()]);
      const results = await Promise.all([request(sales, `/proposals/${quoteId}/convert`, "POST", {}), request(sales, `/proposals/${quoteId}/convert`, "POST", {})]);
      assert.ok(results.every((result) => result.job.id === linkedId && result.job.status === "Approved" && result.job.financialAccess === "restricted"));
      for (const result of results) assert.deepEqual(result.invoice, { id: result.invoice.id, financialAccess: "restricted" });
      assert.equal((await request(owner, "/invoices")).find(row => row.id === results[0].invoice.id).jobId, linkedId);
      assert.equal(results[0].invoice.id, results[1].invoice.id);
      assert.equal((await database.query("SELECT count(*)::int AS n FROM invoices WHERE job_id=$1", [linkedId])).rows[0].n, 1);
    });
    await run("job updates retain the author, survive retries and stay internal", async () => {
      const assignedTask=randomUUID();
      await database.query("INSERT INTO tasks (id,title,assignee_id,start_at,end_at,related_job_id,created_at,updated_at) VALUES ($1,'Explicit update assignment','installer','2026-10-23','2026-10-23',$2,'2026-10-23','2026-10-23')",[assignedTask,jobId]);
      const path = `/jobs/${jobId}/updates`;
      const data = { id: randomUUID(), message: "Bring extra transition strips." };
      const posted = await request(installer, path, "POST", data, 201);
      assert.equal(posted.authorName, "installer");
      assert.deepEqual(await request(installer, path, "POST", data), posted);
      await request(operations, path, "POST", data, 409);
      assert.deepEqual(await request(owner, path), [posted]);
      await request(null, path, "GET", undefined, 401);
      await database.query("DELETE FROM tasks WHERE id=$1",[assignedTask]);
    });
    await run("a flooring job reconciles from customer quote through purchase, installation, and invoice", async () => {
      const customer = await request(sales, "/customers", "POST", {
        name: "Internal flooring workflow", email: "workflow@release.test",
      }, 201);
      const product = await request(operations, "/products", "POST", {
        name: "Workflow vinyl", sku: "WF-VINYL-01", category: "Vinyl Plank", unit: "box",
        cost: 27, price: 75, coveragePerUnit: 20, coverageUnit: "sqft",
      }, 201);
      const estimate = await request(sales, "/estimate-drafts", "POST", {
        title: "Internal flooring workflow",
        inputs: {
          ...draft.inputs, customerId: customer.id, customerName: customer.name, flooringType: "Luxury Vinyl Plank (LVP)",
          wastePercent: 0, allowances: [],
          lines: [{ productId: product.id, name: product.name, sku: product.sku, unit: "box", cost: 27,
            price: 75, coveragePerUnit: 20, orderMultiple: 1, minimumOrderQty: 0 }],
        },
      }, 201);
      assert.equal(estimate.snapshot.lines[0].quantity, 5);
      const proposal = await request(sales, `/estimate-drafts/${estimate.id}/convert`, "POST", { revision: estimate.revision, target: "proposal" });
      const sent = await request(sales, `/proposals/${proposal.proposalId}`, "PATCH", { status: "Sent" });
      const quotePath = `/public/quotes/${sent.shareToken}`;
      const quote = await request(null, quotePath);
      assert.ok(quote.lineItems.every((line) => !("cost" in line)));
      const email = { to: "workflow@release.test", subject: "Flooring proposal", body: `Your quote is available at ${base}${quotePath}`, idempotencyKey: randomUUID() };
      const capturedEmail = await request(owner, "/communications/email", "POST", email, 201);
      assert.equal(capturedEmail.status, "captured");
      assert.equal((await request(owner, "/communications/email", "POST", email)).id, capturedEmail.id);
      const accepted = await request(null, `${quotePath}/accept`, "POST", { signature: "Synthetic Flooring Customer", revision: quote.revision });
      assert.equal(accepted.status, "Accepted");
      const { job, invoice: invoiceReference } = await request(sales, `/proposals/${sent.id}/convert`, "POST", {});
      assert.deepEqual(invoiceReference, { id: invoiceReference.id, financialAccess: "restricted" });
      const invoice = (await request(owner, "/invoices")).find(row => row.id === invoiceReference.id);
      const jobPath = `/jobs/${job.id}`;
      assert.equal(invoice.total, quote.estimatedPrice);
      assert.equal(invoice.balanceAmount, invoice.total);

      const warehouse = await request(operations, "/inventory/warehouses", "POST", { name: "Workflow receiving" }, 201);
      const bin = await request(operations, "/inventory/bins", "POST", { warehouseId: warehouse.id, code: "WF-A01" }, 201);
      await request(owner, "/inventory/supplier-crosswalk/approve", "POST", {
        effectiveOn: "2026-11-19", source: "Internal vendor agreement",
        rows: [{ productId: product.id, productSku: product.sku, supplier: "Workflow supply", supplierSku: "SUP-WF-01", unit: "box", unitCost: "48.25" }],
      }, 201);
      const rates = await request(operations, "/inventory/supplier-crosswalk?asOf=2026-11-20");
      const unitCost = rates.find((row) => row.productId === product.id && row.supplierSku === "SUP-WF-01").latestPrice.unitCost;
      const order = await request(operations, "/inventory/purchase-orders", "POST", {
        supplier: "Workflow supply", warehouseId: warehouse.id, jobId: job.id,
        expectedOn: "2026-12-03", idempotencyKey: randomUUID(),
        lines: [{ productId: product.id, quantity: 6, unitCost }],
      }, 201);
      assert.equal(order.jobId, job.id);
      assert.equal(order.expectedOn, "2026-12-03");
      const orderPath = `/inventory/purchase-orders/${order.id}`;
      const placed = await request(operations, orderPath, "PATCH", { revision: order.revision, status: "Ordered" });
      const warehouseGuidePath = `/work-guides/jobs/${job.id}?order=${order.id}`;
      assert.deepEqual((await request(operations, warehouseGuidePath)).warehouse.map(step => step.verified), [true, false, false, false]);
      await request(operations, `/work-guides/jobs/other-job?order=${order.id}`, "GET", undefined, 404);
      const lineId = placed.lines[0].id;
      const firstReceipt = { revision: placed.revision, idempotencyKey: randomUUID(), reference: "WF-1",
        lines: [{ lineId, quantity: 4, binId: bin.id }] };
      const partial = await request(operations, `${orderPath}/receive`, "POST", firstReceipt, 201);
      assert.equal(partial.order.status, "Partially received");
      assert.deepEqual((await request(operations, warehouseGuidePath)).warehouse.map(step => step.verified), [true, false, false, false]);
      assert.equal((await request(operations, `${orderPath}/receive`, "POST", firstReceipt, 201)).receipt.id, partial.receipt.id);
      const readiness = await request(operations, `${jobPath}/readiness?targetStage=Scheduled`);
      const shortage = [...readiness.blockers, ...readiness.warnings].find((warning) => warning.code === `material_shortage_${product.id}`);
      assert.match(shortage.message, /4 of 6 box received.*2 outstanding, expected 2026-12-03/);
      const revisedEta = await request(operations, orderPath, "PATCH", { revision: partial.order.revision, expectedOn: "2026-12-04" });
      assert.equal(revisedEta.expectedOn, "2026-12-04");
      const finalReceipt = await request(operations, `${orderPath}/receive`, "POST", {
        revision: revisedEta.revision, idempotencyKey: randomUUID(), reference: "WF-2",
        lines: [{ lineId, quantity: 2, binId: bin.id, unitCost: "57.25" }],
      }, 201);
      assert.equal(finalReceipt.order.status, "Received");
      assert.deepEqual((await request(operations, warehouseGuidePath)).warehouse.map(step => step.verified), [true, true, true, false]);
      const currentMaterialReadiness = (await request(operations, "/materials")).find(record => record.jobId === job.id);
      const currentReadinessJob = await request(operations, jobPath);
      await request(operations, `${jobPath}/material-readiness`, "POST", { expectedFingerprint: currentMaterialReadiness?.fingerprint ?? null, jobRevision: currentReadinessJob.revision, received: true, supplier: order.supplier }, 201);
      const reservation = await request(operations, "/inventory/reservations", "POST", {
        productId: product.id, warehouseId: warehouse.id, jobId: job.id, quantity: 5, idempotencyKey: randomUUID(),
      }, 201);

      const crew = await request(operations, "/crews", "POST", {
        name: "Internal flooring crew", timezone: "America/New_York", size: 2, dailyCapacityHours: 8, workingDays: [1, 2, 3, 4, 5],
      }, 201);
      const booking = await request(operations, "/bookings", "POST", {
        jobId: job.id, crewId: crew.id, startAt: "2026-12-07T09:00:00-05:00", endAt: "2026-12-07T11:00:00-05:00", plannedLaborHours: 4,
      }, 201);
      const moved = await request(operations, `/bookings/${booking.id}`, "PATCH", {
        revision: booking.revision, startAt: "2026-12-08T09:00:00-05:00", endAt: "2026-12-08T11:00:00-05:00",
      });
      assert.equal(moved.taskId, booking.taskId);
      await database.query("UPDATE tasks SET assignee_id='installer' WHERE id=$1", [booking.taskId]);
      const installerGuide = await request(installer, `/work-guides/jobs/${job.id}`);
      assert.equal(installerGuide.tasks[0].id, booking.taskId);
      assert.deepEqual(installerGuide.bookings.map(item => item.id), [booking.id]);
      assert.equal(installerGuide.installation.find(item => item.key === "time").verified, false);
      await request(operations, `${jobPath}/labor`, "POST", { date: "2026-12-08", crew: crew.name, crewId: crew.id, bookingId: booking.id, hours: 1.5, notes: "Actual fixture performed work" }, 201);
      assert.equal((await request(installer, `/work-guides/jobs/${job.id}`)).installation.find(item => item.key === "time").verified, true);
      assert.doesNotMatch(JSON.stringify(await request(installer, `/work-guides/jobs/${job.id}`)), /hourlyCost|workerExternalId|actualLaborCost|estRevenue|shareToken/);
      const sms = await request(owner, "/communications/sms", "POST", {
        to: "+15005550006", body: "Your synthetic installation booking was updated.", idempotencyKey: randomUUID(),
      }, 201);
      assert.equal(sms.status, "captured");
      const currentJob = await request(operations, jobPath);
      const scheduled = await request(operations, `${jobPath}/transition`, "POST", { revision: currentJob.revision, targetStage: "Scheduled" });
      assert.equal(scheduled.status, "Scheduled");

      await request(operations, `/inventory/reservations/${reservation.id}`, "PATCH", {
        revision: reservation.revision, status: "Consumed", binId: bin.id, labelCode: "SUP-WF-01",
      });
      const issue = (await request(operations, `/inventory/movements?productId=${product.id}`)).find((move) => move.kind === "consume");
      await request(operations, "/inventory/movements", "POST", {
        jobId: job.id, productId: product.id, warehouseId: warehouse.id, binId: bin.id, returnOfMovementId: issue.id,
        kind: "return", quantity: 1, reason: "Usable box returned after installation", idempotencyKey: randomUUID(),
      }, 201);
      const usage = await request(operations, `${jobPath}/material-usage`);
      assert.equal(usage.reduce((sum, item) => sum + item.quantity, 0), 4);
      assert.equal(usage.reduce((sum, item) => sum + item.cost, 0), 193);
      const operationalJob = await request(operations, jobPath);
      assert.equal(operationalJob.financialAccess, "restricted"); assert.equal(operationalJob.trackedMaterialCost, null); assert.equal(operationalJob.actualMaterialCost, null);
      const jobCosting = await request(owner, jobPath);
      assert.equal(jobCosting.trackedMaterialCost, 193);
      assert.equal(jobCosting.actualMaterialCost, 0);
      const jobInList = (await request(owner, "/jobs")).find((entry) => entry.id === job.id);
      assert.equal(jobInList.trackedMaterialCost, 193);
      const stock = (await request(operations, "/inventory/summary")).find((entry) => entry.productId === product.id);
      assert.equal(stock.onHand, 2);
      assert.equal(stock.reserved, 0);

      const portalPath = `/public/jobs/${job.shareToken}`;
      assert.ok(!(await request(null, portalPath)).invoices.some((entry) => entry.id === invoice.id));
      await request(owner, `/invoices/${invoice.id}`, "PATCH", { status: "Sent" });
      const publicInvoice = (await request(null, portalPath)).invoices.find((entry) => entry.id === invoice.id);
      assert.equal(publicInvoice.total, invoice.total);
      assert.equal(publicInvoice.balanceAmount, invoice.total);
      const reviews = (await request(owner, "/quickbooks/queue")).filter((entry) => entry.entityType === "invoice" && entry.localId === invoice.id);
      assert.ok(reviews.length > 0 && reviews.every((entry) => entry.status === "pending_approval"));
      const cancelled = await request(operations, `/bookings/${booking.id}`, "PATCH", { revision: moved.revision, status: "Cancelled" });
      assert.equal(cancelled.status, "Cancelled");
      assert.equal(cancelled.taskId, booking.taskId);
      await request(installer, `/work-guides/jobs/${job.id}`, "GET", undefined, 404);
      await request(operations, `/crews/${crew.id}`, "PATCH", { revision: crew.revision, active: false });
    });
    await run("partial staged picks remain company stock and preserve Daniel's 50-box cost reconciliation", async () => {
      const job = await request(owner, "/jobs", "POST", {
        customerName: "Staging validation", phone: "", email: "", address: "", city: "Knoxville",
        flooringType: "Carpet", rooms: [], squareFootage: 1200, crewAssigned: "", materialStatus: "Not Ordered",
        laborEstimate: 0, materialEstimate: 0, estRevenue: 0, estGrossProfit: 0, grossMarginPct: 0,
        notes: "", priorityLevel: "Low", riskLevel: "Low", status: "New Lead",
      }, 201);
      const product = await request(operations, "/products", "POST", {
        name: "Internal staging boxes", sku: "STAGING-50", category: "Vinyl Plank", unit: "box", cost: 60, price: 75,
      }, 201);
      const office = await request(operations, "/inventory/warehouses", "POST", { name: "Staging test warehouse" }, 201);
      const truck = await request(operations, "/inventory/warehouses", "POST", { name: "Staging test truck" }, 201);
      const receiving = await request(operations, "/inventory/bins", "POST", { warehouseId: office.id, code: "RACK-02-BIN-03" }, 201);
      const staging = await request(operations, "/inventory/bins", "POST", { warehouseId: office.id, code: "ORDER-STAGE" }, 201);
      const truckBin = await request(operations, "/inventory/bins", "POST", { warehouseId: truck.id, code: "TRUCK-01" }, 201);
      const purchasing = "/inventory/purchase-orders";
      const po = await request(operations, purchasing, "POST", {
        jobId: job.id, supplier: "Staging supply", warehouseId: office.id,
        lines: [{ productId: product.id, quantity: 50, unitCost: "48.00" }],
      }, 201);
      const poRoute = `${purchasing}/${po.id}`;
      const placed = await request(operations, poRoute, "PATCH", { revision: po.revision, status: "Ordered" });
      await request(operations, `${poRoute}/receive`, "POST", {
        revision: placed.revision, idempotencyKey: randomUUID(),
        lines: [{ lineId: placed.lines[0].id, quantity: 50, binId: receiving.id }],
      }, 201);
      const reservation = await request(operations, "/inventory/reservations", "POST", {
        productId: product.id, warehouseId: office.id, jobId: job.id, quantity: 30, idempotencyKey: randomUUID(),
      }, 201);
      const summary = async () => (await request(operations, "/inventory/summary")).find((row) => row.productId === product.id);
      assert.deepEqual([ (await summary()).onHand, (await summary()).reserved, (await summary()).available ], [50, 30, 20]);
      const stageRoute = `/inventory/reservations/${reservation.id}/stage`;
      const firstPick = {
        revision: reservation.revision, quantity: 10, sourceBinId: receiving.id,
        destinationWarehouseId: truck.id, destinationBinId: truckBin.id,
        labelCode: product.sku, idempotencyKey: randomUUID(),
      };
      await request(operations, stageRoute, "POST", { ...firstPick, labelCode: "WRONG-ITEM" }, 409);
      const picked = await request(operations, stageRoute, "POST", firstPick, 201);
      assert.equal(picked.source.quantity, 20);
      assert.equal(picked.staged.stagedBinId, truckBin.id);
      assert.equal((await request(operations, stageRoute, "POST", firstPick, 201)).staged.id, picked.staged.id);
      const staged = await request(operations, stageRoute, "POST", {
        ...firstPick, revision: picked.source.revision, quantity: 20,
        destinationWarehouseId: office.id, destinationBinId: staging.id, idempotencyKey: randomUUID(),
      }, 201);
      assert.equal(staged.source.status, "Released");
      assert.equal(staged.staged.stagedBinId, staging.id);
      const jobReservations = await request(operations, `/inventory/reservations?jobId=${job.id}`);
      assert.deepEqual(jobReservations.filter((row) => row.status === "Active").map((row) => row.id).sort(), [picked.staged.id, staged.staged.id].sort());
      const stagedStock = await summary();
      assert.deepEqual([stagedStock.onHand, stagedStock.reserved, stagedStock.available], [50, 30, 20]);
      assert.equal(stagedStock.stockValue, 2400);
      assert.equal(stagedStock.valueEstimated, false);
      assert.deepEqual(await request(operations, `/jobs/${job.id}/material-usage`), []);
      const moves = "/inventory/movements";
      await request(operations, moves, "POST", {
        productId: product.id, warehouseId: office.id, binId: staging.id, quantity: 1, kind: "consume",
        jobId: job.id, reason: "Unreserved pick should leave staged stock alone", idempotencyKey: randomUUID(),
      }, 409);
      for (const pick of [picked.staged, staged.staged]) {
        await request(operations, `/inventory/reservations/${pick.id}`, "PATCH", {
          revision: pick.revision, status: "Consumed", labelCode: product.sku,
        });
      }
      assert.equal((await summary()).onHand, 20);
      assert.equal((await request(operations, `/jobs/${job.id}`)).trackedMaterialCost, null);
      assert.equal((await request(owner, `/jobs/${job.id}`)).trackedMaterialCost, 1440);
      const truckIssue = (await request(operations, `${moves}?productId=${product.id}`)).find((row) => row.kind === "consume" && row.warehouseId === truck.id);
      await request(operations, moves, "POST", {
        productId: product.id, warehouseId: office.id, binId: receiving.id, quantity: 2, kind: "return",
        jobId: job.id, returnOfMovementId: truckIssue.id, reason: "Two unused boxes", idempotencyKey: randomUUID(),
      }, 201);
      assert.equal((await summary()).onHand, 22);
      assert.equal((await summary()).stockValue, 1056);
      assert.equal((await request(operations, `/jobs/${job.id}`)).trackedMaterialCost, null);
      assert.equal((await request(owner, `/jobs/${job.id}`)).trackedMaterialCost, 1344);
      const stocked = (await request(operations, "/products")).find((item) => item.id === product.id);
      const skuChange = await request(operations, `/products/${stocked.id}`, "PATCH", {
        revision: stocked.revision, sku: "STAGING-50-RELABELED",
      }, 409);
      assert.match(skuChange.error, /Keep this SKU/);
    });
    await run("draft invoices stay private until issued", async () => {
      const publicPath = "/public/jobs/preserve-share-token";
      const existing = await request(null, publicPath);
      const draft = await request(owner, "/invoices", "POST", {
        jobId: "legacy-job", customerName: "Same name", status: "Draft",
        lineItems: [{ id: randomUUID(), description: "Draft material line", category: "Materials", quantity: 3, unitPrice: 48 }],
      }, 201);
      const beforeSend = await request(null, publicPath);
      assert.deepEqual(beforeSend.invoices, existing.invoices);
      assert.deepEqual(beforeSend.balance, existing.balance);
      await request(owner, `/invoices/${draft.id}`, "PATCH", { status: "Sent" });
      const afterSend = await request(null, publicPath);
      assert.equal(afterSend.invoices.find((invoice) => invoice.id === draft.id)?.lineItems[0]?.description, "Draft material line");
    });
    await run("crew overlap and stale booking writes are rejected under concurrency", async () => {
      const crew = await request(operations, "/crews", "POST", { name: "Test crew", timezone: "America/New_York", size: 2, dailyCapacityHours: 4, workingDays: [1, 2, 3, 4, 5] }, 201);
      const booking = { crewId: crew.id, jobId, startAt: "2026-10-26T09:00:00-04:00", endAt: "2026-10-26T11:00:00-04:00", plannedLaborHours: 4 };
      const attempts = await Promise.all([fetch(base + "/bookings", { method: "POST", headers: { "Content-Type": "application/json", Cookie: operations.cookie, "x-csrf-token": operations.csrf }, body: JSON.stringify(booking) }), fetch(base + "/bookings", { method: "POST", headers: { "Content-Type": "application/json", Cookie: operations.cookie, "x-csrf-token": operations.csrf }, body: JSON.stringify(booking) })]);
      assert.deepEqual(attempts.map(response => response.status).sort(), [201, 409]);
      const saved = await attempts.find(response => response.status === 201).json();
      assert.ok(saved.taskId); const task = (await database.query("SELECT booking_id FROM tasks WHERE id=$1", [saved.taskId])).rows[0]; assert.equal(task.booking_id, saved.id);
      await request(operations, `/bookings/${saved.id}`, "PATCH", { revision: saved.revision, notes: "Confirmed notes" });
      await request(operations, `/bookings/${saved.id}`, "PATCH", { revision: saved.revision, notes: "Stale edit" }, 409);
      await request(operations, "/bookings", "POST", { ...booking, startAt: "2026-10-26T12:00:00-04:00", endAt: "2026-10-26T15:00:00-04:00", plannedLaborHours: 6 }, 409);
      const state = (await request(operations, "/bookings")).find(row => row.id === saved.id); assert.equal(state.calendarSyncStatus, "pending");
    });
    await run("inventory reservations cannot oversell and consumption retries cannot double charge stock", async () => {
      const reserve = quantity => fetch(base + "/inventory/reservations", { method: "POST", headers: { "Content-Type": "application/json", Cookie: operations.cookie, "x-csrf-token": operations.csrf }, body: JSON.stringify({ productId: "box-product", jobId, quantity, idempotencyKey: randomUUID() }) });
      const attempts = await Promise.all([reserve(8), reserve(8)]); assert.deepEqual(attempts.map(response => response.status).sort(), [201, 409]);
      const reservation = await attempts.find(response => response.status === 201).json();
      const consumed = await Promise.all([request(operations, `/inventory/reservations/${reservation.id}`, "PATCH", { revision: reservation.revision, status: "Consumed" }), request(operations, `/inventory/reservations/${reservation.id}`, "PATCH", { revision: reservation.revision, status: "Consumed" })]);
      assert.equal(consumed[0].id, consumed[1].id);
      assert.equal((await database.query("SELECT quantity_on_hand FROM products WHERE id='box-product'")).rows[0].quantity_on_hand, 4.5);
      assert.equal((await database.query("SELECT count(*)::int AS n FROM material_usage WHERE product_id='box-product'")).rows[0].n, 1);
      const usage = await request(operations, `/jobs/${jobId}/material-usage`); assert.equal(usage[0].quantity, 8); assert.equal(usage[0].cost, 80);
      const receipt = { productId: "box-product", kind: "receipt", quantity: 2, reason: "Test delivery", idempotencyKey: randomUUID() };
      await Promise.all([request(operations, "/inventory/movements", "POST", receipt, 201), request(operations, "/inventory/movements", "POST", receipt, 201)]);
      assert.equal((await database.query("SELECT quantity_on_hand FROM products WHERE id='box-product'")).rows[0].quantity_on_hand, 6.5);
      const rows = (await database.query("SELECT p.id,p.quantity_on_hand,sum(m.quantity) AS ledger FROM products p JOIN inventory_movements m ON m.product_id=p.id GROUP BY p.id")).rows;
      for (const row of rows) assert.equal(row.quantity_on_hand, Number(row.ledger));
      const conflictKey = randomUUID();
      const keyCollision = await Promise.all(["area-product", "box-product"].map(productId => fetch(base + "/inventory/movements", { method: "POST", headers: { "Content-Type": "application/json", Cookie: operations.cookie, "x-csrf-token": operations.csrf }, body: JSON.stringify({ productId, kind: "receipt", quantity: 1, reason: "Concurrent request key", idempotencyKey: conflictKey }) })));
      assert.deepEqual(keyCollision.map(response => response.status).sort(), [201, 409]);
      assert.equal((await database.query("SELECT count(*)::int AS n FROM inventory_movements WHERE idempotency_key=$1", [conflictKey])).rows[0].n, 1);
    });
    await run("warehouse stock, reservations and returns reconcile through transfer retries", async () => {
      const north = await request(operations, "/inventory/warehouses", "POST", { name: "Fixture North" }, 201);
      const south = await request(owner, "/inventory/warehouses", "POST", { name: "Fixture South" }, 201);
      await request(operations, "/inventory/warehouses", "POST", { name: "fixture north" }, 409);
      await request(sales, "/inventory/warehouses", "GET", undefined, 403);
      const product = await request(owner, "/products", "POST", {
        name: "Warehouse fixture flooring", sku: "FIXTURE-LOCATIONS", category: "Tile", unit: "box", quantityOnHand: 12, cost: 48,
      }, 201);
      const otherProduct = await request(owner, "/products", "POST", {
        name: "Other stock label fixture", sku: "FIXTURE-OTHER-LABEL", category: "Tile", unit: "box", cost: 48,
      }, 201);
      const labelRows = [product, otherProduct].map((entry, index) => ({
        productId: entry.id, productSku: entry.sku, supplier: "Fixture labels", supplierSku: `0000${index + 8}`,
        manufacturerPartNumber: "SHARED-MFR-9", unit: "box", unitCost: "48",
      }));
      await request(owner, "/inventory/supplier-crosswalk/approve", "POST", {
        effectiveOn: "2026-11-20", source: "Label fixture", rows: labelRows,
      }, 201);
      const verifyLabel = "/inventory/verify-product-label";
      assert.deepEqual(await request(operations, verifyLabel, "POST", { productId: product.id, labelCode: " 00008 " }), { matched: true });
      assert.match((await request(operations, verifyLabel, "POST", { productId: product.id, labelCode: "shared-mfr-9" }, 409)).error, /multiple products/);
      assert.match((await request(operations, verifyLabel, "POST", { productId: product.id, labelCode: otherProduct.sku }, 409)).error, /different product/);
      const summary = async () => (await request(operations, "/inventory/summary")).find((row) => row.productId === product.id);
      const location = (stock, warehouseId) => stock.locations.find((row) => row.warehouseId === warehouseId);
      assert.equal(location(await summary(), null).onHand, 12);

      const opening = {
        productId: product.id, sourceWarehouseId: null, destinationWarehouseId: north.id,
        quantity: 8, reason: "Counted legacy stock", idempotencyKey: randomUUID(),
      };
      const assignments = await Promise.all([
        request(operations, "/inventory/transfers", "POST", opening, 201),
        request(operations, "/inventory/transfers", "POST", opening, 201),
      ]);
      assert.equal(assignments[0].id, assignments[1].id);
      assert.equal(assignments[0].status, "Received");
      assert.equal(location(await summary(), null).onHand, 4);
      assert.equal(location(await summary(), north.id).onHand, 8);
      const reservation = await request(operations, "/inventory/reservations", "POST", {
        productId: product.id, warehouseId: north.id, jobId, quantity: 4, idempotencyKey: randomUUID(),
      }, 201);
      const transferInput = {
        productId: product.id, sourceWarehouseId: north.id, destinationWarehouseId: south.id,
        quantity: 3, reason: "Delivery run", idempotencyKey: randomUUID(),
      };
      await request(operations, "/inventory/transfers", "POST", { ...transferInput, quantity: 5 }, 409);
      const transfer = await request(operations, "/inventory/transfers", "POST", transferInput, 201);
      assert.equal(transfer.status, "In transit");
      const dispatched = await summary();
      assert.equal(dispatched.onHand, 9);
      assert.deepEqual(location(dispatched, north.id), {
        warehouseId: north.id, onHand: 5, reserved: 4, available: 1, stockValue: 240, valueEstimated: true,
      });
      assert.equal(location(dispatched, south.id), undefined);
      const arrivals = await Promise.all([
        request(operations, `/inventory/transfers/${transfer.id}/receive`, "POST"),
        request(operations, `/inventory/transfers/${transfer.id}/receive`, "POST"),
      ]);
      assert.equal(arrivals[0].receivedAt, arrivals[1].receivedAt);
      const received = await summary();
      assert.equal(received.onHand, 12);
      assert.equal(location(received, south.id).onHand, 3);

      const issueReservation = `/inventory/reservations/${reservation.id}`;
      const consumeReservation = { revision: reservation.revision, status: "Consumed" };
      await request(operations, issueReservation, "PATCH", { ...consumeReservation, labelCode: otherProduct.sku }, 409);
      assert.equal((await request(operations, "/inventory/reservations")).find((entry) => entry.id === reservation.id).status, "Active");
      await request(operations, issueReservation, "PATCH", { ...consumeReservation, labelCode: "fixture-locations" });
      const movements = await request(operations, `/inventory/movements?productId=${product.id}`);
      const issue = movements.find((movement) => movement.kind === "consume" && movement.jobId === jobId);
      assert.equal(issue.warehouseId, north.id);
      assert.equal(issue.issueUnitCost, "48");
      const repricedProduct = (await request(owner, "/products")).find((row) => row.id === product.id);
      await request(owner, `/products/${product.id}`, "PATCH", { revision: repricedProduct.revision, cost: 79 });
      const leftover = {
        productId: product.id, jobId, warehouseId: south.id, returnOfMovementId: issue.id,
        kind: "return", quantity: 2, reason: "Usable leftovers from installation", idempotencyKey: randomUUID(),
      };
      await request(operations, "/inventory/movements", "POST", { ...leftover, returnOfMovementId: undefined }, 400);
      const returned = await request(operations, "/inventory/movements", "POST", leftover, 201);
      assert.equal((await request(operations, "/inventory/movements", "POST", leftover, 201)).id, returned.id);
      const jobUsage = (await request(operations, `/jobs/${jobId}/material-usage`)).filter((row) => row.productId === product.id);
      assert.equal(jobUsage.length, 2);
      assert.deepEqual(jobUsage.map(({ movementId, quantity, cost }) => ({ movementId, quantity, cost })).sort((a, b) => b.quantity - a.quantity), [
        { movementId: issue.id, quantity: 4, cost: 192 },
        { movementId: returned.id, quantity: -2, cost: -96 },
      ]);
      await request(operations, "/inventory/movements", "POST", { ...leftover, quantity: 3, idempotencyKey: randomUUID() }, 409);
      const final = await summary();
      assert.equal(final.onHand, 10);
      assert.equal(location(final, north.id).onHand, 1);
      assert.equal(location(final, south.id).onHand, 5);
      assert.equal(location(final, null).onHand, 4);
      const delivery = { productId: product.id, warehouseId: south.id, kind: "receipt", quantity: 2.5, reason: "Supplier delivery", idempotencyKey: randomUUID() };
      const receipt = await request(operations, "/inventory/movements", "POST", delivery, 201);
      assert.equal(receipt.warehouseId, south.id);
      await request(operations, "/inventory/movements", "POST", { ...delivery, warehouseId: north.id }, 409);
      const directIssue = { productId: product.id, jobId, kind: "consume", quantity: 2, reason: "Additional boxes for the job", idempotencyKey: randomUUID() };
      await request(operations, "/inventory/movements", "POST", { ...directIssue, warehouseId: north.id }, 409);
      await request(operations, "/inventory/movements", "POST", { ...directIssue, warehouseId: south.id, labelCode: "SHARED-MFR-9" }, 409);
      await request(operations, "/inventory/movements", "POST", { ...directIssue, warehouseId: south.id, labelCode: "00009" }, 409);
      assert.equal((await summary()).onHand, 12.5);
      await request(operations, "/inventory/movements", "POST", { ...directIssue, warehouseId: south.id, labelCode: "00008" }, 201);
      const afterDirectIssue = await summary();
      assert.equal(afterDirectIssue.onHand, 10.5);
      assert.equal(location(afterDirectIssue, south.id).onHand, 5.5);
      const ledger = (await database.query("SELECT sum(quantity) AS total FROM inventory_movements WHERE product_id=$1", [product.id])).rows[0];
      assert.equal(Number(ledger.total), afterDirectIssue.onHand);
    });
    await run("purchase order receipts reconcile partial deliveries, bins and concurrent retries", async () => {
      const purchasing = "/inventory/purchase-orders";
      const warehouse = await request(operations, "/inventory/warehouses", "POST", { name: "Receiving fixture" }, 201);
      const other = await request(operations, "/inventory/warehouses", "POST", { name: "Overflow fixture" }, 201);
      const bin = (warehouseId, code) => request(operations, "/inventory/bins", "POST", { warehouseId, code }, 201);
      const first = await bin(warehouse.id, "A-01");
      const second = await bin(warehouse.id, "A-02");
      const remote = await bin(other.id, "A-01");
      await request(operations, "/inventory/bins", "POST", { warehouseId: warehouse.id, code: "a-01" }, 409);
      assert.ok((await request(operations, `/inventory/bins?warehouseId=${warehouse.id}`)).every((row) => row.warehouseId === warehouse.id));
      await request(sales, purchasing, "GET", undefined, 403);
      const item = await request(operations, "/products", "POST", {
        name: "Fixture boxed vinyl", sku: "PO-FIXTURE-1", category: "Vinyl Plank", unit: "box", cost: 48,
      }, 201);
      const input = { idempotencyKey: randomUUID(), supplier: "PO fixture supply", warehouseId: warehouse.id, lines: [{ productId: item.id, quantity: 50, unitCost: "48.125" }] };
      const [draft, replay] = await Promise.all([
        request(operations, purchasing, "POST", input, 201), request(operations, purchasing, "POST", input, 201),
      ]);
      assert.equal(draft.id, replay.id);
      assert.match(draft.orderNumber, /^PO-\d{6}$/);
      assert.equal(draft.status, "Draft");
      const path = `${purchasing}/${draft.id}`;
      const firstLine = draft.lines[0];
      assert.equal(firstLine.sku, item.sku);
      assert.equal(firstLine.unitCost, "48.125000");
      const receiving = { revision: draft.revision, idempotencyKey: randomUUID(), reference: "PACK-01", lines: [
        { lineId: firstLine.id, quantity: 20, binId: first.id }, { lineId: firstLine.id, quantity: 10, binId: second.id },
      ] };
      await request(operations, `${path}/receive`, "POST", receiving, 409);
      const edited = await request(operations, path, "PATCH", { revision: draft.revision, notes: "Count on delivery" });
      await request(operations, path, "PATCH", { revision: draft.revision, status: "Ordered" }, 409);
      const ordered = await request(owner, path, "PATCH", { revision: edited.revision, status: "Ordered" });
      receiving.revision = ordered.revision;
      await request(operations, `${path}/receive`, "POST", { ...receiving, lines: [{ ...receiving.lines[0], binId: remote.id }] }, 409);
      await request(operations, `${path}/receive`, "POST", { ...receiving, lines: [{ ...receiving.lines[0], quantity: 51 }] }, 409);
      assert.deepEqual(await request(operations, `${path}/receipts`), []);
      const [partial, identical] = await Promise.all([
        request(operations, `${path}/receive`, "POST", receiving, 201),
        request(operations, `${path}/receive`, "POST", { ...receiving, lines: [...receiving.lines].reverse() }, 201),
      ]);
      assert.equal(partial.receipt.id, identical.receipt.id);
      assert.equal(partial.order.status, "Partially received");
      assert.equal(partial.order.lines[0].receivedQuantity, 30);
      await request(operations, `${path}/receive`, "POST", { ...receiving, reference: "DIFFERENT" }, 409);
      const finalInput = { revision: partial.order.revision, idempotencyKey: randomUUID(), reference: "PACK-02", lines: [{ lineId: firstLine.id, quantity: 20, binId: first.id }] };
      const attempt = (body) => fetch(base + `${path}/receive`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: operations.cookie, "x-csrf-token": operations.csrf }, body: JSON.stringify(body) });
      const concurrent = await Promise.all([attempt(finalInput), attempt({ ...finalInput, idempotencyKey: randomUUID() })]);
      assert.deepEqual(concurrent.map((response) => response.status).sort(), [201, 409]);
      const completed = await concurrent.find((response) => response.status === 201).json();
      assert.equal(completed.order.status, "Received");
      assert.equal(completed.order.lines[0].receivedQuantity, 50);
      assert.equal((await request(operations, `${path}/receipts`)).length, 2);

      const balances = async () => Object.fromEntries((await request(operations, `/inventory/bin-stock?productId=${item.id}`)).map((row) => [row.binId, row.onHand]));
      assert.deepEqual(await balances(), { [first.id]: 40, [second.id]: 10 });
      const move = { warehouseId: warehouse.id, productId: item.id, fromBinId: first.id, toBinId: second.id, quantity: 5, reason: "Restage cartons", idempotencyKey: randomUUID() };
      const moved = await request(operations, "/inventory/bin-moves", "POST", move, 201);
      assert.equal((await request(operations, "/inventory/bin-moves", "POST", move, 201)).id, moved.id);
      await request(operations, "/inventory/bin-moves", "POST", { ...move, toBinId: remote.id, idempotencyKey: randomUUID() }, 409);
      assert.deepEqual(await balances(), { [first.id]: 35, [second.id]: 15 });

      const reserved = await request(operations, "/inventory/reservations", "POST", { productId: item.id, warehouseId: warehouse.id, jobId, quantity: 3, idempotencyKey: randomUUID() }, 201);
      const issue = { revision: reserved.revision, status: "Consumed" };
      await request(operations, `/inventory/reservations/${reserved.id}`, "PATCH", issue, 409);
      await request(operations, `/inventory/reservations/${reserved.id}`, "PATCH", { ...issue, binId: second.id });
      const sent = await request(operations, "/inventory/transfers", "POST", {
        productId: item.id, sourceWarehouseId: warehouse.id, sourceBinId: first.id,
        destinationWarehouseId: other.id, quantity: 4, reason: "Warehouse stock relocation", idempotencyKey: randomUUID(),
      }, 201);
      await request(operations, `/inventory/transfers/${sent.id}/receive`, "POST", { destinationBinId: second.id }, 409);
      await request(operations, `/inventory/transfers/${sent.id}/receive`, "POST", { destinationBinId: remote.id });
      assert.deepEqual(await balances(), { [first.id]: 31, [second.id]: 12, [remote.id]: 4 });
      const summary = (await request(operations, "/inventory/summary")).find((row) => row.productId === item.id);
      assert.equal(summary.onHand, 47);
      assert.equal(summary.locations.find((row) => row.warehouseId === warehouse.id).onHand, 43);
      assert.equal((await request(operations, purchasing)).find((row) => row.id === draft.id).status, "Received");

      const fractional = await request(owner, "/products", "POST", {
        name: "Fractional inventory fixture", sku: "PO-FRACTIONAL", category: "Carpet", unit: "sqft", quantityOnHand: 12345,
      }, 201);
      const unitDraft = await request(operations, purchasing, "POST", {
        supplier: "PO fixture supply", warehouseId: warehouse.id, lines: [{ productId: fractional.id, quantity: 0.000001, unitCost: "2" }],
      }, 201);
      const unitPath = `${purchasing}/${unitDraft.id}`;
      const unitOrder = await request(operations, unitPath, "PATCH", { revision: unitDraft.revision, status: "Ordered" });
      await request(operations, `${unitPath}/receive`, "POST", {
        revision: unitOrder.revision, idempotencyKey: randomUUID(), lines: [{ lineId: unitOrder.lines[0].id, quantity: 0.000001, binId: first.id }],
      }, 201);
      const fractionalBin = await request(operations, `/inventory/bin-stock?productId=${fractional.id}`);
      assert.equal(fractionalBin[0].onHand, 0.000001);
      assert.equal((await request(operations, "/products")).find((product) => product.id === fractional.id).quantityOnHand, 12345.000001);
      await request(operations, "/inventory/bin-moves", "POST", {
        warehouseId: warehouse.id, productId: fractional.id, fromBinId: second.id, toBinId: first.id,
        quantity: 0.000001, reason: "Empty source bin", idempotencyKey: randomUUID(),
      }, 409);
    });
    await run("stock counts record a bin snapshot, block protected stock and post one costed correction", async () => {
      const counts = "/inventory/stock-counts";
      const moves = "/inventory/movements";
      const warehouse = await request(operations, "/inventory/warehouses", "POST", { name: "Count fixture warehouse" }, 201);
      const bin = (code) => request(operations, "/inventory/bins", "POST", { warehouseId: warehouse.id, code }, 201);
      const shelf = await bin("COUNT-A");
      const staging = await bin("COUNT-STAGE");
      const product = await request(operations, "/products", "POST", {
        name: "Count fixture tile", sku: "COUNT-FIXTURE", category: "Tile", unit: "box", cost: 99,
      }, 201);
      const subject = { productId: product.id, warehouseId: warehouse.id, binId: shelf.id };
      await request(operations, moves, "POST", { ...subject, kind: "receipt", quantity: 10, unitCost: "8.25", reason: "Count fixture receipt", idempotencyKey: randomUUID() }, 201);
      const snapshotFor = (binId = shelf.id) => request(operations, `${counts}/snapshot?${new URLSearchParams({ ...subject, binId })}`);
      const draft = (snapshot, countedQuantity = 8, reason = "damage", note = "Two cartons damaged") => ({
        ...subject, binId: snapshot.binId, snapshotKey: snapshot.snapshotKey, countedQuantity, reason, note, idempotencyKey: randomUUID(),
      });
      const start = await snapshotFor();
      assert.equal(start.bookedQuantity, 10);
      await request(sales, `${counts}?warehouseId=${warehouse.id}`, "GET", undefined, 403);
      await request(operations, counts, "POST", draft(start, 8, "damage", ""), 400);
      await request(operations, counts, "POST", draft(start, 11, "waste", "Mistyped"), 400);
      const first = await request(operations, counts, "POST", draft(start), 201);
      assert.equal(first.status, "Pending");
      await request(operations, `${counts}/${first.id}/reconcile`, "POST", {}, 403);

      for (const [fromBinId, toBinId] of [[shelf.id, staging.id], [staging.id, shelf.id]]) {
        await request(operations, "/inventory/bin-moves", "POST", {
          productId: product.id, warehouseId: warehouse.id, fromBinId, toBinId, quantity: 1,
          reason: "Offsetting moves during count", idempotencyKey: randomUUID(),
        }, 201);
      }
      assert.equal((await snapshotFor()).bookedQuantity, 10);
      await request(operations, counts, "POST", draft(start), 409);
      await request(owner, `${counts}/${first.id}/reconcile`, "POST", {}, 409);
      const dismissal = { note: "Stock moved after the count" };
      await request(owner, `${counts}/${first.id}/dismiss`, "POST", dismissal);
      assert.equal((await request(owner, `${counts}/${first.id}/dismiss`, "POST", dismissal)).status, "Dismissed");

      const fresh = draft(await snapshotFor());
      const [created, repeated] = await Promise.all([
        request(operations, counts, "POST", fresh, 201), request(operations, counts, "POST", fresh, 201),
      ]);
      assert.equal(created.id, repeated.id);
      await request(operations, counts, "POST", { ...fresh, countedQuantity: 7 }, 409);
      const posted = await Promise.all([1, 2].map(() => request(owner, `${counts}/${created.id}/reconcile`, "POST", {})));
      assert.equal(posted[0].movementId, posted[1].movementId);
      assert.equal(posted[0].status, "Reconciled");
      const adjustments = (await request(operations, `${moves}?productId=${product.id}`)).filter((row) => row.kind === "adjustment");
      assert.equal(adjustments.length, 1);
      assert.equal(adjustments[0].quantity, -2);
      assert.equal(adjustments[0].costAllocations.reduce((total, slice) => total + slice.quantity, 0), 2);
      assert.ok(adjustments[0].costAllocations.every((slice) => Number(slice.unitCost) === 8.25));
      assert.equal((await database.query("SELECT count(*) FROM material_usage WHERE movement_id = $1", [posted[0].movementId])).rows[0].count, "0");

      const take = (quantity) => request(operations, "/inventory/reservations", "POST", { productId: product.id, jobId, warehouseId: warehouse.id, quantity, idempotencyKey: randomUUID() }, 201);
      const held = await take(7);
      const blocked = await request(operations, counts, "POST", draft(await snapshotFor(), 5, "waste", "Three damaged boxes"), 201);
      await request(owner, `${counts}/${blocked.id}/reconcile`, "POST", {}, 409);
      await request(operations, `/inventory/reservations/${held.id}`, "PATCH", { revision: held.revision, status: "Released" });
      await request(owner, `${counts}/${blocked.id}/reconcile`, "POST", { jobId, crewId: "unrelated-crew" }, 400);
      const materialBeforeWaste = (await request(owner, `/jobs/${jobId}`)).trackedMaterialCost ?? 0;
      const postedWaste = await request(owner, `${counts}/${blocked.id}/reconcile`, "POST", { jobId });
      await request(owner, `${counts}/${blocked.id}/reconcile`, "POST", { jobId });
      assert.deepEqual((await database.query("SELECT job_id,product_id,quantity,cost FROM material_usage WHERE movement_id=$1", [postedWaste.movementId])).rows, [
        { job_id: jobId, product_id: product.id, quantity: 3, cost: 24.75 },
      ]);
      assert.equal((await request(owner, `/jobs/${jobId}`)).trackedMaterialCost, Math.round((materialBeforeWaste + 24.75) * 100) / 100);
      await request(owner, `${counts}/${blocked.id}/reconcile`, "POST", { jobId: "unrelated-job" }, 409);

      const toStage = await take(3);
      await request(operations, `/inventory/reservations/${toStage.id}/stage`, "POST", {
        revision: toStage.revision, sourceBinId: shelf.id, destinationWarehouseId: warehouse.id, destinationBinId: staging.id,
        quantity: 3, labelCode: product.sku, idempotencyKey: randomUUID(),
      }, 201);
      const stagedSnapshot = await snapshotFor(staging.id);
      const stagedLoss = await request(operations, counts, "POST", draft(stagedSnapshot, 2, "count", "Expected three staged boxes"), 201);
      await request(owner, `${counts}/${stagedLoss.id}/reconcile`, "POST", {}, 409);
      const exact = await request(operations, counts, "POST", draft(stagedSnapshot, 3, "count", ""), 201);
      const checked = await request(owner, `${counts}/${exact.id}/reconcile`, "POST", {});
      assert.equal(checked.movementId, null);
      const history = await request(operations, `${counts}?warehouseId=${warehouse.id}`);
      assert.equal(history[0].id, stagedLoss.id);
      assert.equal(history.find((count) => count.id === first.id).resolutionNote, dismissal.note);
      assert.ok(history.find((count) => count.id === created.id).reviewerName);
      const focused = await request(operations, `${counts}?warehouseId=${warehouse.id}&countId=${exact.id}`);
      assert.deepEqual(focused.map(({ id }) => id), [exact.id]);
      const { stockAudit, sourceRecords } = await request(owner, "/metrics");
      assert.equal(stockAudit.checked, 1);
      assert.equal(stockAudit.matched, 1);
      assert.deepEqual(sourceRecords.postedCounts.map(({ id, warehouseId, binCode, bookedQuantity, countedQuantity }) => [id, warehouseId, binCode, bookedQuantity, countedQuantity]), [[exact.id, warehouse.id, staging.code, 3, 3]]);
      assert.deepEqual(stockAudit.waste.find((record) => record.productId === product.id), { productId: product.id, sku: product.sku, productName: product.name, unit: "box", entries: 1, quantity: 3 });
      assert.equal(stockAudit.wasteByJob.find((record) => record.jobId === jobId && record.unit === "box").quantity, 3);
      const old = new Date(Date.now() - 100 * 86_400_000).toISOString();
      const valueBefore = (await request(owner, "/metrics/stagnant-inventory")).windows.find((window) => window.days === 90);
      await database.query("UPDATE inventory_movements SET created_at=$2 WHERE product_id=$1 AND kind NOT IN ('bin_in','bin_out')", [product.id, old]);
      const stagnant = await request(owner, "/metrics/stagnant-inventory");
      const valueAfter = stagnant.windows.find((window) => window.days === 90);
      assert.equal(valueAfter.locations, valueBefore.locations + 1);
      assert.equal(valueAfter.receiptValue - valueBefore.receiptValue, 41.25);
      assert.equal(stagnant.records.find((row) => row.productId === product.id && row.warehouseId === warehouse.id).receiptValue, 41.25);
    });
    await run("purchase prices follow FIFO stock through bins, warehouses, job issues and partial returns", async () => {
      const purchase = "/inventory/purchase-orders";
      const movements = "/inventory/movements";
      const source = await request(operations, "/inventory/warehouses", "POST", { name: "FIFO source fixture" }, 201);
      const destination = await request(operations, "/inventory/warehouses", "POST", { name: "FIFO destination fixture" }, 201);
      const bin = (warehouseId, code) => request(operations, "/inventory/bins", "POST", { warehouseId, code }, 201);
      const first = await bin(source.id, "A-01");
      const staged = await bin(source.id, "A-02");
      const arrival = await bin(destination.id, "B-01");
      const product = await request(operations, "/products", "POST", {
        name: "Purchase cost fixture cartons", sku: "FIFO-PURCHASE-FIXTURE", category: "Tile", unit: "box", cost: 70,
      }, 201);
      const baseMove = { productId: product.id, warehouseId: source.id, binId: first.id };
      await request(operations, movements, "POST", { ...baseMove, kind: "receipt", quantity: 1, reason: "Legacy cost unknown", idempotencyKey: randomUUID() }, 201);
      const order = await request(operations, purchase, "POST", {
        supplier: "FIFO fixture supply", warehouseId: source.id, lines: [{ productId: product.id, quantity: 6, unitCost: "10.123456" }],
      }, 201);
      const orderPath = `${purchase}/${order.id}`;
      const ordered = await request(operations, orderPath, "PATCH", { revision: order.revision, status: "Ordered" });
      const lineId = ordered.lines[0].id;
      const firstReceipt = await request(operations, `${orderPath}/receive`, "POST", {
        idempotencyKey: randomUUID(), revision: ordered.revision, lines: [{ lineId, quantity: 2, binId: first.id }],
      }, 201);
      assert.equal(firstReceipt.receipt.lines[0].unitCost, "10.123456");
      const revisedReceipt = { idempotencyKey: randomUUID(), revision: firstReceipt.order.revision, lines: [{ lineId, quantity: 4, binId: first.id, unitCost: "20.50" }] };
      const [received, replay] = await Promise.all([
        request(operations, `${orderPath}/receive`, "POST", revisedReceipt, 201),
        request(operations, `${orderPath}/receive`, "POST", revisedReceipt, 201),
      ]);
      assert.equal(received.receipt.id, replay.receipt.id);
      assert.equal(received.receipt.lines[0].unitCost, "20.500000");
      await request(operations, `${orderPath}/receive`, "POST", {
        ...revisedReceipt, lines: [{ ...revisedReceipt.lines[0], unitCost: "7.00" }],
      }, 409);
      await request(operations, "/inventory/bin-moves", "POST", {
        productId: product.id, warehouseId: source.id, fromBinId: first.id, toBinId: staged.id,
        quantity: 7, reason: "Restage priced and unpriced cartons", idempotencyKey: randomUUID(),
      }, 201);
      const transfer = await request(operations, "/inventory/transfers", "POST", {
        productId: product.id, sourceWarehouseId: source.id, sourceBinId: staged.id, destinationWarehouseId: destination.id,
        quantity: 7, reason: "Keep the lot costs with the stock", idempotencyKey: randomUUID(),
      }, 201);
      await request(operations, `/inventory/transfers/${transfer.id}/receive`, "POST", { destinationBinId: arrival.id });
      const setCatalogCost = async (cost) => {
        const current = (await request(operations, "/products")).find(({ id }) => id === product.id);
        await request(operations, `/products/${product.id}`, "PATCH", { revision: current.revision, cost });
      };
      await setCatalogCost(99);

      const issueLocation = { productId: product.id, warehouseId: destination.id, jobId };
      const billCount = async () => (await database.query("SELECT count(*) FROM quickbooks_sync_jobs WHERE entity_type='vendor_bill'")).rows[0].count;
      const billsBeforeIssues = await billCount();
      const reservation = await request(operations, "/inventory/reservations", "POST", { ...issueLocation, quantity: 4, idempotencyKey: randomUUID() }, 201);
      await request(operations, `/inventory/reservations/${reservation.id}`, "PATCH", { revision: reservation.revision, status: "Consumed", binId: arrival.id });
      const movementsForSku = () => request(operations, `${movements}?productId=${product.id}`);
      const issued = (await movementsForSku()).find((movement) => movement.kind === "consume");
      assert.deepEqual(issued.costAllocations.map((slice) => [slice.source, slice.quantity, Number(slice.unitCost)]), [
        ["catalog", 1, 99], ["purchase_order", 2, 10.123456], ["purchase_order", 1, 20.5],
      ]);
      const costFor = async (movementId) => (await database.query("SELECT cost FROM material_usage WHERE movement_id=$1", [movementId])).rows[0]?.cost;
      assert.equal(await costFor(issued.id), 139.75);
      await setCatalogCost(120);
      const returnInput = { ...issueLocation, binId: arrival.id, returnOfMovementId: issued.id, kind: "return", reason: "Leftover cartons", idempotencyKey: randomUUID() };
      const partial = await request(operations, movements, "POST", { ...returnInput, quantity: 1 }, 201);
      assert.equal(await costFor(partial.id), -20.5);
      assert.equal((await request(operations, movements, "POST", { ...returnInput, quantity: 1 }, 201)).id, partial.id);
      const remainder = await request(operations, movements, "POST", { ...returnInput, quantity: 3, idempotencyKey: randomUUID() }, 201);
      assert.equal(await costFor(remainder.id), -119.25);
      await request(operations, movements, "POST", { ...returnInput, quantity: 1, idempotencyKey: randomUUID() }, 409);

      const direct = await request(operations, movements, "POST", { ...issueLocation, binId: arrival.id, quantity: 4, kind: "consume", reason: "Reissue earlier valued lots", idempotencyKey: randomUUID() }, 201);
      assert.equal(await costFor(direct.id), 61.25);
      const last = { ...issueLocation, binId: arrival.id, quantity: 3, kind: "consume", reason: "Concurrent issue", idempotencyKey: randomUUID() };
      const postIssue = (body) => fetch(base + movements, { method: "POST", headers: { "Content-Type": "application/json", Cookie: operations.cookie, "x-csrf-token": operations.csrf }, body: JSON.stringify(body) });
      const concurrent = await Promise.all([postIssue(last), postIssue({ ...last, idempotencyKey: randomUUID() })]);
      assert.deepEqual(concurrent.map((response) => response.status).sort(), [201, 409]);
      assert.equal(await costFor((await concurrent.find((response) => response.status === 201).json()).id), 140);
      assert.deepEqual((await database.query("SELECT sum(quantity),count(*) FILTER (WHERE kind='receipt' AND acquisition_unit_cost IS NOT NULL) AS priced FROM inventory_movements WHERE product_id=$1", [product.id])).rows[0], { sum: 0, priced: "2" });

      const receivedDirect = await request(operations, movements, "POST", { ...issueLocation, jobId: undefined, binId: arrival.id, quantity: 1, kind: "receipt", unitCost: "100000.00", reason: "Actual receipt outside a PO", idempotencyKey: randomUUID() }, 201);
      assert.equal(receivedDirect.acquisitionUnitCost, "100000.000000");
      const fractionalIssue = await request(operations, movements, "POST", { ...last, quantity: 1, idempotencyKey: randomUUID() }, 201);
      assert.equal(await costFor(fractionalIssue.id), 100000);
      const fractionReturn = { ...returnInput, returnOfMovementId: fractionalIssue.id, idempotencyKey: randomUUID() };
      const almostAll = await request(operations, movements, "POST", { ...fractionReturn, quantity: 0.999999 }, 201);
      assert.equal(await costFor(almostAll.id), -99999.9);
      const lastMicrounit = await request(operations, movements, "POST", { ...fractionReturn, quantity: 0.000001, idempotencyKey: randomUUID() }, 201);
      assert.equal(await costFor(lastMicrounit.id), -0.1);
      assert.equal(await billCount(), billsBeforeIssues);
    });
    await run("labeled rolls conserve stock through cuts, warehouse moves, reserved issues and measured returns", async () => {
      const pieces = "/inventory/physical-pieces";
      const movements = "/inventory/movements";
      const warehouse = await request(operations, "/inventory/warehouses", "POST", { name: "Carpet roll fixture warehouse" }, 201);
      const source = await request(operations, "/inventory/bins", "POST", { warehouseId: warehouse.id, code: "CARPET-A" }, 201);
      const destination = await request(operations, "/inventory/bins", "POST", { warehouseId: warehouse.id, code: "CARPET-B" }, 201);
      const product = await request(operations, "/products", "POST", {
        name: "Roll test carpet", category: "Carpet", sku: "ROLL-FIXTURE", unit: "sqft", cost: 5,
      }, 201);
      const stock = { warehouseId: warehouse.id, productId: product.id, binId: source.id };
      const receipt = await request(operations, movements, "POST", {
        ...stock, quantity: 100, kind: "receipt", unitCost: "4.25", reason: "Fixture carpet roll receipt", idempotencyKey: randomUUID(),
      }, 201);
      const tag = { ...stock, kind: "Roll", label: "ROLL-TEST", lot: "Lot-42", widthInches: 120, lengthInches: 120, idempotencyKey: randomUUID() };
      await request(sales, pieces, "GET", undefined, 403);
      const [{ piece: roll }, { piece: replay }] = await Promise.all([
        request(operations, pieces, "POST", tag, 201), request(operations, pieces, "POST", tag, 201),
      ]);
      assert.equal(roll.id, replay.id);
      assert.equal(roll.quantity, 100);
      await request(operations, pieces, "POST", { ...tag, label: "other-label" }, 409);
      await request(operations, movements, "POST", {
        ...stock, kind: "adjustment", reason: "Generic withdrawal may not consume labeled stock", quantity: -1, idempotencyKey: randomUUID(),
      }, 409);
      const { piece: reviewed } = await request(owner, `${pieces}/${roll.id}/bind-cost`, "POST", {
        revision: roll.revision, sourceLayerId: receipt.costAllocations[0].layerId, note: "Matched tag to actual carpet receipt", idempotencyKey: randomUUID(),
      });
      const cutInput = { revision: reviewed.revision, label: "REMNANT-TEST", lengthInches: 30, idempotencyKey: randomUUID() };
      const cut = await request(operations, `${pieces}/${roll.id}/cut`, "POST", cutInput, 201);
      assert.equal((await request(operations, `${pieces}/${roll.id}/cut`, "POST", cutInput, 201)).child.id, cut.child.id);
      assert.equal(cut.piece.quantity, 75);
      assert.equal(cut.child.quantity, 25);
      assert.equal(cut.child.lot, "Lot-42");
      assert.equal(cut.child.parentId, roll.id);
      assert.deepEqual((await request(operations, `${pieces}?q=${encodeURIComponent(`PIECE:${cut.child.label}`)}`)).pieces.map(({ id }) => id), [cut.child.id]);
      assert.deepEqual((await request(operations, `${pieces}?q=PIECE%3AREMNANT`)).pieces, []);
      const moveInput = { revision: cut.child.revision, binId: destination.id, idempotencyKey: randomUUID() };
      const { piece: moved } = await request(operations, `${pieces}/${cut.child.id}/move`, "POST", moveInput);
      assert.equal((await request(operations, `${pieces}/${cut.child.id}/move`, "POST", moveInput)).piece.id, moved.id);
      const reservation = await request(operations, "/inventory/reservations", "POST", {
        productId: product.id, warehouseId: warehouse.id, jobId, quantity: 25, idempotencyKey: randomUUID(),
      }, 201);
      const issue = { revision: reservation.revision, physicalPieceId: moved.id, pieceRevision: moved.revision, binId: destination.id, status: "Consumed" };
      await request(operations, `/inventory/reservations/${reservation.id}`, "PATCH", issue);
      await request(operations, `/inventory/reservations/${reservation.id}`, "PATCH", issue);
      const [issued] = (await request(operations, `${pieces}?q=remnant-test&status=issued`)).pieces;
      assert.equal(issued.issuedJobId, jobId);
      assert.equal(issued.parentLabel, roll.label);
      assert.equal(issued.binId, destination.id);
      const returned = { ...stock, kind: "return", jobId, returnOfMovementId: issued.issuedMovementId,
        quantity: 10, reason: "Measured usable remnant", idempotencyKey: randomUUID(),
      };
      await request(operations, movements, "POST", returned, 409);
      const linked = { ...returned, physicalPieceId: issued.id, pieceRevision: issued.revision, returnLengthInches: 12 };
      const credit = await request(operations, movements, "POST", linked, 201);
      assert.equal((await request(operations, movements, "POST", linked, 201)).id, credit.id);
      await request(operations, movements, "POST", { ...linked, returnLengthInches: 13, idempotencyKey: randomUUID() }, 409);
      const [reused] = (await request(operations, `${pieces}?productId=${product.id}&q=remnant-test&status=available`)).pieces;
      assert.equal(reused.lengthInches, 12);
      assert.equal(reused.quantity, 10);
      assert.equal(reused.issuedMovementId, null);
      assert.equal(reused.binId, source.id);
      const history = await request(operations, `${pieces}/${reused.id}/history`);
      assert.deepEqual(new Set(history.map(({ action }) => action)), new Set(["cut", "moved", "issued", "returned"]));
      assert.equal(history.find(({ action }) => action === "issued").costAllocations[0].sourceMovementId, receipt.id);
      const cost = await database.query("SELECT cost FROM material_usage WHERE movement_id=ANY($1) ORDER BY cost", [[issued.issuedMovementId, credit.id]]);
      assert.deepEqual(cost.rows.map(({ cost }) => cost), [-42.5, 106.25]);
      const balances = await request(operations, `/inventory/bin-stock?productId=${product.id}`);
      assert.deepEqual(balances.map(({ binId, onHand }) => [binId, onHand]), [[source.id, 85]]);
      assert.equal((await request(operations, "/products")).find(({ id }) => id === product.id).quantityOnHand, 85);

      const otherWarehouse = await request(operations, "/inventory/warehouses", "POST", { name: "Carpet roll destination fixture" }, 201);
      const otherBin = await request(operations, "/inventory/bins", "POST", { warehouseId: otherWarehouse.id, code: "CARPET-C" }, 201);
      const moveRoute = `${pieces}/${reused.id}/move`;
      const transferInput = { revision: reused.revision, binId: otherBin.id, destinationWarehouseId: otherWarehouse.id, idempotencyKey: randomUUID() };
      await request(operations, moveRoute, "POST", transferInput, 400);
      const reservedSource = await request(operations, "/inventory/reservations", "POST", {
        productId: product.id, warehouseId: warehouse.id, jobId, quantity: 80, idempotencyKey: randomUUID(),
      }, 201);
      const confirmed = { ...transferInput, confirmedAtDestination: true };
      await request(operations, moveRoute, "POST", confirmed, 409);
      await request(operations, `/inventory/reservations/${reservedSource.id}`, "PATCH", { revision: reservedSource.revision, status: "Released" });
      const { piece: delivered } = await request(operations, moveRoute, "POST", confirmed);
      assert.equal((await request(operations, moveRoute, "POST", confirmed)).piece.revision, delivered.revision);
      assert.equal(delivered.id, reused.id);
      assert.equal(delivered.label, reused.label);
      assert.equal(delivered.warehouseId, otherWarehouse.id);
      assert.equal(delivered.binId, otherBin.id);
      const [transfer] = await request(operations, `/inventory/transfers?productId=${product.id}`);
      assert.equal(transfer.status, "Received");
      assert.equal(transfer.quantity, 10);
      const transferred = (await request(operations, `${movements}?productId=${product.id}`)).filter(({ transferId }) => transferId === transfer.id);
      assert.equal(transferred.length, 2);
      assert.equal(transferred.reduce((sum, row) => sum + row.quantity, 0), 0);
      assert.deepEqual(transferred.map(({ costAllocations }) => [costAllocations[0].sourceMovementId, costAllocations[0].unitCost]), [
        [receipt.id, "4.250000"], [receipt.id, "4.250000"],
      ]);
      const movedBalances = await request(operations, `/inventory/bin-stock?productId=${product.id}`);
      assert.equal(movedBalances.find(({ binId }) => binId === source.id).onHand, 75);
      assert.equal(movedBalances.find(({ binId }) => binId === otherBin.id).onHand, 10);
      assert.equal((await request(operations, "/products")).find(({ id }) => id === product.id).quantityOnHand, 85);
    });
    await run("physical pieces retain selected receipt costs through cuts, transfers, loose FIFO, and historical returns", async () => {
      const pieces = "/inventory/physical-pieces", movements = "/inventory/movements";
      const warehouse = await request(operations, "/inventory/warehouses", "POST", { name: "Piece provenance source" }, 201);
      const destination = await request(operations, "/inventory/warehouses", "POST", { name: "Piece provenance destination" }, 201);
      const bin = await request(operations, "/inventory/bins", "POST", { warehouseId: warehouse.id, code: "MIXED-PRICE" }, 201);
      const arrival = await request(operations, "/inventory/bins", "POST", { warehouseId: destination.id, code: "REMNANTS" }, 201);
      const product = await request(operations, "/products", "POST", { name: "Piece cost provenance carpet", sku: "PIECE-COST-FIXTURE", category: "Carpet", unit: "sqft", cost: 99 }, 201);
      const stock = { productId: product.id, warehouseId: warehouse.id, binId: bin.id };
      const receive = (quantity, unitCost) => request(operations, movements, "POST", { ...stock, kind: "receipt", quantity, unitCost, reason: "Actual fixture purchase", idempotencyKey: randomUUID() }, 201);
      const cheap = await receive(100, "1"), expensive = await receive(100, "2");
      const tag = async (label) => (await request(operations, pieces, "POST", { ...stock, kind: "Roll", label, widthInches: 120, lengthInches: 120, idempotencyKey: randomUUID() }, 201)).piece;
      const first = await tag("PROVENANCE-CHEAP"), second = await tag("PROVENANCE-EXPENSIVE");
      const cost = async (id) => Number((await database.query("SELECT cost FROM material_usage WHERE movement_id=$1", [id])).rows[0]?.cost);
      const issue = async (piece) => request(operations, movements, "POST", { ...stock, warehouseId: piece.warehouseId, binId: piece.binId, kind: "consume", quantity: piece.quantity, jobId, physicalPieceId: piece.id, pieceRevision: piece.revision, reason: "Selected actual piece", idempotencyKey: randomUUID() }, 201);
      await request(operations, `${pieces}/${second.id}/cost-sources`, "GET", undefined, 403);
      await request(operations, `${pieces}/${second.id}/bind-cost`, "POST", { revision: second.revision, sourceLayerId: expensive.costAllocations[0].layerId, note: "Verified invoice", idempotencyKey: randomUUID() }, 403);
      await request(operations, `${pieces}/${second.id}/cut`, "POST", { revision: second.revision, label: "BLOCKED-UNREVIEWED", lengthInches: 30, idempotencyKey: randomUUID() }, 409);
      await request(owner, `${pieces}/${second.id}/bind-cost`, "POST", { revision: second.revision, reviewedUnitCost: "8", note: "Cannot overwrite a recorded receipt", idempotencyKey: randomUUID() }, 409);
      const sources = await request(owner, `${pieces}/${second.id}/cost-sources`);
      assert.equal(sources.unpricedQuantity, 0);
      assert.deepEqual(new Set(sources.layers.map(({ sourceMovementId }) => sourceMovementId)), new Set([cheap.id, expensive.id]));
      const bindInput = { revision: second.revision, sourceLayerId: expensive.costAllocations[0].layerId, note: "Owner matched expensive roll to invoice", idempotencyKey: randomUUID() };
      const [{ piece: bound }, { piece: replay }] = await Promise.all([request(owner, `${pieces}/${second.id}/bind-cost`, "POST", bindInput), request(owner, `${pieces}/${second.id}/bind-cost`, "POST", bindInput)]);
      assert.equal(bound.revision, replay.revision);
      await request(owner, `${pieces}/${second.id}/bind-cost`, "POST", { ...bindInput, note: "Changed review" }, 409);
      await request(owner, `${pieces}/${first.id}/bind-cost`, "POST", { ...bindInput, revision: first.revision, idempotencyKey: randomUUID() }, 409);
      const { piece: boundCheap } = await request(owner, `${pieces}/${first.id}/bind-cost`, "POST", { revision: first.revision, sourceLayerId: cheap.costAllocations[0].layerId, note: "Owner matched cheap roll to invoice", idempotencyKey: randomUUID() });
      const cut = await request(operations, `${pieces}/${bound.id}/cut`, "POST", { revision: bound.revision, lengthInches: 30, label: "PROVENANCE-EXPENSIVE-CUT", idempotencyKey: randomUUID() }, 201);
      assert.deepEqual([cut.piece.costAllocations[0].quantity, cut.child.costAllocations[0].quantity], [75, 25]);
      assert.equal(cut.child.costAllocations[0].sourceMovementId, expensive.id);
      const { piece: moved } = await request(operations, `${pieces}/${cut.child.id}/move`, "POST", { revision: cut.child.revision, destinationWarehouseId: destination.id, binId: arrival.id, confirmedAtDestination: true, idempotencyKey: randomUUID() });
      assert.equal(moved.costAllocations[0].sourceMovementId, expensive.id);
      assert.notEqual(moved.costAllocations[0].layerId, expensive.costAllocations[0].layerId);
      const expensiveIssue = await issue(cut.piece);
      assert.equal(await cost(expensiveIssue.id), 150);
      assert.equal(expensiveIssue.costAllocations[0].sourceMovementId, expensive.id);
      assert.equal(boundCheap.costAllocations[0].sourceMovementId, cheap.id);

      // Pooled FIFO must skip the older cheap layer reserved by its physical roll.
      const loose = await receive(50, "3");
      const looseIssue = await request(operations, movements, "POST", { ...stock, kind: "consume", quantity: 50, jobId, reason: "Unlabeled loose stock", idempotencyKey: randomUUID() }, 201);
      assert.equal(await cost(looseIssue.id), 150);
      assert.equal(looseIssue.costAllocations[0].sourceMovementId, loose.id);

      // Simulate an issued pre-migration label. Its original issue remains the
      // return credit authority even though its physical cost binding is unknown.
      await database.query("UPDATE physical_stock_pieces SET cost_allocations=NULL,cost_reviewed_by=NULL,cost_reviewed_at=NULL WHERE id=$1", [bound.id]);
      const [historical] = (await request(operations, `${pieces}?productId=${product.id}&status=issued`)).pieces;
      const credit = await request(operations, movements, "POST", { ...stock, kind: "return", quantity: 30, jobId, physicalPieceId: historical.id, pieceRevision: historical.revision, returnOfMovementId: expensiveIssue.id, returnLengthInches: 36, reason: "Measured historical remnant", idempotencyKey: randomUUID() }, 201);
      assert.equal(await cost(credit.id), -60);
      const returned = (await request(operations, `${pieces}?productId=${product.id}&status=available`)).pieces.find(({ id }) => id === bound.id);
      assert.equal(returned.costAllocations, null);
      await request(operations, movements, "POST", { ...stock, kind: "consume", quantity: returned.quantity, jobId, physicalPieceId: returned.id, pieceRevision: returned.revision, reason: "Needs source review", idempotencyKey: randomUUID() }, 409);
      const { piece: rebound } = await request(owner, `${pieces}/${returned.id}/bind-cost`, "POST", { revision: returned.revision, sourceLayerId: credit.costAllocations[0].layerId, note: "Reviewed original issue and measured return", idempotencyKey: randomUUID() });
      const reissued = await issue(rebound);
      assert.equal(await cost(reissued.id), 60);
      assert.equal(reissued.costAllocations[0].sourceMovementId, expensive.id);
      const history = await request(owner, `${pieces}/${returned.id}/history`);
      assert.equal(history.filter(({ action }) => action === "cost_bound").length, 2);
      const totals = (await database.query("SELECT sum(m.quantity) AS quantity,sum((CASE WHEN m.quantity<0 THEN -1 ELSE 1 END)*c.quantity*c.\"unitCost\") AS value FROM inventory_movements m LEFT JOIN LATERAL jsonb_to_recordset(m.cost_allocations) AS c(quantity numeric,\"unitCost\" numeric) ON true WHERE m.product_id=$1", [product.id])).rows[0];
      assert.equal(Number(totals.quantity), 125); assert.equal(Number(totals.value), 150);
      await assert.rejects(database.query("UPDATE physical_stock_pieces SET cost_reviewed_by=NULL WHERE id=$1", [boundCheap.id]), /physical_stock_pieces_cost_review_valid/);
    });
    await run("owner-reviewed unpriced physical stock records actual value without duplicating quantity", async () => {
      const pieces = "/inventory/physical-pieces", movements = "/inventory/movements";
      const warehouse = await request(operations, "/inventory/warehouses", "POST", { name: "Opening piece review" }, 201);
      const product = await request(operations, "/products", "POST", { name: "Unpriced historical roll", sku: "OPENING-PIECE-COST", category: "Carpet", unit: "sqft", cost: 99 }, 201);
      const stock = { productId: product.id, warehouseId: warehouse.id, binId: null };
      await request(operations, movements, "POST", { ...stock, kind: "receipt", quantity: 100, reason: "Historical stock with no known rate", idempotencyKey: randomUUID() }, 201);
      const { piece } = await request(operations, pieces, "POST", { ...stock, kind: "Roll", label: "OPENING-REVIEW-ROLL", widthInches: 120, lengthInches: 60, idempotencyKey: randomUUID() }, 201);
      await request(operations, movements, "POST", { ...stock, kind: "consume", quantity: 10, jobId, reason: "Ambiguous loose costs", idempotencyKey: randomUUID() }, 409);
      await request(owner, `${pieces}/${piece.id}/bind-cost`, "POST", { revision: piece.revision, reviewedUnitCost: "NaN", note: "Invalid review", idempotencyKey: randomUUID() }, 400);
      const data = { revision: piece.revision, reviewedUnitCost: "4.250001", note: "Owner verified original paid invoice", idempotencyKey: randomUUID() };
      const [{ piece: reviewed }, retried] = await Promise.all([request(owner, `${pieces}/${piece.id}/bind-cost`, "POST", data), request(owner, `${pieces}/${piece.id}/bind-cost`, "POST", data)]);
      assert.equal(reviewed.id, retried.piece.id);
      const ledger = (await database.query("SELECT sum(quantity) AS quantity,count(*) FILTER (WHERE quantity=0 AND cost_allocations IS NOT NULL) AS reviews FROM inventory_movements WHERE product_id=$1", [product.id])).rows[0];
      assert.equal(ledger.quantity, 100); assert.equal(ledger.reviews, "1");
      const issued = await request(operations, movements, "POST", { ...stock, kind: "consume", quantity: 50, jobId, physicalPieceId: reviewed.id, pieceRevision: reviewed.revision, reason: "Issue reviewed actual opening cost", idempotencyKey: randomUUID() }, 201);
      assert.equal(issued.costAllocations[0].source, "reviewed_opening");
      assert.equal(Number((await database.query("SELECT cost FROM material_usage WHERE movement_id=$1", [issued.id])).rows[0].cost), 212.5);
    });
    await run("damaged purchase receipts keep rejected quantities open and outside inventory", async () => {
      const purchase = "/inventory/purchase-orders";
      const warehouse = await request(operations, "/inventory/warehouses", "POST", { name: "Damage inspection fixture" }, 201);
      const acceptedBin = await request(operations, "/inventory/bins", "POST", { warehouseId: warehouse.id, code: "GOOD" }, 201);
      const product = await request(operations, "/products", "POST", {
        name: "Damage fixture cartons", sku: "PO-DAMAGE-FIXTURE", category: "Tile", unit: "box", cost: 75,
      }, 201);
      const draft = await request(operations, purchase, "POST", { supplier: "Damage fixture vendor", warehouseId: warehouse.id, lines: [{ productId: product.id, quantity: 10, unitCost: "17.25" }] }, 201);
      const path = `${purchase}/${draft.id}`;
      const ordered = await request(operations, path, "PATCH", { revision: draft.revision, status: "Ordered" });
      const lineId = ordered.lines[0].id;
      const post = (body, status = 201) => request(operations, `${path}/receive`, "POST", body, status);
      const damageOnly = {
        revision: ordered.revision, idempotencyKey: randomUUID(), reference: "DAMAGED-A",
        lines: [{ lineId, quantity: 0, damagedQuantity: 2, damageNote: "  Cartons crushed  ", binId: null }],
      };
      await request(sales, `${path}/receive`, "POST", damageOnly, 403);
      await post({ ...damageOnly, lines: [{ ...damageOnly.lines[0], quantity: 4, damagedQuantity: 7 }] }, 409);
      await post({ ...damageOnly, lines: [{ ...damageOnly.lines[0], lineId: "different-order-line" }] }, 400);
      await post({ ...damageOnly, lines: [{ ...damageOnly.lines[0], damagedQuantity: -1 }] }, 400);
      await post({ ...damageOnly, lines: [{ ...damageOnly.lines[0], binId: acceptedBin.id }] }, 400);
      assert.deepEqual(await request(operations, `${path}/receipts`), []);
      const [recorded, retried] = await Promise.all([post(damageOnly), post(damageOnly)]);
      assert.equal(recorded.receipt.id, retried.receipt.id);
      assert.equal(recorded.order.revision, ordered.revision + 1);
      assert.equal(recorded.order.status, "Ordered");
      assert.equal(recorded.order.lines[0].receivedQuantity, 0);
      const [{ quantity: accepted, damagedQuantity, damageNote, movementId, unitCost, productId }] = recorded.receipt.lines;
      assert.deepEqual({ accepted, damagedQuantity, damageNote, movementId, unitCost, productId }, {
        accepted: 0, damagedQuantity: 2, damageNote: "Cartons crushed", movementId: null, unitCost: null, productId: product.id,
      });
      assert.deepEqual(await request(operations, `/inventory/bin-stock?productId=${product.id}`), []);
      await post({ ...damageOnly, lines: [{ ...damageOnly.lines[0], damageNote: "Changed note" }] }, 409);

      const mixed = await post({ revision: recorded.order.revision, idempotencyKey: randomUUID(), lines: [
        { lineId, quantity: 4, damagedQuantity: 1, binId: acceptedBin.id, unitCost: "16.50" },
      ] });
      assert.equal(mixed.order.status, "Partially received");
      assert.equal(mixed.order.lines[0].receivedQuantity, 4);
      assert.equal(mixed.receipt.lines[0].damagedQuantity, 1);
      assert.equal(mixed.receipt.lines[0].unitCost, "16.500000");

      const cleanInput = { revision: mixed.order.revision, idempotencyKey: randomUUID(), reference: "REPLACEMENTS", lines: [{ lineId, quantity: 6, binId: acceptedBin.id }] };
      const replacement = await post(cleanInput);
      const oldHash = createHash("sha256").update(JSON.stringify([cleanInput.reference, cleanInput.lines])).digest("hex");
      assert.equal((await database.query("SELECT request_hash FROM purchase_receipts WHERE id=$1", [replacement.receipt.id])).rows[0].request_hash, oldHash);
      assert.equal((await post(cleanInput)).receipt.id, replacement.receipt.id);
      assert.equal(replacement.order.status, "Received");
      const history = await request(operations, `${path}/receipts`);
      assert.equal(history.length, 3);
      assert.equal(history.reduce((total, receipt) => total + receipt.lines[0].damagedQuantity, 0), 3);
      const stock = await request(operations, `/inventory/bin-stock?productId=${product.id}`);
      assert.equal(stock[0].onHand, 10);
      const issue = await request(operations, "/inventory/movements", "POST", {
        productId: product.id, jobId, warehouseId: warehouse.id, binId: acceptedBin.id, kind: "consume", quantity: 10,
        reason: "Issue accepted cartons only", idempotencyKey: randomUUID(),
      }, 201);
      assert.equal((await database.query("SELECT cost FROM material_usage WHERE movement_id=$1", [issue.id])).rows[0].cost, 169.5);
    });
    await run("catalog CSV imports opening counts atomically and protects existing SKUs", async () => {
      const route = "/products/catalog-import";
      const csv = [
        "internal_sku,name,category,unit,unit_cost,sale_price,supplier,warehouse,on_hand,coverage_per_unit,source_item_id",
        '00014,"Vinyl, slate",Vinyl Tile,box,48,75,Fixture Supply,Fixture North,30,20,',
        '00014,"Vinyl, slate",Vinyl Tile,box,48,75,Fixture Supply,fixture south,20,20,',
        ",Fixture floor,Tile,sqft,2.50,5,,,,,floors:00015",
      ].join("\n");
      await request(sales, `${route}/preview`, "POST", { csv }, 403);
      const invalidCsv = `${csv}\n00016,Unknown location,Tile,box,1,2,,Missing warehouse,9,,`;
      const invalid = await request(operations, `${route}/preview`, "POST", { csv: invalidCsv });
      assert.equal(invalid.rows.at(-1).status, "error");
      await request(operations, route, "POST", { csv: invalidCsv, previewKey: invalid.previewKey }, 400);
      assert.equal((await request(operations, "/products")).some((product) => product.sku === "00014"), false);

      const preview = await request(operations, `${route}/preview`, "POST", { csv });
      assert.deepEqual(preview.rows.map((row) => row.status), ["new", "new", "new"]);
      assert.equal(preview.newProducts, 2);
      assert.match(preview.rows[2].sku, /^SKU-[0-9A-F]{16}$/);
      await request(operations, route, "POST", { csv: csv.replace("Fixture floor", "Changed floor"), previewKey: preview.previewKey }, 409);
      const attempt = () => fetch(base + route, {
        method: "POST", headers: { "Content-Type": "application/json", Cookie: operations.cookie, "x-csrf-token": operations.csrf },
        body: JSON.stringify({ csv, previewKey: preview.previewKey }),
      });
      const concurrently = await Promise.all([attempt(), attempt()]);
      assert.deepEqual(concurrently.map((response) => response.status).sort(), [201, 409]);
      assert.deepEqual(await concurrently.find((response) => response.status === 201).json(), { created: 2 });
      const products = await request(operations, "/products");
      const stockProduct = products.find((product) => product.sku === "00014");
      assert.equal(stockProduct.coveragePerUnit, 20);
      const stock = (await request(operations, "/inventory/summary")).find((row) => row.productId === stockProduct.id);
      assert.equal(stock.onHand, 50);
      assert.deepEqual(stock.locations.map((row) => row.onHand).sort((a, b) => a - b), [0, 20, 30]);
      const queue = await database.query("select status from quickbooks_sync_jobs where local_id=$1 and entity_type='item'", [stockProduct.id]);
      assert.deepEqual(queue.rows, [{ status: "pending_approval" }]);
      const repeat = await request(operations, `${route}/preview`, "POST", { csv });
      assert.equal(repeat.newProducts, 0);
      assert.ok(repeat.rows.every((row) => row.status === "existing"));
      assert.deepEqual(await request(operations, route, "POST", { csv, previewKey: repeat.previewKey }), { created: 0 });
      await request(operations, "/products", "POST", { name: "Duplicate", sku: " 00014 ", category: "Tile", unit: "box" }, 409);
      const other = products.find((product) => product.sku === preview.rows[2].sku);
      await request(operations, `/products/${other.id}`, "PATCH", { sku: "00014", revision: other.revision }, 409);
    });
    await run("supplier crosswalk approvals persist mappings and dated costs without changing the catalog", async () => {
      const box = await request(owner, "/products", "POST", { name: "Supplier fixture boxes", sku: "KF-001", category: "Tile", unit: "box", cost: 10 }, 201);
      const area = await request(owner, "/products", "POST", { name: "Supplier fixture roll", sku: "KF-002", category: "Carpet", unit: "sqft", cost: 2 }, 201);
      const route = "/inventory/supplier-crosswalk/approve";
      const row = { productId: box.id, productSku: box.sku, supplier: "Fixture Supply", supplierSku: "00042", manufacturerPartNumber: "080081", unit: box.unit, unitCost: "17.324125" };
      const input = { effectiveOn: "2026-11-19", source: "Fixture vendor agreement", rows: [row] };
      await request(operations, route, "POST", input, 403);
      await request(sales, "/inventory/supplier-crosswalk", "GET", undefined, 403);
      await request(owner, route, "POST", { ...input, rows: [row, { ...row, supplier: "fixture supply" }] }, 400);
      assert.deepEqual(await request(owner, route, "POST", input, 201), { aliasesAdded: 1, pricesAdded: 1, alreadyApproved: 0 });
      assert.deepEqual(await request(owner, route, "POST", { ...input, rows: [{ ...row, supplier: "FIXTURE SUPPLY" }] }), { aliasesAdded: 0, pricesAdded: 0, alreadyApproved: 1 });
      await request(owner, route, "POST", { ...input, rows: [{ ...row, unitCost: "17.324126" }] }, 409);
      await request(owner, route, "POST", { ...input, rows: [{ ...row, productId: area.id, productSku: area.sku, unit: area.unit }] }, 409);
      await request(owner, route, "POST", { ...input, effectiveOn: "2026-12-01", source: "Future fixture agreement", rows: [{ ...row, unitCost: "18" }] }, 201);
      const alias = (await request(operations, "/inventory/supplier-crosswalk")).find((entry) => entry.supplier === row.supplier && entry.supplierSku === row.supplierSku);
      assert.equal(alias.supplierSku, "00042"); assert.equal(alias.manufacturerPartNumber, "080081");
      assert.equal(alias.latestPrice.unitCost, "18.000000"); assert.equal(alias.latestPrice.source, "Future fixture agreement");
      const currentAlias = (await request(operations, "/inventory/supplier-crosswalk?asOf=2026-11-20")).find((entry) => entry.id === alias.id);
      assert.equal(currentAlias.latestPrice.unitCost, "17.324125");
      assert.equal(currentAlias.latestPrice.effectiveOn, "2026-11-19");
      const beforeAgreement = (await request(operations, "/inventory/supplier-crosswalk?asOf=2026-11-18")).find((entry) => entry.id === alias.id);
      assert.equal(beforeAgreement.latestPrice, null);
      await request(operations, "/inventory/supplier-crosswalk?asOf=invalid", "GET", undefined, 400);
      assert.equal((await database.query("SELECT count(*)::int AS count FROM supplier_buy_prices WHERE alias_id=$1", [alias.id])).rows[0].count, 2);
      assert.equal((await database.query("SELECT cost FROM products WHERE id=$1", [box.id])).rows[0].cost, box.cost);

      const bills = "/quickbooks/vendor-bills";
      const supplierBill = { mode: "simulated", supplier: "Fixture Supply", billNumber: "FIXTURE-009", billDate: "2026-11-20", billTotal: "18.50", lines: [{ supplierSku: "00042", unit: "box", quantity: "1", unitCost: "18.50" }] };
      await request(owner, route, "POST", { ...input, rows: [{ ...row, supplier: "Other fixture supplier", productId: area.id, productSku: area.sku, unit: area.unit, unitCost: "2" }] }, 201);
      const manufacturerBill = { ...supplierBill, billNumber: "FIXTURE-MFR-009", productCodeType: "manufacturer_part_number",
        lines: [{ ...supplierBill.lines[0], supplierSku: "080081" }] };
      await request(operations, `${bills}/preview`, "POST", manufacturerBill, 403);
      const manufacturerPreview = await request(owner, `${bills}/preview`, "POST", manufacturerBill);
      assert.equal(manufacturerPreview.lines[0].internalSku, box.sku, "manufacturer codes are scoped to the selected supplier");
      assert.equal(manufacturerPreview.lines[0].supplierSku, row.supplierSku);
      assert.deepEqual(manufacturerPreview.lines[0].sourceCode, { type: "manufacturer_part_number", value: "080081" });
      assert.equal(manufacturerPreview.lines[0].expectedUnitCost, "17.324125", "the bill date still controls negotiated pricing");
      assert.equal(manufacturerPreview.quickBooksBill.Line[0].ItemBasedExpenseLineDetail.ItemRef.value, `SIM-${box.id}`);
      await request(owner, `${bills}/preview`, "POST", { ...manufacturerBill, lines: [{ ...manufacturerBill.lines[0], supplierSku: "80081" }] }, 409);
      await request(owner, `${bills}/preview`, "POST", { ...manufacturerBill, productCodeType: "guess" }, 400);
      const internalBill = { ...manufacturerBill, productCodeType: "internal_sku", lines: [{ ...manufacturerBill.lines[0], supplierSku: box.sku }] };
      const internalPreview = await request(owner, `${bills}/preview`, "POST", internalBill);
      assert.equal(internalPreview.lines[0].internalSku, box.sku);
      assert.equal(internalPreview.lines[0].expectedUnitCost, manufacturerPreview.lines[0].expectedUnitCost);
      assert.notEqual(internalPreview.fingerprint, manufacturerPreview.fingerprint, "approval binds the source-code interpretation");
      await request(owner, bills, "POST", { ...internalBill, fingerprint: manufacturerPreview.fingerprint }, 409);
      await request(owner, route, "POST", { ...input, rows: [{ ...row, supplierSku: "00042-ALT", productId: area.id, productSku: area.sku, unit: area.unit, unitCost: "2" }] }, 201);
      await request(owner, `${bills}/preview`, "POST", manufacturerBill, 409);
      await request(operations, `${bills}/preview`, "POST", supplierBill, 403);
      await request(owner, `${bills}/preview`, "POST", { ...supplierBill, mode: "sandbox", vendorId: "22" }, 409);
      const reviewed = await request(owner, `${bills}/preview`, "POST", supplierBill);
      assert.equal(reviewed.lines[0].expectedUnitCost, "17.324125");
      assert.equal(reviewed.lines[0].priceEffectiveOn, "2026-11-19");
      assert.equal(reviewed.lines[0].priceDiffers, true, "compare against the effective rate, not the future rate");
      const prepared = { ...supplierBill, fingerprint: reviewed.fingerprint };
      const staged = await request(owner, bills, "POST", prepared, 201);
      assert.equal((await request(owner, bills, "POST", prepared)).id, staged.id);
      assert.deepEqual(await request(owner, "/quickbooks/queue/approve", "POST", { ids: [staged.id] }), []);
      assert.equal((await request(owner, `${bills}/${staged.id}/approve`, "POST")).status, "demo_completed");
      assert.match((await request(owner, `${bills}/${staged.id}/approve`, "POST")).payload.postedId, /^SIM-BILL-/);
      assert.equal((await request(owner, bills)).length, 1);
      assert.equal((await database.query("SELECT quantity_on_hand FROM products WHERE id=$1", [box.id])).rows[0].quantity_on_hand, 0);
    });
    await run("dated supplier purchase-unit approvals preserve quoted cents and post the equivalent stock quantity", async () => {
      const approve = "/inventory/supplier-crosswalk/approve";
      const product = await request(owner, "/products", "POST", {
        name: "Supplier pack conversion carpet", sku: "CONV-FIXTURE", category: "Carpet", unit: "sqft", cost: 2,
      }, 201);
      const row = {
        productId: product.id, productSku: product.sku, supplier: "Conversion fixture supplier", supplierSku: "00078",
        unit: "box", stockUnit: "sqft", unitCost: "37.99", stockUnitsPerBuyUnit: "24",
      };
      const approval = { effectiveOn: "2026-11-19", source: "Fixture pack agreement", rows: [row] };
      await request(owner, approve, "POST", { ...approval, rows: [{ ...row, stockUnitsPerBuyUnit: undefined }] }, 409);
      await request(owner, approve, "POST", { ...approval, rows: [{ ...row, stockUnit: "box" }] }, 409);
      await request(owner, approve, "POST", approval, 201);
      await request(owner, approve, "POST", { ...approval, rows: [{ ...row, stockUnitsPerBuyUnit: "48" }] }, 409);
      await request(owner, approve, "POST", { ...approval, effectiveOn: "2026-12-01", rows: [{ ...row, stockUnitsPerBuyUnit: "48" }] }, 201);

      const rates = await request(operations, "/inventory/supplier-crosswalk?asOf=2026-11-20");
      assert.equal(rates.find((rate) => rate.supplier === row.supplier).latestPrice.stockUnitsPerBuyUnit, "24.000000");
      const bills = "/quickbooks/vendor-bills";
      const invoice = { mode: "simulated", supplier: row.supplier, billNumber: "CONV-22", billDate: "2026-11-20", billTotal: "75.98",
        lines: [{ supplierSku: row.supplierSku, unit: "box", quantity: "2", unitCost: "37.99" }],
      };
      const preview = await request(owner, `${bills}/preview`, "POST", invoice);
      assert.equal(preview.totalCents, 7598);
      assert.deepEqual(preview.lines[0].stockLine, { quantity: "48", unitCost: "1.582917", unit: "sqft" });
      assert.equal(preview.lines[0].quantity, "2");
      assert.equal(preview.quickBooksBill.Line[0].Amount, 75.98);
      assert.equal(preview.quickBooksBill.Line[0].ItemBasedExpenseLineDetail.Qty, 48);
      assert.equal(preview.quickBooksBill.Line[0].ItemBasedExpenseLineDetail.UnitPrice, 1.582917);
      await request(owner, `${bills}/preview`, "POST", { ...invoice, billTotal: "3799000.00", lines: [{ ...invoice.lines[0], quantity: "100000" }] }, 409);
      assert.equal((await database.query("SELECT quantity_on_hand FROM products WHERE id=$1", [product.id])).rows[0].quantity_on_hand, 0);
    });
    await run("supplier bills can be reviewed on the normal runtime without a QuickBooks connection", async () => {
      const reviewPort = await unusedPort();
      const reviewBase = `http://127.0.0.1:${reviewPort}/api`;
      const reviewServer = spawn(process.execPath, [path.join(root, `artifacts/api-server/${testAdapter ? "dist-test" : "dist"}/index.mjs`)], {
        cwd: root, windowsHide: true, stdio: "ignore",
        env: { ...apiEnvironment, NODE_ENV: "production", DEMO_MODE: "false", PORT: String(reviewPort), APP_BASE_URL: `http://127.0.0.1:${reviewPort}` },
      });
      try {
        let ready = false;
        for (let attempt = 0; attempt < 100 && reviewServer.exitCode === null; attempt++) {
          try { ready = (await fetch(`${reviewBase}/healthz`)).ok; } catch {}
          if (ready) break;
          await sleep(100);
        }
        assert.ok(ready, "Non-demo test runtime started");
        const bills = "/quickbooks/vendor-bills";
        const input = { mode: "review", supplier: "Fixture Supply", billNumber: "FIXTURE-REVIEW-01", billDate: "2026-11-20", billTotal: "37.00", lines: [{ supplierSku: "00042", unit: "box", quantity: "2", unitCost: "18.50" }] };
        await request(owner, `${bills}/preview`, "POST", input, 409);
        await request(operations, `${bills}/preview`, "POST", input, 403, reviewBase);
        await request(owner, `${bills}/preview`, "POST", { ...input, billTotal: "38.00" }, 409, reviewBase);
        const preview = await request(owner, `${bills}/preview`, "POST", input, 200, reviewBase);
        assert.equal(preview.totalCents, 3700);
        assert.equal(preview.lines[0].internalSku, "KF-001");
        assert.equal(preview.lines[0].expectedUnitCost, "17.324125");
        assert.equal(preview.priceDiffers, true);
        assert.equal("quickBooksBill" in preview, false);
        const staged = await request(owner, bills, "POST", { ...input, fingerprint: preview.fingerprint }, 201, reviewBase);
        assert.equal(staged.status, "pending_approval");
        const reviewed = await request(owner, `${bills}/${staged.id}/approve`, "POST", undefined, 200, reviewBase);
        assert.equal(reviewed.status, "reviewed");
        assert.ok(reviewed.approvedBy && reviewed.completedAt);
        assert.equal("postedId" in reviewed.payload, false);
        const replay = await request(owner, `${bills}/${staged.id}/approve`, "POST", undefined, 200, reviewBase);
        assert.equal(replay.approvedAt, reviewed.approvedAt);
        const history = await request(owner, `${bills}?mode=review`, "GET", undefined, 200, reviewBase);
        assert.deepEqual(history.map((bill) => bill.id), [reviewed.id]);
      } finally {
        await stop(reviewServer);
      }
    });
    await run("callback costs and crew-linked actual labor reload with valid relationships", async () => {
      const callback = await request(operations, "/callbacks", "POST", { jobId, reason: "Fixture touch-up", assignedTo: "Test crew" }, 201);
      const context = await request(operations, `/jobs/${jobId}/entry-context`);
      assert.ok(context.crews.length); assert.ok(context.bookings.length);
      const booking = context.bookings[0];
      const createdLabor = await request(operations, `/jobs/${jobId}/labor`, "POST", { date: "2026-10-26", crew: "Test crew", crewId: booking.crewId, bookingId: booking.id, callbackId: callback.id, hours: 2, notes: "Touch-up visit" }, 201);
      const labor = await request(operations, `/jobs/${jobId}/labor`); assert.equal(labor[0].crewId, booking.crewId); assert.equal(labor[0].callbackId, callback.id); assert.equal(labor[0].hours, 2);
      await request(operations, "/jobs/other-job/labor", "POST", { date: "2026-10-26", crew: "Test crew", crewId: booking.crewId, bookingId: booking.id, hours: 1 }, 400);
      let reviewed = createdLabor;
      for (const workerType of ["Employee", "Vendor"]) {
        const terms = { revision: reviewed.revision, singleWorkerConfirmed: true, workerType, workerExternalId: "123", workerName: "Fictional reviewed worker", serviceItemExternalId: "456", hourlyCost: 25.25 };
        await request(operations, `/jobs/${jobId}/labor/${reviewed.id}/accounting`, "PATCH", terms, 403);
        reviewed = await request(owner, `/jobs/${jobId}/labor/${reviewed.id}/accounting`, "PATCH", terms);
        assert.equal(reviewed.workerType, workerType); assert.equal(reviewed.costReviewed, true);
        const reloaded = (await request(operations, `/jobs/${jobId}/labor`)).find(row => row.id === reviewed.id);
        assert.equal(reloaded.workerType, undefined); assert.equal(reloaded.hourlyCost, undefined); assert.equal(reloaded.hours, 2);
        const ownerReloaded = (await request(owner, `/jobs/${jobId}/labor`)).find(row => row.id === reviewed.id);
        assert.equal(ownerReloaded.workerType, workerType); assert.equal(ownerReloaded.hourlyCost, 25.25); assert.equal(ownerReloaded.hours, 2);
      }
      await request(operations, `/jobs/${jobId}/material-usage`, "POST", { material: "Touch-up supplies", quantity: 1, cost: 7, callbackId: callback.id }, 201);
      const movement = { productId: "box-product", jobId, callbackId: callback.id, kind: "consume", quantity: 1, reason: "Touch-up material", idempotencyKey: randomUUID() };
      await request(operations, "/inventory/movements", "POST", movement, 201);
      await request(operations, "/inventory/movements", "POST", movement, 201);
      await request(operations, "/inventory/movements", "POST", { ...movement, callbackId: undefined }, 409);
      const reservation = (await request(operations, "/inventory/reservations")).find(row => row.jobId === jobId && row.status === "Consumed");
      await request(operations, `/inventory/reservations/${reservation.id}`, "PATCH", { revision: reservation.revision, status: "Consumed", callbackId: callback.id }, 409);
      await request(operations, "/inventory/movements", "POST", { productId: "box-product", kind: "receipt", quantity: 1, reason: "Receipt", overrideReason: "Cannot claim owner override", idempotencyKey: randomUUID() }, 403);
      const usage = (await request(operations, `/jobs/${jobId}/material-usage`)).filter(row => row.callbackId === callback.id);
      assert.equal(usage.reduce((sum, row) => sum + row.cost, 0), 17);
      await request(operations, "/jobs/other-job/material-usage", "POST", { material: "Wrong callback", quantity: 1, cost: 7, callbackId: callback.id }, 400);
      await request(operations, `/callbacks/${callback.id}`, "PATCH", { status: "Resolved" });
      assert.ok((await request(operations, "/callbacks")).find(row => row.id === callback.id).resolvedAt);
      const metrics = await request(owner, "/metrics?from=2026-10-26&to=2026-10-27");
      assert.equal(metrics.capacityHours, 8); assert.equal(metrics.plannedLaborHours, 4); assert.equal(metrics.actualLaborHours, 2);
      assert.equal(metrics.scheduledUtilization, 50); assert.equal(metrics.actualUtilization, 25);
      assert.equal(metrics.callbacksOpen, 0); assert.equal(metrics.timezone, "America/New_York");
    });
    await run("operational KPI reports use recorded commitments, current invoice balances, and inventory movement windows", async () => {
      const original = await request(owner, "/metrics");
      assert.deepEqual(original.inventoryActivity.map(window => window.days), [30, 60, 90]);
      assert.ok(original.inventoryActivity[2].receipts >= original.inventoryActivity[0].receipts);
      assert.ok(original.inventoryActivity[0].movements > 0);
      const yesterday = new Date(`${original.asOfDate}T00:00:00Z`);
      yesterday.setUTCDate(yesterday.getUTCDate() - 1);
      const pastDate = yesterday.toISOString().slice(0, 10);
      const fixtureJob = randomUUID();
      await database.query("INSERT INTO jobs (id,job_number,customer_name,flooring_type,material_status,priority_level,risk_level,status,created_at,updated_at) VALUES ($1,'J-KPI-1','Recorded commitment fixture','Tile','Received','Medium','Low','Approved',$2,$2)", [fixtureJob, new Date().toISOString()]);
      const path = `/jobs/${fixtureJob}/committed-completion`;
      await request(operations, path, "PUT", { date: original.asOfDate, revision: 1 }, 403);
      await request(owner, path, "PUT", { date: "2026-02-31", revision: 1 }, 400);
      const first = await request(owner, path, "PUT", { date: original.asOfDate, revision: 1 });
      assert.equal(first.revision, 2);
      await request(owner, path, "PUT", { date: pastDate, revision: 1 }, 409);
      const changed = await request(owner, path, "PUT", { date: pastDate, revision: first.revision });
      assert.equal(changed.date, pastDate);
      assert.equal((await request(owner, `/jobs/${fixtureJob}`)).committedCompletionDate, pastDate);
      const history = await database.query("SELECT details FROM audit_events WHERE entity_id=$1 AND action='job.completion_commitment_changed' ORDER BY details->>'previousDate' NULLS FIRST", [fixtureJob]);
      assert.equal(history.rows.length, 2);
      assert.equal(history.rows[1].details.previousDate, original.asOfDate);
      const stocked = await request(operations, "/products", "POST", { name: "Report stocked fixture", sku: "KPI-TILE-1", category: "Tile", unit: "box", cost: 5 }, 201);
      const warehouse = await request(operations, "/inventory/warehouses", "POST", { name: "Reports fixture warehouse" }, 201);
      const movement = { productId: stocked.id, warehouseId: warehouse.id, reason: "Net usage fixture" };
      const move = (kind, quantity, extra = {}) => request(operations, "/inventory/movements", "POST", { ...movement, ...extra, kind, quantity, idempotencyKey: randomUUID() }, 201);
      await move("receipt", 12);
      const issue = await move("consume", 4, { jobId: fixtureJob });
      await move("return", 1, { jobId: fixtureJob, returnOfMovementId: issue.id });
      const completedAt = new Date().toISOString();
      const quote = [{ id: randomUUID(), name: stocked.name, productId: stocked.id, unit: "box", quantity: 6, unitPrice: 11 }];
      await database.query("INSERT INTO proposals (id,job_id,customer_name,flooring_type,status,accepted_at,created_at,line_items,estimated_price) VALUES ($1,$2,'Recorded commitment fixture','Tile','Accepted',$3,$3,$4,66)", [randomUUID(), fixtureJob, completedAt, JSON.stringify(quote)]);
      await database.query("UPDATE jobs SET status='Completed', completed_at=$2 WHERE id=$1", [fixtureJob, completedAt]);
      await request(owner, path, "PUT", { date: null, revision: changed.revision }, 409);
      await database.query("INSERT INTO invoices (id,invoice_number,job_id,customer_name,total,paid_amount,balance_amount,status,issue_date,due_date,created_at,updated_at) VALUES ($1,'I-KPI-1',$2,'Recorded commitment fixture',200,50,150,'Partial',$3,$3,$4,$4)", [randomUUID(), fixtureJob, pastDate, completedAt]);
      const updated = await request(owner, "/metrics");
      assert.equal(updated.completionTimeliness.committed.late, original.completionTimeliness.committed.late + 1);
      assert.equal(updated.invoiceAging.find(row => row.band === "pastDue1To30").balance, original.invoiceAging.find(row => row.band === "pastDue1To30").balance + 150);
      assert.ok(updated.sourceRecords.invoices.some((row) => row.invoiceNumber === "I-KPI-1" && row.band === "pastDue1To30" && row.balance === 150));
      assert.ok(updated.sourceRecords.completions.some((row) => row.jobId === fixtureJob && row.basis === "committed" && row.outcome === "late"));
      assert.deepEqual(updated.materialUsageReport.rows.find((row) => row.productId === stocked.id), { productId: stocked.id, sku: stocked.sku, productName: stocked.name, unit: "box", approvedQuantity: 6, netIssuedQuantity: 3 });
      const installationJob = randomUUID();
      const start = new Date(Date.now() + 2 * 86_400_000);
      const end = new Date(start.getTime() + 3_600_000);
      const { rows: [crew] } = await database.query("SELECT id FROM crews WHERE active LIMIT 1");
      assert.ok(crew);
      await database.query("INSERT INTO jobs (id,job_number,customer_name,flooring_type,material_status,priority_level,risk_level,status,created_at,updated_at) VALUES ($1,'J-KPI-2','Installation fixture','Tile','Received','Medium','Low','Approved',$2,$2)", [installationJob, completedAt]);
      await database.query("INSERT INTO crew_bookings (id,crew_id,job_id,start_at,end_at,planned_labor_hours,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,1,$6,$6)", [randomUUID(), crew.id, installationJob, start.toISOString(), end.toISOString(), completedAt]);
      const waitingMetrics = await request(owner, "/metrics");
      const waiting = waitingMetrics.installationReadiness;
      assert.equal(waiting.materialsNeedAttention, updated.installationReadiness.materialsNeedAttention + 1);
      assert.ok(waitingMetrics.sourceRecords.installations.some((row) => row.jobId === installationJob && row.status === "materialsNeedAttention" && row.issues.length));
      await database.query("INSERT INTO materials (id,job_id,job_number,customer,flooring_type,received,status) VALUES ($1,$2,'J-KPI-2','Installation fixture','Tile',true,'Received')", [randomUUID(), installationJob]);
      const readyMetrics = await request(owner, "/metrics");
      const ready = readyMetrics.installationReadiness;
      assert.equal(ready.ready, updated.installationReadiness.ready + 1);
      assert.ok(readyMetrics.sourceRecords.installations.some((row) => row.jobId === installationJob && row.status === "ready" && row.issues.length === 0));
      await database.query("INSERT INTO job_materials (id,job_id,product_id,name,quantity,unit,created_at) VALUES ($1,$2,'box-product','Stock shortage fixture',1000000,'box',$3)", [randomUUID(), installationJob, completedAt]);
      const shortage = (await request(owner, "/metrics")).installationReadiness;
      assert.equal(shortage.materialsNeedAttention, waiting.materialsNeedAttention);
      assert.equal(shortage.ready, updated.installationReadiness.ready);
    });
    await run("readiness blocks scheduling and records owner overrides without altering old dates", async () => {
      const job = await request(owner, "/jobs/other-job");
      await request(operations, "/jobs/other-job/transition", "POST", { revision: job.revision, targetStage: "Scheduled" }, 409);
      await request(operations, "/jobs/other-job", "PATCH", { revision: job.revision, status: "Scheduled" }, 409);
      await request(owner, "/auth/persona", "POST", { role: "operations" });
      await request(owner, "/jobs/other-job/transition", "POST", { revision: job.revision, targetStage: "Scheduled", overrideReason: "Preview cannot override" }, 409);
      await request(owner, "/auth/persona", "POST", { role: null });
      await request(owner, "/jobs/other-job/transition", "POST", { revision: job.revision, targetStage: "Scheduled", overrideReason: "Fixture verifies explicit exception audit" });
      assert.equal((await database.query("SELECT count(*)::int AS n FROM audit_events WHERE entity_id='other-job' AND action='job.transition_overridden'")).rows[0].n, 1);
      assert.equal((await database.query("SELECT est_start_date FROM jobs WHERE id='legacy-job'")).rows[0].est_start_date, "2020-01-02");
    });
    await run("customer merge preserves document totals, recipient names and old links", async () => {
      const beforeInvoice = (await database.query("SELECT total,paid_amount,balance_amount,customer_name,invoice_number FROM invoices WHERE id='legacy-invoice'")).rows[0];
      await request(owner, "/customers/legacy%3Ajob%3Alegacy-job/merge", "POST", { targetId: "legacy:job:other-job", revision: 1 });
      assert.deepEqual((await database.query("SELECT total,paid_amount,balance_amount,customer_name,invoice_number FROM invoices WHERE id='legacy-invoice'")).rows[0], beforeInvoice);
      assert.equal((await request(owner, "/customers/legacy%3Ajob%3Alegacy-job")).mergedIntoId, "legacy:job:other-job");
      assert.equal((await database.query("SELECT customer_id FROM invoices WHERE id='legacy-invoice'")).rows[0].customer_id, "legacy:job:other-job");
    });
    await run("nullable customer and site edits validate the effective saved relationship", async () => {
      const a = await request(sales, "/customers", "POST", { name: "Link source" }, 201);
      const b = await request(sales, "/customers", "POST", { name: "Link destination" }, 201);
      const site = await request(sales, `/customers/${a.id}/sites`, "POST", { address: "1 Relationship Way" }, 201);
      await request(sales, `/jobs/${jobId}`, "PATCH", { customerId: a.id, siteId: site.id });
      await request(sales, `/jobs/${jobId}`, "PATCH", { customerId: null }, 400);
      const moved = await request(sales, `/jobs/${jobId}`, "PATCH", { customerId: b.id, siteId: null });
      assert.equal(moved.customerId, b.id); assert.equal(moved.siteId ?? null, null);
      const lead = await request(sales, "/leads", "POST", { customerName: a.name, customerId: a.id, siteId: site.id, flooringInterest: "Tile", estimatedValue: 0, source: "Referral", stage: "New" }, 201);
      await request(sales, `/leads/${lead.id}`, "PATCH", { customerId: null }, 400);
      const changedLead = await request(sales, `/leads/${lead.id}`, "PATCH", { customerId: b.id, siteId: null });
      assert.equal(changedLead.customerId, b.id); assert.equal(changedLead.siteId ?? null, null);
      const source = await request(sales, "/estimate-drafts", "POST", { inputs: { ...draft.inputs, customerId: a.id, siteId: site.id } }, 201);
      const converted = await request(sales, `/estimate-drafts/${source.id}/convert`, "POST", { revision: source.revision, target: "proposal" });
      await request(sales, `/proposals/${converted.proposalId}`, "PATCH", { customerId: null }, 400);
      const changedQuote = await request(sales, `/proposals/${converted.proposalId}`, "PATCH", { customerId: b.id, siteId: null });
      assert.equal(changedQuote.customerId, b.id); assert.equal(changedQuote.siteId ?? null, null);
    });
    await run("site creation cannot race a merge and leave a location on the merged source", async () => {
      const source = await request(owner, "/customers", "POST", { name: "Concurrent source" }, 201);
      const target = await request(owner, "/customers", "POST", { name: "Concurrent target" }, 201);
      const blocker = await connect(connections[0]); let mergeRequest, siteRequest, siteFinished = false;
      const post = (route, body) => fetch(base + route, { method: "POST", headers: { "Content-Type": "application/json", Cookie: owner.cookie, "x-csrf-token": owner.csrf }, body: JSON.stringify(body) });
      try {
        await blocker.query("BEGIN"); await blocker.query("SELECT id FROM customers WHERE id=$1 FOR UPDATE", [source.id]);
        mergeRequest = post(`/customers/${source.id}/merge`, { targetId: target.id, revision: source.revision });
        const waiting = async () => (await database.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%customers%'")).rows[0].n;
        for (let attempt = 0; attempt < 100 && await waiting() < 1; attempt++) await sleep(20);
        assert.ok(await waiting() >= 1, "Merge reached the customer lock");
        siteRequest = post(`/customers/${source.id}/sites`, { address: "2 Concurrent Way" }).then(response => { siteFinished = true; return response; });
        for (let attempt = 0; attempt < 100 && !siteFinished && await waiting() < 2; attempt++) await sleep(20);
        assert.equal(siteFinished, false, "Site creation must hold a customer lock until its insert commits");
        assert.ok(await waiting() >= 2, "Both writes are serialized on the same customer");
        await blocker.query("COMMIT");
        const merged = await mergeRequest, site = await siteRequest;
        assert.equal(merged.status, 200, JSON.stringify(await merged.json()));
        assert.equal(site.status, 404, JSON.stringify(await site.json()));
        assert.equal((await database.query("SELECT count(*)::int AS n FROM customer_sites WHERE customer_id=$1", [source.id])).rows[0].n, 0);
      } finally { await blocker.query("ROLLBACK"); await blocker.end(); await Promise.allSettled([mergeRequest, siteRequest].filter(Boolean)); }
    });
    await run("missing converted draft targets return a conflict without creating duplicate documents", async () => {
      const source = await request(sales, "/estimate-drafts", "POST", { inputs: draft.inputs }, 201);
      const result = await request(sales, `/estimate-drafts/${source.id}/convert`, "POST", { revision: source.revision, target: "proposal" });
      const beforeCount = (await database.query("SELECT count(*)::int AS n FROM proposals")).rows[0].n;
      await database.query("UPDATE estimate_drafts SET converted_proposal_id=$1 WHERE id=$2", [randomUUID(), source.id]);
      try { await request(sales, `/estimate-drafts/${source.id}/convert`, "POST", { revision: source.revision, target: "proposal" }, 409); }
      finally { await database.query("UPDATE estimate_drafts SET converted_proposal_id=$1 WHERE id=$2", [result.proposalId, source.id]); }
      assert.equal((await database.query("SELECT count(*)::int AS n FROM proposals")).rows[0].n, beforeCount);
    });
    await run("historical acceptance dates remain unknown and fractional deposits keep cents", async () => {
      const id = randomUUID(), token = randomUUID();
      await database.query("INSERT INTO proposals (id,customer_id,customer_name,flooring_type,status,estimated_price,deposit_type,deposit_value,share_token,created_at) VALUES ($1,$2,'Historical accepted quote','Tile','Accepted',1234.56,'percent',12.5,$3,'2019-01-01')", [id, customer.id, token]);
      const quote = await request(null, `/public/quotes/${token}`); assert.equal(quote.depositAmount, 154.32);
      const result = await request(sales, `/proposals/${id}/convert`, "POST", {});
      assert.equal(result.job.soldAt ?? null, null); assert.deepEqual(result.job.stageHistory, []);
      assert.deepEqual(result.invoice, { id: result.invoice.id, financialAccess: "restricted" });
      const invoice = (await request(owner, "/invoices")).find(row => row.id === result.invoice.id);
      assert.equal(invoice.total, 1234.56); assert.equal(invoice.paidAmount, 0); assert.equal(invoice.depositAmount, 0);
    });
    await run("job deletion preserves linked history and still permits truly unused draft removal", async () => {
      await request(owner, `/jobs/${jobId}`, "DELETE", undefined, 409);
      await request(owner, "/jobs/legacy-job", "DELETE", undefined, 409);
      const unusedId = randomUUID(), linkedId = randomUUID(), now = new Date().toISOString();
      for (const id of [unusedId, linkedId]) await database.query("INSERT INTO jobs (id,job_number,customer_name,flooring_type,material_status,priority_level,risk_level,status,created_at,updated_at) VALUES ($1,$1,'Unused draft','Tile','Not Ordered','Medium','Low','New Lead',$2,$2)", [id, now]);
      await database.query("INSERT INTO job_callbacks (id,job_id,reason,created_at,updated_at) VALUES ($1,$2,'Retain recorded callback',$3,$3)", [randomUUID(), linkedId, now]);
      const blocked = await request(owner, `/jobs/${linkedId}`, "DELETE", undefined, 409); assert.match(blocked.error, /callbacks/);
      await request(owner, `/jobs/${unusedId}`, "DELETE", undefined, 204);
      assert.equal((await database.query("SELECT count(*)::int AS n FROM jobs WHERE id=ANY($1)", [[jobId, "legacy-job", linkedId]])).rows[0].n, 3);
      assert.equal((await database.query("SELECT count(*)::int AS n FROM job_callbacks WHERE job_id=$1", [linkedId])).rows[0].n, 1);
      const createDraft = () => request(owner, "/jobs", "POST", {
        customerName: "Fictional unused draft", phone: "", email: "", address: "", city: "Knoxville", flooringType: "Carpet",
        rooms: [], squareFootage: 0, crewAssigned: "", materialStatus: "Not Ordered", laborEstimate: 0, materialEstimate: 0,
        estRevenue: 0, estGrossProfit: 0, grossMarginPct: 0, notes: "", priorityLevel: "Low", riskLevel: "Low", status: "New Lead",
      }, 201);
      const automaticDraft = await createDraft();
      await database.query("UPDATE jobs SET actual_revenue=NULL,actual_labor_cost=NULL,actual_material_cost=NULL,actual_add_on_cost=NULL WHERE id=$1", [automaticDraft.id]);
      const generated = (await database.query("SELECT * FROM quickbooks_sync_jobs WHERE local_id=$1", [automaticDraft.id])).rows;
      assert.equal(generated.length, 2); assert.ok(generated.every(row => row.status === "pending_approval" && row.attempts === 0));
      await request(owner, `/jobs/${automaticDraft.id}`, "DELETE", undefined, 204);
      assert.equal((await database.query("SELECT count(*)::int AS n FROM quickbooks_sync_jobs WHERE local_id=$1", [automaticDraft.id])).rows[0].n, 0);
      const audit = (await database.query("SELECT * FROM audit_events WHERE action='job.unused_draft_deleted' AND entity_id=$1", [automaticDraft.id])).rows;
      assert.equal(audit.length, 1); assert.equal(audit[0].details.removedUnapprovedReviewIds.length, 2); assert.ok(audit[0].actor_user_id);
      for (const state of ["approved", "started", "manual"]) {
        const protectedDraft = await createDraft();
        const pending = (await database.query("SELECT id FROM quickbooks_sync_jobs WHERE local_id=$1 ORDER BY id", [protectedDraft.id])).rows[0].id;
        if (state === "approved") await database.query("UPDATE quickbooks_sync_jobs SET status='approved',approved_by='fixture-owner',approved_at=$2 WHERE id=$1", [pending, now]);
        if (state === "started") await database.query("UPDATE quickbooks_sync_jobs SET attempts=1,started_at=$2 WHERE id=$1", [pending, now]);
        if (state === "manual") await database.query("UPDATE quickbooks_sync_jobs SET idempotency_key=$2 WHERE id=$1", [pending, `project:${protectedDraft.id}:create:${'a'.repeat(16)}`]);
        await request(owner, `/jobs/${protectedDraft.id}`, "DELETE", undefined, 409);
        assert.equal((await database.query("SELECT count(*)::int AS n FROM jobs WHERE id=$1", [protectedDraft.id])).rows[0].n, 1);
        assert.equal((await database.query("SELECT count(*)::int AS n FROM quickbooks_sync_jobs WHERE local_id=$1", [protectedDraft.id])).rows[0].n, 2, "blocked deletion rolls back removal of other untouched suggestions");
      }
    });
    await run("customer accounting approval locks its source before the queue to avoid draft deletion deadlocks", async () => {
      const sourceId = randomUUID(), queueId = randomUUID(), companyId = randomUUID(), now = new Date().toISOString();
      assert.equal((await database.query("SELECT count(*)::int AS n FROM quickbooks_connections WHERE status='connected'")).rows[0].n, 0, "isolated fixture must not contain a live company");
      await database.query("INSERT INTO jobs (id,job_number,customer_name,flooring_type,material_status,priority_level,risk_level,status,created_at,updated_at) VALUES ($1,$1,'','Tile','Not Ordered','Medium','Low','New Lead',$2,$2)", [sourceId, now]);
      await database.query("INSERT INTO quickbooks_sync_jobs (id,idempotency_key,entity_type,local_id,action,created_at,updated_at) VALUES ($1,$2,'customer',$3,'create',$4,$4)", [queueId, `customer:${sourceId}:create:${'b'.repeat(20)}`, sourceId, now]);
      await database.query("INSERT INTO quickbooks_connections (id,realm_id,encrypted_access_token,encrypted_refresh_token,access_token_expires_at,refresh_token_expires_at,created_at,updated_at) VALUES ($1,$1,'synthetic-unusable','synthetic-unusable',$2,$2,$2,$2)", [companyId, now]);
      const blocker = await connect(connections[0]); let approval;
      try {
        await blocker.query("BEGIN"); await blocker.query("SELECT id FROM jobs WHERE id=$1 FOR UPDATE", [sourceId]);
        approval = fetch(`${base}/quickbooks/queue/approve`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: owner.cookie, "x-csrf-token": owner.csrf }, body: JSON.stringify({ ids: [queueId] }) });
        const waiting = async () => (await database.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%from \"jobs\"%'")).rows[0].n;
        for (let attempt = 0; attempt < 100 && await waiting() < 1; attempt++) await sleep(20);
        assert.ok(await waiting() >= 1, "accounting approval reached its source job lock");
        // A deletion transaction already holding the job must still be able to
        // obtain the queue. NOWAIT exposes the former queue->job lock inversion.
        const unlockedQueue = await blocker.query("SELECT id FROM quickbooks_sync_jobs WHERE id=$1 FOR UPDATE NOWAIT", [queueId]);
        assert.equal(unlockedQueue.rows[0].id, queueId);
        await blocker.query("COMMIT");
        const response = await approval, body = await response.json();
        assert.equal(response.status, 409, JSON.stringify(body)); assert.match(body.error, /customer name/);
        assert.equal((await database.query("SELECT status FROM quickbooks_sync_jobs WHERE id=$1", [queueId])).rows[0].status, "pending_approval");
      } finally {
        await blocker.query("ROLLBACK"); await blocker.end(); await Promise.allSettled([approval].filter(Boolean));
        await database.query("DELETE FROM quickbooks_connections WHERE id=$1", [companyId]);
      }
    });
    await run("upgraded database backup restores every table exactly and remains migration-ready", async () => {
      await stop(server); server = null; await restored.end(); restored = null;
      await admin.query(`DROP DATABASE "${names[1]}"`); await admin.query(`CREATE DATABASE "${names[1]}"`);
      const backup = path.join(temporary, "upgraded.dump");
      await execute(executable("pg_dump"), ["--format=custom", "--no-owner", "--no-acl", `--file=${backup}`], { env: pgEnvironment(names[0]), windowsHide: true });
      await execute(executable("pg_restore"), ["--exit-on-error", "--no-owner", "--no-acl", `--dbname=${names[1]}`, backup], { env: pgEnvironment(names[1]), windowsHide: true });
      restored = await connect(connections[1]); assert.deepEqual(await snapshot(restored), await snapshot(database));
      await runMigrations(restored, { ...migrationOptions, checkOnly: true });
      t.diagnostic(`Upgraded backup verified across ${Object.keys(await snapshot(restored)).length} tables; SHA-256 ${createHash("sha256").update(await readFile(backup)).digest("hex")}`);
    });
    await run("recovery entry stays read-only despite conflicting environment flags", async () => {
      const businessBefore = await legacySnapshot(database);
      server = spawn(process.execPath, [path.join(root, `artifacts/api-server/${testAdapter ? "dist-test" : "dist"}/recovery.mjs`)], { cwd: root, windowsHide: true, env: { ...apiEnvironment, READ_ONLY_RECOVERY: "false", BACKGROUND_WORKERS_ENABLED: "true", DEMO_ACCESS_ENABLED: "true" }, stdio: ["ignore", "pipe", "pipe"] });
      let recoveryLogs = ""; server.stderr.on("data", data => { recoveryLogs = (recoveryLogs + data).slice(-8000); }); server.stdout.on("data", data => { recoveryLogs = (recoveryLogs + data).slice(-8000); });
      let ready = false;
      for (let attempt = 0; attempt < 100; attempt++) { try { const response = await fetch(`${base}/healthz`); ready = response.ok && response.headers.get("x-catalyst-mode") === "read-only-recovery"; } catch {} if (ready) break; if (server.exitCode !== null) break; await sleep(100); }
      assert.ok(ready, `Recovery did not become ready: ${recoveryLogs}`);
      const session = await login("owner@release.test");
      await request(session, "/jobs"); await request(session, "/auth/session");
      await request(session, "/customers", "POST", { name: "Blocked recovery write" }, 503);
      await request(session, "/products/area-product", "PATCH", { price: 1 }, 503);
      await request(session, "/quickbooks/connect", "GET", undefined, 503);
      await request(null, "/auth/demo", "POST", {}, 503);
      await request(session, "/auth/logout", "POST", {}, 204);
      assert.deepEqual(await legacySnapshot(database), businessBefore);
      await stop(server); server = null;
    });
    await run("two hosted companies can onboard and use the same server with isolated data and sign-in", async () => {
      const tenantNames = [`catalyst_tenant_a_${suffix}`, `catalyst_tenant_b_${suffix}`];
      const createdNames = [];
      const scopedUrls = [];
      for (const name of tenantNames) assert.match(name, /^catalyst_tenant_[ab]_\d+_[a-f0-9]+$/);
      const hosts = ["alpha.works.test", "beta.works.test"];
      const companies = ["Synthetic Alpha Flooring", "Synthetic Beta Flooring"];
      const email = "multi-workspace-owner@release.test";
      const dist = path.join(root, `artifacts/api-server/${testAdapter ? "dist-test" : "dist"}`);
      const scopedPort = await unusedPort();
      let hosted;
      try {
        for (const name of tenantNames) {
          await admin.query(`CREATE DATABASE "${name}"`);
          createdNames.push(name);
          const url = new URL(source); url.pathname = `/${name}`;
          scopedUrls.push(url.toString());
          const workspaceDb = await connect(url.toString());
          try { await runMigrations(workspaceDb, migrationOptions); }
          finally { await workspaceDb.end(); }
        }
        const env = {
          ...apiEnvironment,
          PORT: String(scopedPort),
          CATALYST_WORKSPACES: JSON.stringify(hosts.map((host, index) =>
            ({ key: index === 0 ? "alpha" : "beta", origin: `https://${host}` }))),
          CATALYST_ALPHA_DATABASE_URL: scopedUrls[0],
          CATALYST_BETA_DATABASE_URL: scopedUrls[1],
          CATALYST_ALPHA_OUTLOOK_CLIENT_ID: "internal-alpha-client",
          CATALYST_ALPHA_OUTLOOK_CLIENT_SECRET: "synthetic-test-secret",
          CATALYST_ALPHA_OUTLOOK_ENCRYPTION_KEY: "test-only-key-at-least-thirty-two-characters",
          DEMO_ACCESS_ENABLED: "true",
        };
        const provision = async (index, candidateEnvironment = env) => {
          const key = index === 0 ? "alpha" : "beta";
          const response = await execute(process.execPath, [path.join(dist, "provision-workspace.mjs"), "--workspace", key,
            "--company", companies[index], "--owner-name", "Internal owner", "--owner-email", email],
          { env: candidateEnvironment, cwd: root, windowsHide: true });
          const invite = JSON.parse(response.stdout.trim().split(/\r?\n/).at(-1));
          assert.equal(new URL(invite.invitationUrl).host, hosts[index]);
          return new URLSearchParams(new URL(invite.invitationUrl).hash.slice(1)).get("invite");
        };
        const wrongPort = [{ key: "alpha", origin: `https://${hosts[0]}:8443` }];
        await assert.rejects(provision(0, { ...env, CATALYST_WORKSPACES: JSON.stringify(wrongPort) }), /unique canonical HTTPS origin/);
        const override = new URL(scopedUrls[0]); override.searchParams.set("host", "127.0.0.1");
        await assert.rejects(provision(0, { ...env, CATALYST_ALPHA_DATABASE_URL: override.href }), /URL authority and path/);
        const orphanDb = await connect(scopedUrls[0]);
        try {
          await orphanDb.query("INSERT INTO communications (id, channel, direction, status, created_at) VALUES ('orphan', 'email', 'outbound', 'sent', '2026-01-01')");
          const beforeRefusal = await snapshot(orphanDb);
          await assert.rejects(provision(0), /workspace_existing_records/);
          assert.deepEqual(await snapshot(orphanDb), beforeRefusal, "Refused provisioning must retain all records and create no owner, invitation or company binding.");
          await orphanDb.query("DELETE FROM communications WHERE id = 'orphan'");
        } finally { await orphanDb.end(); }
        const invites = await Promise.all([provision(0), provision(1)]);
        hosted = spawn(process.execPath, [path.join(dist, "index.mjs")], { env, cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
        let hostedError = "";
        hosted.stderr.on("data", (data) => { hostedError = (hostedError + data).slice(-2500); });
        const call = (host, route, method = "GET", data, extra = {}) => new Promise((resolve, reject) => {
          const body = data === undefined ? "" : JSON.stringify(data);
          const req = httpRequest({ hostname: "127.0.0.1", port: scopedPort, path: "/api" + route, method,
            headers: { Host: host, ...(body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : {}), ...extra } },
          (res) => {
            const chunks = [];
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("end", () => {
              try {
                const raw = Buffer.concat(chunks).toString("utf8");
                resolve({ status: res.statusCode, headers: res.headers, body: raw ? JSON.parse(raw) : null });
              } catch (error) { reject(error); }
            });
            res.on("error", reject);
          });
          req.setTimeout(4000, () => req.destroy(new Error("Hosted workspace request timed out")));
          req.on("error", reject);
          req.end(body);
        });
        let ready = false;
        for (let attempt = 0; attempt < 100; attempt++) {
          try { ready = (await call(hosts[0], "/healthz")).status === 200; } catch {}
          if (ready || hosted.exitCode !== null) break;
          await sleep(100);
        }
        assert.ok(ready, `Shared server did not start: ${hostedError}`);
        assert.equal((await call("unknown.works.test", "/healthz", "GET", undefined, { "X-Forwarded-Host": hosts[0] })).status, 421);
        assert.equal((await call(hosts[1], "/auth/demo", "POST", {})).status, 404);
        const privateLink = await call(hosts[0], "/public/Quotes/internal-link-token");
        assert.equal(privateLink.status, 404);
        assert.equal(privateLink.headers["referrer-policy"], "no-referrer");
        const accept = (index, token) => call(hosts[index], "/auth/staff/accept", "POST", { token, password });
        assert.equal((await accept(1, invites[0])).status, 400);
        for (const index of [0, 1]) assert.equal((await accept(index, invites[index])).status, 204);
        assert.equal((await accept(0, invites[0])).status, 400);
        const sessions = await Promise.all(hosts.map(async (host) => {
          const response = await call(host, "/auth/login", "POST", { email, password });
          assert.equal(response.status, 200);
          assert.doesNotMatch(response.headers["set-cookie"][0], /domain=/i);
          return { Cookie: response.headers["set-cookie"][0].split(";")[0], "x-csrf-token": response.body.csrfToken };
        }));
        assert.equal((await call(hosts[1], "/jobs", "GET", undefined, sessions[0])).status, 401);
        const guideDb = await connect(scopedUrls[0]);
        try { await guideDb.query("INSERT INTO jobs(id,job_number,customer_name,flooring_type,material_status,priority_level,risk_level,status,created_at,updated_at) VALUES('guide-tenant-only','GUIDE-ALPHA','Alpha guide customer','Tile','Not ordered','Medium','Low','Approved','2026-11-23','2026-11-23')"); }
        finally { await guideDb.end(); }
        const alphaGuides = await call(hosts[0], "/work-guides/jobs", "GET", undefined, sessions[0]);
        assert.equal(alphaGuides.status, 200); assert.deepEqual(alphaGuides.body.jobs.map(job => job.id), ["guide-tenant-only"]);
        assert.deepEqual((await call(hosts[1], "/work-guides/jobs", "GET", undefined, sessions[1])).body.jobs, []);
        assert.equal((await call(hosts[1], "/work-guides/jobs/guide-tenant-only", "GET", undefined, sessions[1])).status, 404);
        assert.equal((await call(hosts[1], "/work-guides/jobs/guide-tenant-only/work-order", "GET", undefined, sessions[0])).status, 401);
        assert.equal((await call(hosts[1], "/work-guides/jobs/guide-tenant-only/updates", "POST", { id: randomUUID(), message: "Wrong company" }, sessions[1])).status, 404);
        const brands = await Promise.all(hosts.map((host, index) => call(host, "/settings", "GET", undefined, {
          ...sessions[index], "X-Forwarded-Host": hosts[1 - index],
        })));
        assert.deepEqual(brands.map((response) => response.body.companyName), companies);
        const exports = await Promise.all(hosts.map((host, index) =>
          call(host, "/company-setup/configuration-export", "GET", undefined, sessions[index])));
        assert.deepEqual(exports.map(response => response.status), [200, 200]);
        assert.deepEqual(exports.map(response => response.body.configuration.company.name), companies);
        for (const index of [0, 1]) {
          assert.equal(exports[index].headers["cache-control"], "no-store, no-cache, must-revalidate");
          assert.doesNotMatch(JSON.stringify(exports[index].body), /multi-workspace-owner|Internal owner|internal-alpha-client|synthetic-test-secret|databaseUrl|googleCalendar/);
          assert.ok(!JSON.stringify(exports[index].body).includes(companies[1-index]));
        }
        assert.equal((await call(hosts[1], "/company-setup/configuration-export", "GET", undefined, sessions[0])).status, 401);
        assert.equal((await call(hosts[0], "/company-setup/configuration-export?company=beta", "GET", undefined, sessions[0])).status, 400);
        assert.equal((await call("unknown.works.test", "/company-setup/configuration-export", "GET", undefined, sessions[0])).status, 421);
        const setup = await Promise.all(hosts.map((host, index) =>
          call(host, "/company-setup/readiness", "GET", undefined, sessions[index])));
        assert.deepEqual(setup.map(response => response.body.steps.find(step => step.key === "outlook_server").state), ["complete", "missing"]);
        assert.ok(setup.every(response => response.body.clientProductionAcceptanceComplete === false));
        assert.equal((await call(hosts[0], "/products", "POST", { name: "Alpha-only stocked tile", sku: "ALPHA-001", category: "Tile", unit: "box" },
          { ...sessions[0], Origin: `https://${hosts[1]}` })).status, 403);
        assert.equal((await call(hosts[0], "/products", "POST", { name: "Alpha-only stocked tile", sku: "ALPHA-001", category: "Tile", unit: "box" },
          sessions[0])).status, 201);
        assert.deepEqual((await call(hosts[1], "/products", "GET", undefined, sessions[1])).body, []);
        // The same installer identity and job ID in another company do not carry
        // assignment grants across its independently selected database.
        for(const index of [0,1]) {
          const tenant=await connect(scopedUrls[index]);
          try {
            await tenant.query("INSERT INTO users (id,email,password_hash,name,role,created_at,updated_at) SELECT 'tenant-installer','installer@tenant.test',password_hash,'Tenant installer','installer',created_at,updated_at FROM users WHERE email=$1",[email]);
            await tenant.query("INSERT INTO jobs (id,job_number,customer_name,flooring_type,material_status,priority_level,risk_level,status,share_token,est_revenue,created_at,updated_at) VALUES ('shared-assignment-job','ASSIGNED-1',$1,'Tile','Ordered','Low','Low','Approved','tenant-secret-token',999,'2026-11-23','2026-11-23')",[companies[index]]);
            if(index===0) await tenant.query("INSERT INTO tasks (id,title,assignee_id,start_at,end_at,related_job_id,created_at,updated_at) VALUES ('alpha-assignment','Alpha only','tenant-installer','2026-11-23','2026-11-23','shared-assignment-job','2026-11-23','2026-11-23')");
          } finally { await tenant.end(); }
        }
        const tenantInstallerSessions=await Promise.all(hosts.map(async host=>{
          const response=await call(host,"/auth/login","POST",{email:"installer@tenant.test",password});assert.equal(response.status,200);
          return {Cookie:response.headers["set-cookie"][0].split(";")[0],"x-csrf-token":response.body.csrfToken};
        }));
        assert.equal((await call(hosts[1],"/jobs/shared-assignment-job","GET",undefined,tenantInstallerSessions[0])).status,401);
        const alphaAssigned=await call(hosts[0],"/jobs/shared-assignment-job","GET",undefined,tenantInstallerSessions[0]);
        assert.equal(alphaAssigned.status,200);assert.equal(alphaAssigned.body.customerName,companies[0]);assert.equal("shareToken" in alphaAssigned.body,false);assert.equal("estRevenue" in alphaAssigned.body,false);
        assert.equal((await call(hosts[1],"/jobs/shared-assignment-job","GET",undefined,tenantInstallerSessions[1])).status,404);
        assert.deepEqual((await call(hosts[1],"/tasks","GET",undefined,tenantInstallerSessions[1])).body,[]);
        assert.equal((await call(hosts[1],"/jobs/shared-assignment-job/updates","POST",{id:randomUUID(),message:"Cross-company attempt"},tenantInstallerSessions[1])).status,404);
        const outlook = await Promise.all(hosts.map((host, index) => call(host, "/calendar/outlook/status", "GET", undefined, sessions[index])));
        assert.deepEqual(outlook.map((response) => response.body.configured), [true, false]);
        const connectUrl = await call(hosts[0], "/calendar/outlook/connect", "POST", {}, sessions[0]);
        assert.equal(new URL(connectUrl.body.authorizationUrl).searchParams.get("redirect_uri"), `https://${hosts[0]}/api/calendar/outlook/callback`);
        assert.doesNotMatch(new URL(connectUrl.body.authorizationUrl).searchParams.get("scope"), /Mail\.Send/);
        const mailConnect = await call(hosts[0], "/calendar/outlook/connect", "POST", { mail: true }, sessions[0]);
        assert.equal(mailConnect.status, 200);
        assert.match(new URL(mailConnect.body.authorizationUrl).searchParams.get("scope"), /\bMail\.Send\b/);
        assert.deepEqual((await call(hosts[0], "/communications/email/status", "GET", undefined, sessions[0])).body.outlook,
          { connected: false, mailboxEmail: null });
        assert.equal((await call(hosts[1], "/calendar/outlook/connect", "POST", { mail: true }, sessions[1])).status, 503);
        const establishedDb = await connect(scopedUrls[0]);
        try {
          const beforeRefusal = await snapshot(establishedDb);
          await assert.rejects(provision(0), /workspace_owner_exists/);
          assert.deepEqual(await snapshot(establishedDb), beforeRefusal, "An existing owner refusal must not replace accounts, create invitations or alter company data.");
        } finally { await establishedDb.end(); }
        await stop(hosted); hosted = null;
        const mismatched = { ...env, CATALYST_ALPHA_DATABASE_URL: scopedUrls[1], CATALYST_BETA_DATABASE_URL: scopedUrls[0] };
        await assert.rejects(execute(process.execPath, [path.join(dist, "index.mjs")], {
          env: mismatched, cwd: root, windowsHide: true, timeout: 9000,
        }), /Command failed/);
      } finally {
        await stop(hosted);
        for (const name of createdNames) await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
      }
    });
  } finally {
    await stop(server); if (restored) await restored.end(); if (database) await database.end();
    for (const name of names) { assert.match(name, /^catalyst_(release|restore)_\d+_[a-f0-9]+$/); await admin.query(`DROP DATABASE IF EXISTS "${name}"`); }
    await admin.end(); await rm(temporary, { recursive: true, force: true });
  }
});
