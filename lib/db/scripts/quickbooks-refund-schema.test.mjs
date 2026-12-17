import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { loadMigrations, runMigrations } from "./migration-runner.mjs";

test("0034 preserves prior stock and financial records and enforces immutable provider/refund-review history", { timeout: 60000 }, async () => {
  const snapshot = async number => JSON.parse(await readFile(new URL(`../migrations/meta/${number}_snapshot.json`, import.meta.url), "utf8"));
  const before = await snapshot("0033"), after = await snapshot("0034"); assert.equal(after.prevId, before.id);
  for (const [name, table] of Object.entries(before.tables)) {
    const next = structuredClone(after.tables[name]); if (name === "public.quickbooks_connections") delete next.columns.last_settlement_cdc_at;
    assert.deepEqual(next, table, "Every previous column/index/FK/check is preserved: " + name);
  }
  assert.equal(Object.keys(after.tables).length, Object.keys(before.tables).length + 3);
  for (const table of Object.values(after.tables).filter(table => !before.tables["public." + table.name])) for (const key of Object.values(table.foreignKeys)) assert.ok(Buffer.byteLength(key.name) <= 63, "PostgreSQL must not truncate a new FK name: " + key.name);
  const migrations = (await loadMigrations()).filter(row => row.id <= "0034_quickbooks_refund_reconciliation");
  assert.equal(migrations.at(-1).id, "0034_quickbooks_refund_reconciliation");
  const pg = new PGlite();
  try {
    await runMigrations(pg, { migrations: migrations.slice(0, -1) });
    await pg.query("INSERT INTO jobs(id,job_number,customer_name,flooring_type,material_status,priority_level,risk_level,status,created_at,updated_at) VALUES('legacy-refund-job','J-LEGACY','Fictional legacy source','Tile','Not Ordered','Low','Low','New Lead','2026-12-10','2026-12-10')");
    await pg.query("INSERT INTO invoices(id,invoice_number,job_id,customer_name,total,deposit_amount,paid_amount,credited_amount,refunded_amount,balance_amount,status,notes,created_at,updated_at) VALUES('legacy-refund-invoice','INV-LEGACY','legacy-refund-job','Fictional legacy source',3190,1000,500,100,25,1590,'Refunded','Do not adopt a manual refund','2026-12-10','2026-12-10')");
    await pg.query("INSERT INTO quickbooks_connections(id,realm_id,environment,encrypted_access_token,encrypted_refresh_token,access_token_expires_at,refresh_token_expires_at,last_cdc_at,created_at,updated_at) VALUES('synthetic-connection','777','sandbox','synthetic','synthetic','2099-01-01','2099-01-01','2026-12-10','2026-12-10','2026-12-10')");
    await pg.query("INSERT INTO products(id,name,category,unit,quantity_on_hand,barcode,created_at,updated_at) VALUES('retained-product','Fictional stock','Tile','sqft',920,'RETAINED-STOCK-BARCODE','2026-12-10','2026-12-10')");
    await pg.query("INSERT INTO warehouses(id,name,created_at,updated_at) VALUES('retained-warehouse','Fictional warehouse','2026-12-10','2026-12-10')");
    await pg.query("INSERT INTO inventory_movements(id,product_id,warehouse_id,quantity,kind,reason,idempotency_key,created_at) VALUES('retained-movement','retained-product','retained-warehouse',20,'receipt','Keep this fictional movement','retained-movement','2026-12-10')");
    const stock = (await pg.query("SELECT * FROM products WHERE id='retained-product'")).rows;
    const movements = (await pg.query("SELECT * FROM inventory_movements WHERE id='retained-movement'")).rows;
    const invoice = (await pg.query("select * from invoices")).rows, connection = (await pg.query("select * from quickbooks_connections")).rows, history = (await pg.query("select * from catalyst_schema_migrations order by id")).rows;
    assert.deepEqual((await runMigrations(pg, { migrations })).applied, ["0034_quickbooks_refund_reconciliation"]);
    assert.deepEqual((await pg.query("select * from invoices")).rows, invoice, "No inferred cash/credit/refund backfill or status change");
    assert.deepEqual((await pg.query("SELECT * FROM products WHERE id='retained-product'")).rows, stock);
    assert.deepEqual((await pg.query("SELECT * FROM inventory_movements WHERE id='retained-movement'")).rows, movements);
    const current = (await pg.query("select * from quickbooks_connections")).rows; assert.equal(current[0].last_settlement_cdc_at, null); delete current[0].last_settlement_cdc_at; assert.deepEqual(current, connection);
    assert.deepEqual((await pg.query("select * from catalyst_schema_migrations order by id")).rows.slice(0, history.length), history);
    for (const name of ["quickbooks_settlement_sources", "quickbooks_settlement_versions", "quickbooks_refund_reviews"]) assert.equal((await pg.query(`select count(*)::integer count from ${name}`)).rows[0].count, 0);
    await pg.query("insert into quickbooks_settlement_sources(id,realm_id,environment,entity_type,provider_id,created_at,updated_at) values('source','777','sandbox','RefundReceipt','9001','today','today')");
    await pg.query("insert into quickbooks_settlement_versions(id,source_id,fingerprint,connection_id,total_cents,currency,status,financial_evidence,observed_at,observation) values('version','source','hash','synthetic-connection',5000,'USD','recorded','{}','today','synthetic_read')");
    await pg.query("insert into quickbooks_refund_reviews(id,source_id,source_version_id,source_revision,invoice_id,invoice_edit_version,amount_cents,decision,reason,reviewed_by,reviewed_at,request_key,request_fingerprint,review_evidence) values('review','source','version',1,'legacy-refund-invoice','hash',5000,'associate','Fictional reviewed source','synthetic-owner','today','request','hash','{}')");
    for (const table of ["quickbooks_settlement_versions", "quickbooks_refund_reviews"]) { await assert.rejects(pg.query(`delete from ${table}`), /immutable/); await assert.rejects(pg.query(`update ${table} set id=id`), /immutable/); }
    await assert.rejects(pg.query("insert into quickbooks_settlement_sources(id,realm_id,environment,entity_type,provider_id,created_at,updated_at) values('duplicate','777','sandbox','RefundReceipt','9001','today','today')"));
    await assert.rejects(pg.query("insert into quickbooks_settlement_sources(id,realm_id,environment,entity_type,provider_id,created_at,updated_at) values('invalid','777','other','RefundReceipt','9002','today','today')"));
    assert.deepEqual((await runMigrations(pg, { migrations })).applied, []);
  } finally { await pg.close(); }
});
