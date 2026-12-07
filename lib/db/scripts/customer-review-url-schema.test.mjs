import { test } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { loadExpectedColumns, loadMigrations, runMigrations } from "./migration-runner.mjs";
import { assertMigrationsApplied, schemaMigrationIds } from "../src/migration-state.ts";

test("review URL migration adds an empty opt-in field while preserving company profile and business data", async () => {
  const pg = new PGlite();
  try {
    const migrations = await loadMigrations();
    const last = migrations.at(-1);
    assert.equal(last.id, "0034_customer_review_url");
    assert.deepEqual(migrations.map(migration => migration.id), [...schemaMigrationIds]);
    assert.equal(last.sql.trim(), 'ALTER TABLE "settings" ADD COLUMN "customer_review_url" text DEFAULT \'\' NOT NULL;');
    await runMigrations(pg, { migrations: migrations.slice(0, -1) });
    await pg.query("INSERT INTO settings(id,company_name,website) VALUES(1,'Fictional Company','https://company.example.test')");
    await pg.query("INSERT INTO jobs(id,job_number,customer_name,flooring_type,material_status,priority_level,risk_level,status,created_at,updated_at) VALUES('retained-job','J-FIXTURE','Fictional Customer','Tile','Not Ordered','Low','Low','Approved','2026-12-07','2026-12-07')");
    const retainedJob = (await pg.query("SELECT to_jsonb(j) AS job FROM jobs j WHERE id='retained-job'")).rows[0].job;
    const before = (await pg.query("SELECT to_jsonb(s) AS profile FROM settings s WHERE id=1")).rows[0].profile;
    const result = await runMigrations(pg, { migrations, expectedColumns: await loadExpectedColumns() });
    await assertMigrationsApplied(pg);
    assert.deepEqual(result.applied, [last.id]);
    const after = (await pg.query("SELECT to_jsonb(s) AS profile FROM settings s WHERE id=1")).rows[0].profile;
    assert.deepEqual(after, { ...before, customer_review_url: "" });
    assert.deepEqual((await pg.query("SELECT to_jsonb(j) AS job FROM jobs j WHERE id='retained-job'")).rows[0].job, retainedJob);
    assert.equal((await pg.query("SELECT count(*)::int AS count FROM quickbooks_sync_jobs")).rows[0].count, 0);
    const exact = "https://reviews.example.test/Form?source=AbC%2F1#write";
    await pg.query("UPDATE settings SET customer_review_url=$1 WHERE id=1", [exact]);
    assert.equal((await pg.query("SELECT customer_review_url FROM settings WHERE id=1")).rows[0].customer_review_url, exact);
    assert.deepEqual((await runMigrations(pg, { migrations })).applied, []);
  } finally { await pg.close(); }
});
