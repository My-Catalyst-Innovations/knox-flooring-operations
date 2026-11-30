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

test("reviewed opening cost survives catalog repricing, issue, return and replay using real PostgreSQL + authenticated HTTP", { timeout: 120000, skip: !process.env.TEST_DATABASE_URL }, async () => {
  const source = new URL(process.env.TEST_DATABASE_URL);
  assert.equal(source.hostname, "127.0.0.1", "Opening-cost verification refuses a non-loopback database server");
  const name = `opening_cost_${randomUUID().replaceAll("-", "")}`;
  assert.match(name, /^opening_cost_[a-f0-9]{32}$/);
  const target = new URL(source); target.pathname = "/" + name;
  const admin = new pg.Client({ connectionString: source.href }); await admin.connect();
  const folder = await mkdtemp(path.join(tmpdir(), "opening-cost-workflow-"));
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    const client = new pg.Client({ connectionString: target.href }); await client.connect();
    try {
      await runMigrations(client, { migrations: await loadMigrations(), expectedColumns: await loadExpectedColumns(), expectedForeignKeys: await loadExpectedForeignKeys() });
    } finally { await client.end(); }
    const require = createRequire(path.join(root, "artifacts/api-server/package.json"));
    const runner = path.join(folder, "workflow.mjs");
    await require("esbuild").build({
      entryPoints: [path.join(root, "artifacts/api-server/test-support/opening-cost-workflow.ts")], outfile: runner,
      bundle: true, platform: "node", format: "esm", logLevel: "silent", external: ["pg-native"],
      alias: { argon2: path.join(root, "artifacts/api-server/test-support/argon2-node.mjs") },
      banner: { js: "import {createRequire as fixtureRequire} from 'node:module';globalThis.require=fixtureRequire(import.meta.url);" },
    });
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|systemroot|windir|comspec|temp|tmp|home|userprofile|appdata|localappdata)$/i.test(key)));
    Object.assign(env, { NODE_ENV: "production", DATABASE_URL: target.href, CATALYST_ISOLATED_TEST: "true", PLATFORM_ENABLED: "false", DEMO_MODE: "false", DEMO_ACCESS_ENABLED: "false", BACKGROUND_WORKERS_ENABLED: "false", LOG_LEVEL: "silent", APP_BASE_URL: "https://opening.example.invalid" });
    const result = await promisify(execFile)(process.execPath, [runner], { env, cwd: root, timeout: 100000, windowsHide: true, maxBuffer: 1024 * 1024 });
    const line = result.stdout.trim().split(/\r?\n/).findLast(value => value.startsWith('{"openingCost"'));
    assert.ok(line, result.stderr.slice(-2000));
    const evidence = JSON.parse(line); assert.equal(evidence.openingCost, "passed"); assert.equal(evidence.providerCalls, 0); assert.equal(evidence.checks.length, 7);
    console.log(JSON.stringify(evidence));
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); await admin.end();
    assert.ok(path.resolve(folder).startsWith(path.join(path.resolve(tmpdir()), "opening-cost-workflow-")));
    await rm(folder, { recursive: true, force: true });
  }
});
