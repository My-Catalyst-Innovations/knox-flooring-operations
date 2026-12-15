import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { validateConfiguration, assertNativeResult, assertSchemaTap, assertOwnedDatabase, assertMigrationSource } from './verify-refund-postgres.mjs';
const env = { CI: 'true', GITHUB_ACTIONS: 'true', CATALYST_ISOLATED_TEST: 'true', GITHUB_SHA: 'a'.repeat(40), RUNNER_TEMP: '/tmp/catalyst-fixture', TEST_DATABASE_URL: 'postgres://catalyst_ci:synthetic-ci-database-password@127.0.0.1:5432/catalyst_test' };
test('requires exact explicit disposable Linux CI scope before any database work', () => {
  for (const mode of ['schema', 'refund']) assert.equal(validateConfiguration(env, mode, 'linux').mode, mode);
  for (const change of [{ CI: 'false' }, { GITHUB_ACTIONS: 'false' }, { CATALYST_ISOLATED_TEST: 'false' }, { GITHUB_SHA: 'unreviewed' }, { RUNNER_TEMP: '' }, { TEST_DATABASE_URL: env.TEST_DATABASE_URL.replace('127.0.0.1', 'remote.example') }, { TEST_DATABASE_URL: env.TEST_DATABASE_URL.replace('127.0.0.1', 'localhost') }, { TEST_DATABASE_URL: env.TEST_DATABASE_URL.replace(':5432', ':5433') }, { TEST_DATABASE_URL: env.TEST_DATABASE_URL.replace('/catalyst_test', '/business') }, { TEST_DATABASE_URL: env.TEST_DATABASE_URL.replace('catalyst_ci:', 'postgres:') }, { TEST_DATABASE_URL: env.TEST_DATABASE_URL + '?sslmode=disable' }, { TEST_DATABASE_URL: env.TEST_DATABASE_URL.replace('synthetic-ci-database-password', 'private') }]) assert.throws(() => validateConfiguration({ ...env, ...change }, 'refund', 'linux'));
  for (const mode of ['other', '__proto__']) assert.throws(() => validateConfiguration(env, mode, 'linux'));
  assert.throws(() => validateConfiguration(env, 'refund', 'win32'));
});
const refund = { refundReconciliationNative: 'passed', checkCount: 10, checks: Array.from({ length: 10 }, (_, n) => 'Meaningful fixed workflow check ' + n), actualPostgreSQL: true, actualOwnerAuthAndHttp: true, applicationPoolMaximum: 2, distinctBackendPids: [11, 12], providerWrites: 0, externalRequests: 0, syntheticProviderTransport: true, genuineProviderVerified: false, wholeCaseGradeChanged: false, cdcFaultEnvelopesHeld: 5, cdcDocumentedEmptyAdvanced: true, schema: '0038_quickbooks_refund_reconciliation' };
test('requires every actual refund workflow group, real auth/pool evidence and zero external/provider writes', () => {
  assertNativeResult('refund', refund);
  for (const change of [{ checkCount: 9 }, { checks: refund.checks.slice(1) }, { checks: Array(10).fill('same check repeated') }, { actualPostgreSQL: false }, { actualOwnerAuthAndHttp: false }, { applicationPoolMaximum: 3 }, { distinctBackendPids: [11, 11] }, { providerWrites: 1 }, { externalRequests: 1 }, { genuineProviderVerified: true }, { cdcFaultEnvelopesHeld: 4 }, { cdcDocumentedEmptyAdvanced: false }, { skipped: 1 }, { failed: 1 }, { schema: '0037_invoice_verified_credits' }]) assert.throws(() => assertNativeResult('refund', { ...refund, ...change }));
});
const schema = { refundSchemaNative: 'passed', actualPostgreSQL: true, originalLedgerEntriesRetained: 38, noFinancialBackfill: true, newSourceTablesEmpty: true, tableHashes: Array.from({ length: 107 }, (_, n) => ({ table: 'table_' + n, rowCount: n, sha256: 'b'.repeat(64) })) };
const tap = 'TAP version 13\n# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';
test('requires all original table/ledger preservation plus exactly one passing native schema assertion', () => {
  assertNativeResult('schema', schema); assertSchemaTap(tap);
  for (const change of [{ actualPostgreSQL: false }, { originalLedgerEntriesRetained: 37 }, { noFinancialBackfill: false }, { newSourceTablesEmpty: false }, { tableHashes: schema.tableHashes.slice(1) }, { tableHashes: [...schema.tableHashes.slice(1), schema.tableHashes[1]] }]) assert.throws(() => assertNativeResult('schema', { ...schema, ...change }));
  for (const [before, after] of [['# pass 1', '# pass 0'], ['# tests 1', '# tests 2'], ['# skipped 0', '# skipped 1'], ['# todo 0', '# todo 1']]) assert.throws(() => assertSchemaTap(tap.replace(before, after)));
  assert.throws(() => assertSchemaTap(tap + '# pass 1\n'));
});
test('permits only exact new UUID/OID/owner/shared-marker with zero sessions for disposal', () => {
  const expected = { name: 'qbo_refund_' + 'a'.repeat(32), oid: '123', owner: 'catalyst_ci', marker: 'catalyst-refund-ci:owned' }, actual = { ...expected, sessions: 0 }; assertOwnedDatabase(actual, expected);
  for (const change of [{ oid: '124' }, { owner: 'other' }, { marker: 'other' }, { name: 'business' }, { sessions: 1 }]) assert.throws(() => assertOwnedDatabase({ ...actual, ...change }, expected));
  assert.throws(() => assertOwnedDatabase(actual, { ...expected, name: 'business' }));
});

test('pins exact canonical Git/Linux migration source and rejects Windows CRLF transport bytes', () => {
  const repo = process.cwd(), args = ['-c', 'safe.directory=' + repo, ...(process.platform === 'win32' ? ['-c', 'safe.directory=C:/Projects/Catalyst Flooring'] : []), 'show', 'HEAD:lib/db/scripts/migration-runner.mjs'];
  const git = spawnSync('git', args, { cwd: repo, encoding: null, windowsHide: true }); assert.equal(git.status, 0);
  const lf = git.stdout, crlf = Buffer.from(lf.toString('utf8').replace(/\n/g, '\r\n'));
  assert.ok(!lf.includes(Buffer.from('\r\n'))); assert.notEqual(createHash('sha256').update(lf).digest('hex'), createHash('sha256').update(crlf).digest('hex'));
  assert.deepEqual(Buffer.from(crlf.toString('utf8').replace(/\r\n/g, '\n')), lf);
  assert.doesNotThrow(() => assertMigrationSource(lf)); assert.throws(() => assertMigrationSource(crlf));
});
