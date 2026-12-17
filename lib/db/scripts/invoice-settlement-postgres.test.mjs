/** CI/native driver: explicitly disposable loopback PostgreSQL, actual app workflow,
 * synthetic provider reads only. On failure retain this run and its database. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, lstat, realpath, unlink, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import pg from "pg";
import { loadMigrations, loadExpectedColumns, loadExpectedForeignKeys, runMigrations } from "./migration-runner.mjs";
const execute = promisify(execFile);
const root = fileURLToPath(new URL("../../../", import.meta.url));
const safe = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|systemroot|windir|comspec|temp|tmp|home|userprofile|appdata|localappdata)$/i.test(key)));
const hash = value => createHash("sha256").update(value).digest("hex");
const durable = async (file, value) => { const handle = await open(file, "wx"); try { await handle.writeFile(value); await handle.sync(); } finally { await handle.close(); } };
test("six native invoice cash/credit, scope, replay and two-client checks", {
  timeout: 120000,
}, async () => {
  assert.ok(process.env.TEST_DATABASE_URL, "Require an explicit disposable loopback TEST_DATABASE_URL; never skip this CI gate");
  assert.equal(process.env.CATALYST_ISOLATED_TEST, "true", "Opt into the synthetic native test explicitly");
  const source = new URL(process.env.TEST_DATABASE_URL);
  assert.ok(["postgres:", "postgresql:"].includes(source.protocol));
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(source.hostname), "Refuse remote PostgreSQL");
  const temporaryRoot = path.resolve(process.env.CATALYST_NATIVE_OUTPUT_ROOT ?? tmpdir());
  if (process.platform === "win32") assert.ok(temporaryRoot.toLowerCase().startsWith("d:\\catalyst test lab\\active\\flooring\\runs\\"), "Windows requires the approved managed D run; never fall back to C");
  const info = await lstat(temporaryRoot);
  assert.ok(info.isDirectory() && !info.isSymbolicLink());
  const same = (left, right) => process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
  assert.ok(same(await realpath(temporaryRoot), temporaryRoot));
  const folder = await mkdtemp(path.join(temporaryRoot, "invoice-settlement-native-"));
  const name = "accounting_repair_" + randomUUID().replaceAll("-", "");
  assert.match(name, /^accounting_repair_[a-f0-9]{32}$/);
  const connection = new URL(source); connection.pathname = "/" + name;
  const admin = new pg.Client({ connectionString: source.href, connectionTimeoutMillis: 10000, query_timeout: 15000 });
  let created = false, completed = false, dropped = false, failure, phase = "connect-and-migrate";
  try {
    await admin.connect(); await admin.query(`CREATE DATABASE "${name}"`); created = true;
    const database = new pg.Client({ connectionString: connection.href, connectionTimeoutMillis: 10000 });
    await database.connect();
    try {
      await runMigrations(database, { migrations: await loadMigrations(), expectedColumns: await loadExpectedColumns(), expectedForeignKeys: await loadExpectedForeignKeys() });
      assert.equal((await database.query("select id from catalyst_schema_migrations order by id desc limit 1")).rows[0].id, "0034_quickbooks_refund_reconciliation");
    } finally { await database.end(); }
    const require = createRequire(path.join(root, "artifacts/api-server/package.json"));
    const esbuild = require("esbuild"), runner = path.join(folder, "workflow.mjs");
    phase = "bundle-workflow";
    try {
      await esbuild.build({ entryPoints: [path.join(root, "artifacts/api-server/test-support/invoice-settlement-workflow.ts")], outfile: runner, bundle: true, platform: "node", format: "esm", logLevel: "silent", external: ["pg-native", "argon2", "pino", "pino-http", "pino-pretty"], plugins: [{ name: "qualified-installed-externals", setup(build) { build.onResolve({ filter: /^(argon2|pino|pino-http|pino-pretty)$/ }, args => ({ path: pathToFileURL(require.resolve(args.path)).href, external: true })); } }], banner: { js: `import {createRequire as fixtureRequire} from "node:module";globalThis.require=fixtureRequire(${JSON.stringify(path.join(root, "artifacts/api-server/package.json"))});` } });
      phase = "execute-workflow";
      const result = await execute(process.execPath, [runner], { cwd: root, windowsHide: true, timeout: 90000, maxBuffer: 1024 * 1024, env: { ...safe(), DATABASE_URL: connection.href, APP_BASE_URL: "http://127.0.0.1:64912", CATALYST_ISOLATED_TEST: "true", PLATFORM_ENABLED: "false", NODE_ENV: "production", DEMO_MODE: "false", DEMO_ACCESS_ENABLED: "false", BACKGROUND_WORKERS_ENABLED: "false", QUICKBOOKS_ENCRYPTION_KEY: "Synthetic-" + randomUUID(), LOG_LEVEL: "silent" } });
      await durable(path.join(folder, "stdout.log"), result.stdout); await durable(path.join(folder, "stderr.log"), result.stderr);
      phase = "verify-six-groups";
      const line = result.stdout.split(/\r?\n/).findLast(value => value.startsWith('{"invoiceSettlementNative"'));
      assert.ok(line, "Require completed actual workflow evidence");
      const evidence = JSON.parse(line);
      assert.equal(evidence.invoiceSettlementNative, "passed"); assert.equal(evidence.checkCount, 6); assert.equal(evidence.checks.length, 6);
      assert.equal(evidence.actualPostgreSQL, true); assert.equal(evidence.actualOwnerAuthAndHttp, true);
      assert.equal(evidence.applicationPoolMaximum, 2); assert.equal(new Set(evidence.distinctBackendPids).size, 2);
      assert.equal(evidence.forbiddenProviderWrites, 0); assert.equal(evidence.externalNetworkRequests, 0); assert.equal(evidence.genuineProviderVerified, false);
      await durable(path.join(folder, "result.json"), JSON.stringify({ status: "PASS_WORKFLOW_BEFORE_DISPOSAL", evidence, stdoutSha256: hash(result.stdout), stderrSha256: hash(result.stderr), runnerSha256: hash(await readFile(runner)) }, null, 2) + "\n");
      completed = true;
    } finally { esbuild.stop(); }
  } catch (error) {
    const sanitize = value => String(value ?? "").replace(/postgres(?:ql)?:\/\/\S+/gi, "[synthetic database URL]");
    const diagnostics=[];for(const [name,value]of[["exec-failure.stdout.log",error.stdout],["exec-failure.stderr.log",error.stderr]])if(typeof value==="string"){const text=sanitize(value);await durable(path.join(folder,name),text);diagnostics.push({file:name,sha256:hash(text),bytes:Buffer.byteLength(text)});}
    failure = { phase, name: error.name, code: error.code ?? null, signal: error.signal ?? null, killed: error.killed ?? false, message: sanitize(error.message).slice(-12000), diagnostics };
    await durable(path.join(folder, "FAILED_HELD.json"), JSON.stringify({ status: "FAILED_HELD", database: name, folder, failure, syntheticOnly: true, productionData: false, archiveBeforeRemoval: true }, null, 2) + "\n");
    throw new Error(`Native invoice settlement failed; synthetic database ${name} and run evidence are retained at ${folder}`);
  } finally {
    try {
      if (completed && created) {
        try {
          await admin.query(`DROP DATABASE "${name}"`);
          assert.equal((await admin.query("select datname from pg_database where datname=$1", [name])).rows.length, 0);
          dropped = true;
          // Retain all compact evidence/logs. Only the new compiled runner is disposable.
          const runner = path.join(folder, "workflow.mjs"), item = await lstat(runner);
          assert.ok(item.isFile() && !item.isSymbolicLink() && item.nlink === 1 && same(await realpath(runner), runner));
          await unlink(runner);
          await assert.rejects(lstat(runner), error => error.code === "ENOENT");
          await durable(path.join(folder, "cleanup.json"), JSON.stringify({ status: "SUCCESSFUL_OWNED_DATABASE_DROPPED", database: name, workflowProcessExited: true, compactEvidenceRetained: true, compiledRunnerRemoved: true }, null, 2) + "\n");
        } catch (error) {
          await durable(path.join(folder, "cleanup-failed.json"), JSON.stringify({ status: "FAILED_HELD", database: name, databaseDropped: dropped, compactEvidenceRetained: true, reason: String(error.message).replace(/postgres(?:ql)?:\/\/\S+/gi, "[synthetic database URL]") }, null, 2) + "\n");
          throw error;
        }
      }
    } finally { await admin.end(); }
  }
  console.log(JSON.stringify({ invoiceSettlementDriver: "passed", groups: 6, syntheticProviderTransport: true, actualOwnerAuthAndHttp: true, externalNetworkRequests: 0, providerWrites: 0, successfulDatabaseDropped: true, evidenceFolder: folder }));
});
