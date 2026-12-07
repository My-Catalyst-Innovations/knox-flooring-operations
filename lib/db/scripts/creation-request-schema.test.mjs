import { test } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { loadMigrations, runMigrations } from "./migration-runner.mjs";

test("creation receipts uniquely scope request keys and survive target deletion", async () => {
  const pg = new PGlite();
  try {
    await runMigrations(pg, { migrations: await loadMigrations() });
    const insert = "INSERT INTO creation_requests(id,workspace_key,actor_user_id,operation,request_key,payload_hash,resource_id,created_at) VALUES($1,$2,$3,$4,'same-request-key',$5,'deleted-resource','2026-12-07')";
    await pg.query(insert, ["first", "workspace-a", "owner-a", "lead.create", "a".repeat(64)]);
    await assert.rejects(pg.query(insert, ["duplicate", "workspace-a", "owner-a", "lead.create", "a".repeat(64)]), /unique/);
    await pg.query(insert, ["other-company", "workspace-b", "owner-a", "lead.create", "a".repeat(64)]);
    await pg.query(insert, ["other-actor", "workspace-a", "owner-b", "lead.create", "a".repeat(64)]);
    await pg.query(insert, ["other-operation", "workspace-a", "owner-a", "task.create", "a".repeat(64)]);
    assert.equal((await pg.query("SELECT count(*)::int AS n FROM creation_requests")).rows[0].n, 4);
    assert.equal((await pg.query("SELECT count(*)::int AS n FROM leads")).rows[0].n, 0);
  } finally { await pg.close(); }
});
