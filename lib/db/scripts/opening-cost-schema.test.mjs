import { test } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { loadMigrations, runMigrations } from "./migration-runner.mjs";

test("0032 preserves legacy unknown costs and requires immutable matching reviewed-opening provenance", { timeout: 60000 }, async () => {
  const pg = new PGlite();
  try {
    const migrations = (await loadMigrations()).filter(row => row.id <= "0032_reviewed_opening_cost");
    await runMigrations(pg, { migrations: migrations.filter(row => row.id < "0032_") });
    await pg.query("INSERT INTO products(id,name,category,unit,cost,quantity_on_hand,created_at,updated_at) VALUES('legacy','Fictional legacy','Tile','box',60,5,'2026-11-29','2026-11-29')");
    await pg.query("INSERT INTO inventory_movements(id,product_id,quantity,kind,reason,idempotency_key,created_at) VALUES('legacy-opening','legacy',5,'opening','Unknown historical cost','legacy-opening','2026-11-29')");
    const before = (await pg.query("SELECT * FROM inventory_movements")).rows;
    assert.deepEqual((await runMigrations(pg, { migrations })).applied, ["0032_reviewed_opening_cost"]);
    assert.deepEqual((await pg.query("SELECT * FROM inventory_movements")).rows, before);
    const insert = "INSERT INTO inventory_movements(id,product_id,quantity,kind,reason,idempotency_key,acquisition_unit_cost,cost_allocations,actor_user_id,created_at) VALUES($1,'legacy',3,'opening','Reviewed fixture',$1,48,$2,'owner','2026-11-30')";
    const layer = { layerId: "opening:0", sourceMovementId: "opening", source: "reviewed_opening", acquiredAt: "2026-11-30", quantity: 3, unitCost: "48.000000" };
    await assert.rejects(pg.query(insert, ["bad", JSON.stringify([{ ...layer, unitCost: "60.000000" }])]), /must match/);
    await assert.rejects(pg.query(insert, ["empty", null]), /requires/);
    await pg.query(insert, ["opening", JSON.stringify([layer])]);
    await assert.rejects(pg.query("UPDATE inventory_movements SET quantity=4 WHERE id='opening'"), /immutable/);
    await assert.rejects(pg.query("DELETE FROM inventory_movements WHERE id='opening'"), /immutable/);
    assert.deepEqual((await runMigrations(pg, { migrations })).applied, []);
  } finally { await pg.close(); }
});
