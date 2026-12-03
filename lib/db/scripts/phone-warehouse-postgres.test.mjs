import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import pg from "pg";
import { loadMigrations, loadExpectedColumns, loadExpectedForeignKeys, runMigrations } from "./migration-runner.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));

test("iPhone warehouse practice preserves identity, permissions, stock and job cost through authenticated HTTP", {
  timeout: 120000, skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const source = new URL(process.env.TEST_DATABASE_URL);
  assert.equal(source.hostname, "127.0.0.1", "Phone warehouse verification refuses a non-loopback database server");
  const name = `phone_warehouse_${randomUUID().replaceAll("-", "")}`;
  assert.match(name, /^phone_warehouse_[a-f0-9]{32}$/);
  const target = new URL(source); target.pathname = "/" + name;
  const admin = new pg.Client({ connectionString: source.href }); await admin.connect();
  const folder = await mkdtemp(path.join(tmpdir(), "phone-warehouse-workflow-"));
  let created = false;
  try {
    await admin.query(`CREATE DATABASE "${name}"`); created = true;
    const client = new pg.Client({ connectionString: target.href }); await client.connect();
    try {
      await runMigrations(client, { migrations: await loadMigrations(), expectedColumns: await loadExpectedColumns(), expectedForeignKeys: await loadExpectedForeignKeys() });
    } finally { await client.end(); }
    const require = createRequire(path.join(root, "artifacts/api-server/package.json"));
    const runner = path.join(folder, "workflow.mjs");
    await require("esbuild").build({
      entryPoints: [path.join(root, "artifacts/api-server/test-support/phone-warehouse-workflow.ts")], outfile: runner,
      bundle: true, platform: "node", format: "esm", logLevel: "silent", external: ["pg-native"],
      alias: { argon2: path.join(root, "artifacts/api-server/test-support/argon2-node.mjs") },
      banner: { js: "import {createRequire as fixtureRequire} from 'node:module';globalThis.require=fixtureRequire(import.meta.url);" },
    });
    // Whitelist OS essentials rather than inheriting provider or workspace secrets.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|systemroot|windir|comspec|temp|tmp|home|userprofile|appdata|localappdata)$/i.test(key)));
    Object.assign(env, {
      NODE_ENV: "production", DATABASE_URL: target.href, CATALYST_ISOLATED_TEST: "true", PLATFORM_ENABLED: "false",
      DEMO_MODE: "true", DEMO_ACCESS_ENABLED: "false", BACKGROUND_WORKERS_ENABLED: "false", COMMS_DELIVERY_MODE: "capture",
      LOG_LEVEL: "silent", APP_BASE_URL: "https://phone.practice.test", PRACTICE_WORKSPACE_URL: "https://phone.practice.test",
    });
    const result = await promisify(execFile)(process.execPath, [runner], { env, cwd: root, timeout: 100000, windowsHide: true, maxBuffer: 1024 * 1024 });
    const line = result.stdout.trim().split(/\r?\n/).findLast(value => value.startsWith('{"phoneWarehouse"'));
    assert.ok(line, result.stderr.slice(-2000));
    const evidence = JSON.parse(line);
    assert.equal(evidence.phoneWarehouse, "passed"); assert.equal(evidence.providerCalls, 0); assert.equal(evidence.checks.length, 7);
    assert.deepEqual(evidence.final, { boxes: 22, stockValue: 1056, netJobCost: 1344 });
    console.log(JSON.stringify(evidence));
  } finally {
    try { if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`); }
    finally {
      await admin.end();
      assert.ok(path.resolve(folder).startsWith(path.join(path.resolve(tmpdir()), "phone-warehouse-workflow-")));
      await rm(folder, { recursive: true, force: true });
    }
  }
});
