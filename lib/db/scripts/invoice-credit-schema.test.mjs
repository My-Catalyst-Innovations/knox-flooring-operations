import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { loadMigrations, runMigrations } from "./migration-runner.mjs";

test("0037 adds only verified credit storage and preserves all existing invoice amounts without reclassification", { timeout: 60000 }, async () => {
  const snapshot = async id => JSON.parse(await readFile(new URL(`../migrations/meta/${id}_snapshot.json`, import.meta.url), "utf8"));
  const before = await snapshot("0036"), after = await snapshot("0037");
  assert.equal(after.prevId, before.id);
  assert.equal(Object.keys(after.tables).length, Object.keys(before.tables).length);
  for (const [name, table] of Object.entries(before.tables)) {
    if (name !== "public.invoices") { assert.deepEqual(after.tables[name], table, name); continue; }
    const restored = structuredClone(after.tables[name]);
    delete restored.columns.credited_amount; delete restored.checkConstraints.invoices_credited_amount_check;
    assert.deepEqual(restored, table, "All existing invoice definitions remain exact");
  }
  const complete = await loadMigrations();
  assert.equal(complete.length, 39); assert.equal(complete.at(-1).id, "0038_quickbooks_refund_reconciliation");
  const migrations = complete.slice(0, 38);
  assert.equal(migrations.at(-1).id, "0037_invoice_verified_credits");
  const pg = new PGlite();
  try {
    await runMigrations(pg, { migrations: migrations.slice(0, 37) });
    await pg.query("INSERT INTO jobs(id,job_number,customer_name,flooring_type,material_status,priority_level,risk_level,status,est_start_date,share_token,created_at,updated_at) VALUES('legacy-credit-job','J-CREDIT','Fictional migration record','Tile','Not Ordered','Normal','Low','Scheduled','2026-12-10','retained-token','2026-12-10','2026-12-10')");
    await pg.query("INSERT INTO invoices(id,invoice_number,job_id,customer_name,total,deposit_amount,paid_amount,balance_amount,status,notes,created_at,updated_at) VALUES('legacy-credit-invoice','INV-CREDIT','legacy-credit-job','Fictional migration record',3190,1000,600,1590,'Partial','Migration must not infer a credit','2026-12-10','2026-12-10')");
    const prior = (await pg.query("select * from invoices where id='legacy-credit-invoice'")).rows[0];
    const history = (await pg.query("select * from catalyst_schema_migrations order by id")).rows;
    assert.deepEqual((await runMigrations(pg, { migrations })).applied, ["0037_invoice_verified_credits"]);
    const current = (await pg.query("select * from invoices where id='legacy-credit-invoice'")).rows[0];
    assert.equal(current.credited_amount, 0); delete current.credited_amount;
    assert.deepEqual(current, prior, "Migration neither guesses cash nor backfills credit from a balance delta");
    assert.deepEqual((await pg.query("select * from catalyst_schema_migrations order by id")).rows.slice(0, 37), history);
    for (const value of ["-1", "'Infinity'::real", "'NaN'::real", "NULL"]) await assert.rejects(pg.query(`update invoices set credited_amount=${value} where id='legacy-credit-invoice'`));
    await pg.query("update invoices set credited_amount=100 where id='legacy-credit-invoice'");
    assert.equal((await pg.query("select credited_amount from invoices where id='legacy-credit-invoice'")).rows[0].credited_amount, 100);
    assert.deepEqual((await runMigrations(pg, { migrations })).applied, []);
  } finally { await pg.close(); }
});
