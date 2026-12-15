/** Native CI regression. Only explicitly supplied disposable loopback PostgreSQL. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import pg from "pg";
import {
  loadMigrations,
  loadExpectedColumns,
  loadExpectedForeignKeys,
  runMigrations,
} from "./migration-runner.mjs";
const root = fileURLToPath(new URL("../../../", import.meta.url));
const execute = promisify(execFile);
const supported = Boolean(process.env.TEST_DATABASE_URL && process.env.PG_BIN);
const safeEnvironment = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(path|systemroot|windir|comspec|temp|tmp|home|userprofile|appdata|localappdata)$/i.test(
        key,
      ),
    ),
  );
const tables = [
  "financial_cutover_batches",
  "financial_cutover_approvals",
  "financial_cutover_documents",
  "financial_cutover_settlements",
  "financial_cutover_allocations",
  "financial_cutover_reconciliations",
  "financial_cutover_opening_reviews",
  "inventory_movements",
  "products",
  "invoices",
  "quickbooks_sync_jobs",
  "quickbooks_entity_mappings",
];
async function snapshot(client) {
  const result = {};
  for (const table of tables) {
    const rows = (
      await client.query(`SELECT * FROM ${table} t ORDER BY to_jsonb(t)::text`)
    ).rows;
    result[table] = {
      count: rows.length,
      sha256: createHash("sha256").update(JSON.stringify(rows)).digest("hex"),
    };
  }
  return result;
}
test(
  "native financial approvals, two-client races, FIFO and pg_dump restoration",
  {
    timeout: 120000,
    skip: supported
      ? false
      : "Requires synthetic loopback TEST_DATABASE_URL and PG_BIN; native PostgreSQL/restore not verified here",
  },
  async () => {
    const source = new URL(process.env.TEST_DATABASE_URL);
    assert.ok(
      ["127.0.0.1", "localhost", "[::1]"].includes(source.hostname),
      "Financial tests refuse non-loopback PostgreSQL",
    );
    const tag = randomUUID().replaceAll("-", ""),
      names = ["a", "b"].map((letter) => `financial_register_${tag}_${letter}`);
    const urls = names.map((name) => {
      const url = new URL(source);
      url.pathname = "/" + name;
      return url.href;
    });
    const admin = new pg.Client({ connectionString: source.href });
    const database = new pg.Client({ connectionString: urls[0] }),
      restored = new pg.Client({ connectionString: urls[1] });
    const folder = await mkdtemp(
      path.join(tmpdir(), "financial-register-test-"),
    );
    const created = [];
    let dbConnected = false,
      restoreConnected = false;
    await admin.connect();
    try {
      for (const name of names) {
        assert.match(name, /^financial_register_[a-f0-9]{32}_[ab]$/);
        await admin.query(`CREATE DATABASE "${name}"`);
        created.push(name);
      }
      await database.connect();
      dbConnected = true;
      const options = {
        migrations: await loadMigrations(),
        expectedColumns: await loadExpectedColumns(),
        expectedForeignKeys: await loadExpectedForeignKeys(),
      };
      assert.ok(
        options.migrations.some(
          (row) => row.id === "0035_financial_cutover_register",
        ),
      );
      await runMigrations(database, options);
      const require = createRequire(
        path.join(root, "artifacts/api-server/package.json"),
      );
      const { build } = require("esbuild"),
        runner = path.join(folder, "financial-cutover-workflow.mjs");
      await build({
        entryPoints: [
          path.join(
            root,
            "artifacts/api-server/test-support/financial-cutover-workflow.ts",
          ),
        ],
        outfile: runner,
        bundle: true,
        platform: "node",
        format: "esm",
        logLevel: "silent",
        external: ["pg-native"],
        banner: {
          js: "import {createRequire as fixtureRequire} from 'node:module';globalThis.require=fixtureRequire(import.meta.url);",
        },
      });
      const result = await execute(process.execPath, [runner], {
        cwd: root,
        env: {
          ...safeEnvironment(),
          NODE_ENV: "production",
          DATABASE_URL: urls[0],
          CATALYST_ISOLATED_TEST: "true",
          PLATFORM_ENABLED: "false",
          DEMO_MODE: "false",
          DEMO_ACCESS_ENABLED: "false",
          BACKGROUND_WORKERS_ENABLED: "false",
          LOG_LEVEL: "silent",
        },
        timeout: 60000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      });
      const line = result.stdout
        .trim()
        .split(/\r?\n/)
        .findLast((value) => value.startsWith('{"financialCutoverNative"'));
      assert.ok(
        line,
        "Native runner did not provide a completed evidence record",
      );
      const evidence = JSON.parse(line);
      assert.equal(evidence.financialCutoverNative, "passed");
      assert.equal(evidence.distinctClientLockWaitsObserved, true);
      assert.equal(evidence.sourceCollisionActionable409, true);
      assert.equal(evidence.providerRequests, 0);
      assert.ok(evidence.checks.length >= 10);
      const before = await snapshot(database);
      for (const table of tables.filter((name) =>
        name.startsWith("financial_cutover_"),
      ))
        assert.ok(
          before[table].count > 0,
          `${table} must contain actual fixture evidence before backup`,
        );
      const pgEnv = (name) => ({
        ...safeEnvironment(),
        PGHOST: source.hostname.replace(/^\[|\]$/g, ""),
        PGPORT: source.port || "5432",
        PGUSER: decodeURIComponent(source.username),
        PGPASSWORD: decodeURIComponent(source.password),
        PGDATABASE: name,
        PGSSLMODE: "disable",
      });
      const executable = (name) =>
        path.join(
          process.env.PG_BIN,
          name + (process.platform === "win32" ? ".exe" : ""),
        );
      const backup = path.join(folder, "financial-register.dump");
      await execute(
        executable("pg_dump"),
        ["--format=custom", "--no-owner", "--no-acl", `--file=${backup}`],
        {
          env: pgEnv(names[0]),
          windowsHide: true,
          timeout: 20000,
          maxBuffer: 1024 * 1024,
        },
      );
      await execute(
        executable("pg_restore"),
        [
          "--exit-on-error",
          "--no-owner",
          "--no-acl",
          `--dbname=${names[1]}`,
          backup,
        ],
        {
          env: pgEnv(names[1]),
          windowsHide: true,
          timeout: 20000,
          maxBuffer: 1024 * 1024,
        },
      );
      await restored.connect();
      restoreConnected = true;
      assert.deepEqual(await snapshot(restored), before);
      await runMigrations(restored, options);
      assert.deepEqual(await snapshot(restored), before);
      assert.equal(
        (
          await restored.query(
            "SELECT sum(quantity)::float8 n FROM inventory_movements",
          )
        ).rows[0].n,
        300,
      );
      assert.equal(
        (
          await restored.query(
            "SELECT count(*)::int n FROM financial_cutover_opening_reviews WHERE movement_id IS NOT NULL",
          )
        ).rows[0].n,
        1,
      );
      console.log(
        JSON.stringify({
          financialCutoverNativeRecovery: "passed",
          actualPostgresql: true,
          actualPgDumpRestore: true,
          originalSourceAndNewTableHashesEqual: true,
          comparedTables: tables.length,
          backupSha256: createHash("sha256")
            .update(await readFile(backup))
            .digest("hex"),
          nativeChecks: evidence.checks,
          providerRequests: 0,
          cloudRequests: 0,
          liveAccountingWrites: 0,
        }),
      );
    } finally {
      if (dbConnected) await database.end();
      if (restoreConnected) await restored.end();
      for (const name of created) {
        assert.match(name, /^financial_register_[a-f0-9]{32}_[ab]$/);
        await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      }
      await admin.end();
      assert.ok(
        path
          .resolve(folder)
          .startsWith(
            path.join(path.resolve(tmpdir()), "financial-register-test-"),
          ),
      );
      await rm(folder, { recursive: true, force: true });
    }
  },
);
