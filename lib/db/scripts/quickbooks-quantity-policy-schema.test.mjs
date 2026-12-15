import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { loadMigrations, runMigrations } from "./migration-runner.mjs";

test("0036 preserves schema35/history and stores separate reviewed company quantity choices", { timeout: 60000 }, async () => {
  const snapshot = async id => JSON.parse(await readFile(new URL(`../migrations/meta/${id}_snapshot.json`, import.meta.url), "utf8"));
  const before = await snapshot("0035"), after = await snapshot("0036");
  assert.equal(after.prevId, before.id);
  for (const [name, table] of Object.entries(before.tables)) assert.deepEqual(after.tables[name], table, name);
  assert.equal(Object.keys(after.tables).length, Object.keys(before.tables).length + 1);
  const migrations = await loadMigrations();
  assert.equal(migrations[36].id, "0036_quickbooks_quantity_policy");
  assert.equal(migrations[37].id, "0037_invoice_verified_credits");
  assert.equal(migrations.at(-1).id, "0038_quickbooks_refund_reconciliation");
  assert.equal(migrations.length, 39);
  const quantityMigrations = migrations.slice(0, 37);
  const runtimeIds = (await readFile(new URL("../src/migration-state.ts", import.meta.url), "utf8")).match(/"\d{4}_[a-z0-9_]+"/g).map(value => JSON.parse(value));
  assert.deepEqual(runtimeIds, migrations.map(row => row.id), "runtime release gate must recognize exactly the complete migration journal");
  const pg = new PGlite();
  try {
    await runMigrations(pg, { migrations: migrations.slice(0, 36) });
    await pg.query("INSERT INTO customers(id,name,created_at,updated_at) VALUES('retained','Retained fictional customer','2026-12-14','2026-12-14')");
    const history = (await pg.query("select * from catalyst_schema_migrations order by id")).rows;
    assert.deepEqual((await runMigrations(pg, { migrations: quantityMigrations })).applied, ["0036_quickbooks_quantity_policy"]);
    assert.deepEqual((await pg.query("select * from catalyst_schema_migrations order by id")).rows.slice(0, 36), history);
    assert.equal((await pg.query("select name from customers where id='retained'")).rows[0].name, "Retained fictional customer");
    assert.equal((await pg.query("select * from quickbooks_company_quantity_policies")).rows.length, 0, "no company mode is silently backfilled");
    await pg.query("insert into quickbooks_company_quantity_policies(environment,realm_id,created_at,updated_at) values('sandbox','123','today','today')");
    assert.equal((await pg.query("select mode from quickbooks_company_quantity_policies")).rows[0].mode, "unreviewed");
    await pg.query("insert into quickbooks_company_quantity_policies values('production','123','works_only',1,'owner','today','today','today'),('sandbox','456','qbo_quantities',1,'owner','today','today','today')");
    assert.equal((await pg.query("select * from quickbooks_company_quantity_policies")).rows.length, 3);
    for (const sql of [
      "update quickbooks_company_quantity_policies set mode='works_only' where environment='sandbox' and realm_id='123'",
      "update quickbooks_company_quantity_policies set mode='invalid' where environment='sandbox' and realm_id='123'",
      "update quickbooks_company_quantity_policies set revision=-1 where environment='sandbox' and realm_id='123'",
      "insert into quickbooks_company_quantity_policies values('sandbox','123','unreviewed',0,null,null,'today','today')",
    ]) await assert.rejects(pg.query(sql));
    assert.deepEqual((await runMigrations(pg, { migrations: quantityMigrations })).applied, []);
  } finally { await pg.close(); }
});
