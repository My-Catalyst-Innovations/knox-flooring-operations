/** Fixed Linux-CI schema/refund gates. Importing this module performs no work. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
export const migrationSha256 = "e6cb7adaf9d6af17855544750fe075e099065b3b93b89b693fb79ea09ac933a9";
const sha = value => createHash('sha256').update(value).digest('hex');
export function assertMigrationSource(bytes) { assert.equal(sha(bytes), migrationSha256, "Exact canonical Git/Linux migration source required"); }
const targetPattern = /^qbo_refund_(?:migration_)?[a-f0-9]{32}$/;
const modes = { schema: { prefix: 'qbo_refund_migration_', marker: 'refundSchemaNative', checks: 1 }, refund: { prefix: 'qbo_refund_', marker: 'refundReconciliationNative', checks: 10 } };
export function validateConfiguration(env, mode, platform = process.platform) {
  assert.equal(platform, 'linux', 'Use the managed external D owner on Windows');
  assert.ok(Object.hasOwn(modes, mode), 'Only the two fixed CI gates are allowed');
  assert.equal(env.CI, 'true'); assert.equal(env.GITHUB_ACTIONS, 'true');
  assert.equal(env.CATALYST_ISOLATED_TEST, 'true'); assert.match(env.GITHUB_SHA, /^[a-f0-9]{40}$/);
  const url = new URL(env.TEST_DATABASE_URL);
  assert.ok(['postgres:', 'postgresql:'].includes(url.protocol));
  assert.equal(url.hostname, '127.0.0.1'); assert.equal(url.port, '5432');
  assert.equal(url.pathname, '/catalyst_test'); assert.equal(url.username, 'catalyst_ci');
  assert.equal(url.password, 'synthetic-ci-database-password'); assert.equal(url.search, ''); assert.equal(url.hash, '');
  assert.ok(env.RUNNER_TEMP && path.isAbsolute(env.RUNNER_TEMP));
  return { url, temporaryRoot: path.resolve(env.RUNNER_TEMP), mode, sourceHead: env.GITHUB_SHA };
}
export function assertNativeResult(mode, result) {
  assert.ok(Object.hasOwn(modes, mode)); assert.equal(result[modes[mode].marker], 'passed');
  assert.equal(result.actualPostgreSQL, true);
  if (mode === 'schema') {
    assert.equal(result.originalLedgerEntriesRetained, 38); assert.equal(result.noFinancialBackfill, true); assert.equal(result.newSourceTablesEmpty, true);
    assert.equal(result.tableHashes?.length, 107); assert.equal(new Set(result.tableHashes.map(row => row.table)).size, 107);
    for (const row of result.tableHashes) { assert.ok(typeof row.table === 'string' && row.table.length); assert.ok(Number.isSafeInteger(row.rowCount) && row.rowCount >= 0); assert.match(row.sha256, /^[a-f0-9]{64}$/); }
  } else {
    assert.equal(result.checkCount, 10); assert.equal(result.checks?.length, 10); assert.equal(new Set(result.checks).size, 10);
    assert.ok(result.checks.every(value => typeof value === 'string' && value.length > 10));
    assert.equal(result.actualOwnerAuthAndHttp, true); assert.equal(result.applicationPoolMaximum, 2);
    assert.equal(new Set(result.distinctBackendPids).size, 2); assert.ok(result.distinctBackendPids.every(pid => Number.isInteger(pid) && pid > 0));
    assert.equal(result.providerWrites, 0); assert.equal(result.externalRequests, 0); assert.equal(result.syntheticProviderTransport, true);
    assert.equal(result.genuineProviderVerified, false); assert.equal(result.wholeCaseGradeChanged, false);
    assert.equal(result.cdcFaultEnvelopesHeld, 5); assert.equal(result.cdcDocumentedEmptyAdvanced, true);
    assert.equal(result.schema, '0038_quickbooks_refund_reconciliation');
  }
  assert.equal(result.failed ?? 0, 0); assert.equal(result.skipped ?? 0, 0);
}
export function assertSchemaTap(text) {
  for (const [key, expected] of [['tests', 1], ['pass', 1], ['fail', 0], ['cancelled', 0], ['skipped', 0], ['todo', 0]]) {
    const matches = [...text.matchAll(new RegExp('^# ' + key + ' (\\d+)$', 'gm'))]; assert.equal(matches.length, 1); assert.equal(Number(matches[0][1]), expected);
  }
}
export function assertOwnedDatabase(actual, expected) {
  assert.match(expected.name, targetPattern); assert.match(String(expected.oid), /^[1-9][0-9]*$/); assert.equal(expected.owner, 'catalyst_ci');
  assert.ok(actual && actual.name === expected.name && String(actual.oid) === String(expected.oid));
  assert.equal(actual.owner, expected.owner); assert.equal(actual.marker, expected.marker); assert.equal(Number(actual.sessions), 0);
}
const identitySql = `SELECT d.datname name,d.oid::text oid,pg_get_userbyid(d.datdba) owner,
  shobj_description(d.oid,'pg_database') marker,
  (SELECT count(*)::int FROM pg_stat_activity a WHERE a.datname=d.datname) sessions
  FROM pg_database d WHERE d.datname=$1`;
function durable(file, value) { const fd = fs.openSync(file, 'wx'); try { fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
export async function runRefundNativeCI(mode, env = process.env) {
  let config; try { config = validateConfiguration(env, mode); } catch { throw Error("REFUND_CI_CONFIGURATION"); }
  const deadline = Date.now() + 180000;
  const remaining = () => { const ms = deadline - Date.now(); assert.ok(ms > 0, 'Bounded native gate deadline'); return ms; };
  const require = createRequire(path.join(root, 'artifacts/api-server/package.json')), dbRequire = createRequire(path.join(root, 'lib/db/package.json'));
  const { Client } = dbRequire('pg');
  const migrationFile = path.join(root, 'lib/db/scripts/migration-runner.mjs'); try { assertMigrationSource(fs.readFileSync(migrationFile)); } catch { throw Error("REFUND_CI_MIGRATION_SOURCE_PIN"); }
  const stat = fs.lstatSync(config.temporaryRoot); assert.ok(stat.isDirectory() && !stat.isSymbolicLink()); assert.equal(fs.realpathSync(config.temporaryRoot), config.temporaryRoot);
  const scratch = fs.mkdtempSync(path.join(config.temporaryRoot, 'refund-native-' + mode + '-'));
  const name = modes[mode].prefix + randomUUID().replaceAll('-', ''); assert.match(name, targetPattern);
  const marker = 'catalyst-refund-ci:' + randomUUID(), target = new URL(config.url); target.protocol = 'postgresql:'; target.pathname = '/' + name;
  const safe = Object.fromEntries(Object.entries(env).filter(([key]) => /^(path|home|tmpdir|temp|tmp|systemroot)$/i.test(key)));
  const secrets = [target.href, config.url.href, 'synthetic-ci-database-password', 'Synthetic-' + randomUUID(), 'Synthetic-' + randomUUID()];
  const redact = value => String(value).replace(/postgres(?:ql)?:\/\/\S+/gi, '[synthetic database URL]').split(secrets[2]).join('[synthetic credential]').split(secrets[3]).join('[synthetic credential]').split(secrets[4]).join('[synthetic credential]');
  const connect = async url => { const client = new Client({ connectionString: url.href, connectionTimeoutMillis: 5000, query_timeout: 10000 }); client.on('error', () => {}); await client.connect(); return client; };
  let admin, client, owned, child, childClosed = true, passed = false, stage = 'create-owned-database', failureCode, result;
  const stdout = path.join(scratch, 'native.stdout'), stderr = path.join(scratch, 'native.stderr');
  const redactLogs = () => { for (const file of [stdout, stderr]) if (fs.existsSync(file)) fs.writeFileSync(file, redact(fs.readFileSync(file, 'utf8'))); };
  try {
    admin = await connect(config.url); assert.equal((await admin.query(identitySql, [name])).rowCount, 0);
    await admin.query('CREATE DATABASE "' + name + '"'); await admin.query('COMMENT ON DATABASE "' + name + '" IS \'' + marker + '\'');
    const row = (await admin.query(identitySql, [name])).rows[0]; owned = { name, oid: row.oid, owner: row.owner, marker }; assertOwnedDatabase(row, owned);
    await admin.end(); admin = null; remaining();
    let entry, args;
    if (mode === 'schema') { entry = path.join(root, 'lib/db/scripts/quickbooks-refund-postgres.test.mjs'); args = ['--test', '--test-reporter=tap', entry]; }
    else {
      stage = 'migrate-fresh-database'; const migration = await import(pathToFileURL(migrationFile).href); client = await connect(target);
      await migration.runMigrations(client, { migrations: await migration.loadMigrations(), expectedColumns: await migration.loadExpectedColumns(), expectedForeignKeys: await migration.loadExpectedForeignKeys() });
      assert.equal((await client.query('select id from catalyst_schema_migrations order by id desc limit 1')).rows[0].id, '0038_quickbooks_refund_reconciliation');
      await client.end(); client = null; remaining(); stage = 'bundle-installed-workflow';
      const esbuild = require('esbuild'); entry = path.join(scratch, 'refund-workflow.mjs');
      try { await esbuild.build({ entryPoints: [path.join(root, 'artifacts/api-server/test-support/refund-reconciliation-workflow.ts')], outfile: entry, bundle: true, platform: 'node', format: 'esm', logLevel: 'silent', external: ['pg-native', 'argon2', 'pino', 'pino-http', 'pino-pretty'], plugins: [{ name: 'qualified-installed-externals', setup(build) { build.onResolve({ filter: /^(argon2|pino|pino-http|pino-pretty)$/ }, value => ({ path: pathToFileURL(require.resolve(value.path)).href, external: true })); } }], banner: { js: 'import {createRequire as fixtureRequire} from "node:module";globalThis.require=fixtureRequire(' + JSON.stringify(path.join(root, 'artifacts/api-server/package.json')) + ');' } }); } finally { esbuild.stop(); }
      args = [entry];
    }
    remaining(); stage = 'actual-native-' + mode; const a = fs.openSync(stdout, 'wx'), b = fs.openSync(stderr, 'wx'); let timer, outputOpen = true;
    try {
      child = spawn(process.execPath, args, { cwd: root, env: { ...safe, ...(mode === 'schema' ? { TEST_DATABASE_URL: target.href } : { DATABASE_URL: target.href }), APP_BASE_URL: 'http://127.0.0.1:64912', CATALYST_ISOLATED_TEST: 'true', PLATFORM_ENABLED: 'false', NODE_ENV: 'production', DEMO_MODE: 'false', DEMO_ACCESS_ENABLED: 'false', BACKGROUND_WORKERS_ENABLED: 'false', QUICKBOOKS_ENCRYPTION_KEY: secrets[3], QUICKBOOKS_WEBHOOK_VERIFIER: secrets[4], LOG_LEVEL: 'silent' }, stdio: ['ignore', 'pipe', 'pipe'] }); childClosed = false;
      const code = await new Promise((resolve, reject) => { let bytes = 0; for (const [stream, fd] of [[child.stdout, a], [child.stderr, b]]) stream.on('data', chunk => { if (!outputOpen) return; bytes += chunk.length; if (bytes > 4 * 1024 ** 2) { child.kill('SIGTERM'); reject(Error('BOUND_NATIVE_OUTPUT')); } else fs.writeSync(fd, chunk); }); child.once('error', reject); child.once('close', code => { childClosed = true; resolve(code); }); timer = setTimeout(() => { child.kill('SIGTERM'); reject(Error('BOUND_NATIVE_WORKFLOW')); }, remaining()); });
      assert.equal(code, 0, 'Native gate failed; synthetic diagnostics retained');
    } finally { clearTimeout(timer); outputOpen = false; fs.closeSync(a); fs.closeSync(b); }
    redactLogs(); const text = fs.readFileSync(stdout, 'utf8'); if (mode === 'schema') assertSchemaTap(text);
    const lines = text.split(/\r?\n/).map(line => line.replace(/^# /, '')).filter(line => line.startsWith('{"' + modes[mode].marker + '"')); assert.equal(lines.length, 1); result = JSON.parse(lines[0]); assertNativeResult(mode, result);
    stage = 'verify-and-drop-owned-database'; admin = await connect(config.url); assertOwnedDatabase((await admin.query(identitySql, [name])).rows[0], owned);
    durable(path.join(scratch, 'native-proof.json'), { mode, result, sourceHead: config.sourceHead, checks: modes[mode].checks, migrationRunnerSha256: migrationSha256, entrySha256: sha(fs.readFileSync(entry)), stdoutSha256: sha(fs.readFileSync(stdout)), stderrSha256: sha(fs.readFileSync(stderr)), applicationPoolMaximum: mode === 'refund' ? 2 : 0, dedicatedFixtureControlConnections: 1, schemaChildConnections: mode === 'schema' ? 1 : 0, controlConnectionsClosedBeforeChild: true, ownedDatabaseIdentityVerified: true });
    await admin.query('DROP DATABASE "' + name + '"'); assert.equal((await admin.query(identitySql, [name])).rowCount, 0); passed = true;
    console.log(JSON.stringify({ refundNativeCi: 'passed', mode, checks: modes[mode].checks, skipped: 0, applicationPoolMaximum: mode === 'refund' ? 2 : 0, dedicatedFixtureControlConnections: 1, providerWrites: 0, externalRequests: 0, ownedDatabaseDropped: true }));
  } catch { failureCode = 'REFUND_CI_' + stage.toUpperCase().replaceAll('-', '_'); throw Error(failureCode); }
  finally {
    if (child && !childClosed) { const closed = new Promise(resolve => child.once('exit', () => { childClosed = true; resolve(); })); child.kill('SIGTERM'); await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 5000))]); if (!childClosed) { child.kill('SIGKILL'); await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 5000))]); } }
    await client?.end().catch(() => {}); await admin?.end().catch(() => {}); redactLogs();
    durable(path.join(scratch, 'completion.json'), { status: passed ? 'PASSED_OWNED_DATABASE_DROPPED' : 'FAILED_HELD_UNTIL_DISPOSABLE_CI_SERVICE_END', stage, failureCode, childClosed, ownedDatabase: owned ?? null, syntheticOnly: true, sourceHead: config.sourceHead, wholeCaseGradeChanged: false });
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) { assert.equal(process.argv.length, 4); assert.equal(process.argv[2], '--execute'); runRefundNativeCI(process.argv[3]).catch(error => { console.error((/^REFUND_CI_[A-Z_]+$/.test(error?.message ?? '') ? error.message : 'REFUND_CI_PREFLIGHT') + ': inspect retained synthetic diagnostics if created'); process.exitCode = 1; }); }
