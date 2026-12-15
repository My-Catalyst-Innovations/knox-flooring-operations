/** Native upgrade check. Only the reviewed managed owner supplies this new UUID DB. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { loadMigrations, loadExpectedColumns, loadExpectedForeignKeys, runMigrations } from "./migration-runner.mjs";

test("actual0037→0038 preserves all107 previous tables and38 ledger entries without financial adoption", { timeout: 120000 }, async () => {
  assert.equal(process.env.CATALYST_ISOLATED_TEST, "true"); assert.ok(process.env.TEST_DATABASE_URL);
  const url = new URL(process.env.TEST_DATABASE_URL); assert.equal(url.protocol, "postgresql:"); assert.equal(url.hostname, "127.0.0.1"); assert.match(url.pathname, /^\/qbo_refund_migration_[a-f0-9]{32}$/);
  const client = new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 10000, query_timeout: 15000 }); await client.connect();
  try {
    assert.equal((await client.query("select to_regclass('public.catalyst_schema_migrations') name")).rows[0].name, null, "A brand-new owner-allocated database is required");
    for (const key of await loadExpectedForeignKeys()) assert.ok(Buffer.byteLength(key.name) <= 63, "Runtime FK names must fit PostgreSQL identifiers");
    const all = await loadMigrations(); assert.equal(all.length, 39); assert.equal(all.at(-1).id, "0038_quickbooks_refund_reconciliation");
    await runMigrations(client, { migrations: all.slice(0, 38) });
    await client.query("insert into jobs(id,job_number,customer_name,flooring_type,material_status,priority_level,risk_level,status,created_at,updated_at) values('legacy-refund-job','J-SYNTHETIC','Fictional migration source','Tile','Not Ordered','Low','Low','New Lead','2026-12-10','2026-12-10')");
    await client.query("insert into invoices(id,invoice_number,job_id,customer_name,total,deposit_amount,paid_amount,credited_amount,refunded_amount,balance_amount,status,notes,created_at,updated_at) values('legacy-refund-invoice','INV-SYNTHETIC','legacy-refund-job','Fictional migration source',3190,1000,500,100,25,1590,'Refunded','Preserve manual history','2026-12-10','2026-12-10')");
    await client.query("insert into quickbooks_connections(id,realm_id,environment,encrypted_access_token,encrypted_refresh_token,access_token_expires_at,refresh_token_expires_at,last_cdc_at,created_at,updated_at) values('synthetic-source','777','sandbox','synthetic','synthetic','2099-01-01','2099-01-01','2026-12-10','2026-12-10','2026-12-10')");
    const snapshot = JSON.parse(await readFile(new URL("../migrations/meta/0037_snapshot.json", import.meta.url), "utf8")), tables = Object.values(snapshot.tables); assert.equal(tables.length, 107);
    const hashes = async () => {
      const rows = [];
      for (const table of tables) {
        const columns = Object.keys(table.columns).map(name => '"' + name + '"').join(",");
        const result = await client.query('select row_to_json(t)::text value from (select ' + columns + ' from "' + table.name + '") t order by row_to_json(t)::text');
        rows.push({ table: table.name, rowCount: result.rowCount, sha256: createHash("sha256").update(JSON.stringify(result.rows)).digest("hex") });
      }
      return rows;
    };
    const before = await hashes(), ledger = (await client.query("select * from catalyst_schema_migrations order by id")).rows;
    assert.deepEqual((await runMigrations(client, { migrations: all, expectedColumns: await loadExpectedColumns(), expectedForeignKeys: await loadExpectedForeignKeys() })).applied, ["0038_quickbooks_refund_reconciliation"]);
    assert.deepEqual(await hashes(), before); assert.deepEqual((await client.query("select * from catalyst_schema_migrations order by id")).rows.slice(0, 38), ledger);
    assert.equal((await client.query("select last_settlement_cdc_at from quickbooks_connections")).rows[0].last_settlement_cdc_at, null);
    for (const name of ["quickbooks_settlement_sources", "quickbooks_settlement_versions", "quickbooks_refund_reviews"]) assert.equal(Number((await client.query("select count(*) n from " + name)).rows[0].n), 0);
    console.log(JSON.stringify({ refundSchemaNative: "passed", actualPostgreSQL: true, tableHashes: before, originalLedgerEntriesRetained: 38, noFinancialBackfill: true, newSourceTablesEmpty: true }));
  } finally { await client.end(); }
});
