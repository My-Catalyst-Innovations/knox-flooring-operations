import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import path from "node:path";
import pg from "pg";
import { loadMigrations, loadExpectedColumns, loadExpectedForeignKeys, runMigrations } from "./migration-runner.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
test("public quote first-view races never bypass revoked draft or token privacy", { timeout: 30000 }, async (t) => {
  assert.ok(process.env.TEST_DATABASE_URL, "A disposable loopback PostgreSQL server is required.");
  const source = new URL(process.env.TEST_DATABASE_URL);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(source.hostname));
  const name = `catalyst_quote_privacy_${Date.now()}_${randomUUID().slice(0, 8)}`;
  assert.match(name, /^catalyst_quote_privacy_\d+_[a-f0-9]+$/);
  const admin = new pg.Client({ connectionString: source.toString() }); await admin.connect();
  let db, server, logs = "";
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    const target = new URL(source); target.pathname = `/${name}`;
    db = new pg.Client({ connectionString: target.toString() }); await db.connect();
    await runMigrations(db, { migrations: await loadMigrations(), expectedColumns: await loadExpectedColumns(), expectedForeignKeys: await loadExpectedForeignKeys() });
    const listener = createServer(); await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const port = listener.address().port; await new Promise((resolve) => listener.close(resolve));
    const safeEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|systemroot|windir|comspec|temp|tmp|home|userprofile|appdata|localappdata)$/i.test(key)));
    const adapter = process.env.CATALYST_ISOLATED_TEST === "true";
    server = spawn(process.execPath, [path.join(root, `artifacts/api-server/${adapter ? "dist-test" : "dist"}/index.mjs`)], { cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...safeEnvironment, ...(adapter ? { CATALYST_ISOLATED_TEST: "true" } : {}), DATABASE_URL: target.toString(), HOST: "127.0.0.1", PORT: String(port), NODE_ENV: "test", APP_BASE_URL: `http://127.0.0.1:${port}`, BACKGROUND_WORKERS_ENABLED: "false", DEMO_MODE: "true", DEMO_ACCESS_ENABLED: "false", LOG_LEVEL: "silent" } });
    server.stdout.on("data", (chunk) => { logs = (logs + chunk).slice(-8000); }); server.stderr.on("data", (chunk) => { logs = (logs + chunk).slice(-8000); });
    const base = `http://127.0.0.1:${port}/api`;
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) { try { ready = (await fetch(`${base}/healthz`)).ok; } catch {} if (ready || server.exitCode !== null) break; await sleep(50); }
    assert.ok(ready, `Local API startup failed: ${logs}`);
    for (const change of ["draft", "revoke", "delete", "edit"]) await t.test(`first-view loses to ${change}`, async () => {
      const id = randomUUID(), token = randomUUID();
      await db.query("INSERT INTO proposals(id,customer_name,flooring_type,status,estimated_price,share_token,scope_of_work,created_at) VALUES($1,'Fictional privacy customer','Luxury Vinyl Plank (LVP)','Sent',1200,$2,'Old public scope',$3)", [id, token, new Date().toISOString()]);
      const blocker = new pg.Client({ connectionString: target.toString() }); await blocker.connect();
      let pending;
      try {
        await blocker.query("BEGIN");
        if (change === "delete") await blocker.query("DELETE FROM proposals WHERE id=$1", [id]);
        else if (change === "draft") await blocker.query("UPDATE proposals SET status='Draft',revision=revision+1 WHERE id=$1", [id]);
        else if (change === "revoke") await blocker.query("UPDATE proposals SET share_token=$1,revision=revision+1 WHERE id=$2", [randomUUID(), id]);
        else await blocker.query("UPDATE proposals SET scope_of_work='Current reviewed public scope',revision=revision+1 WHERE id=$1", [id]);
        pending = fetch(`${base}/public/quotes/${token}`);
        let waiting = false;
        for (let attempt = 0; attempt < 100; attempt++) {
          const result = await db.query("SELECT count(*)::int n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%update%proposals%'");
          if (result.rows[0].n > 0) { waiting = true; break; } await sleep(10);
        }
        assert.ok(waiting, "The public request read the old Sent version and waited on its first-view update");
        await blocker.query("COMMIT");
        const response = await pending; const body = await response.json();
        if (change === "edit") { assert.equal(response.status, 200, JSON.stringify(body)); assert.equal(body.scopeOfWork, "Current reviewed public scope"); assert.equal(body.revision, 2); }
        else { assert.equal(response.status, 404); assert.deepEqual(body, { error: "Quote not found" }); }
        assert.notEqual(body.scopeOfWork, "Old public scope");
      } finally { await blocker.query("ROLLBACK"); await blocker.end(); if (pending) await pending; }
    });
  } finally {
    if (server && server.exitCode === null) { server.kill(); await Promise.race([new Promise((resolve) => server.once("exit", resolve)), sleep(5000)]); }
    if (db) await db.end();
    await admin.query(`DROP DATABASE IF EXISTS "${name}"`); await admin.end();
  }
});
