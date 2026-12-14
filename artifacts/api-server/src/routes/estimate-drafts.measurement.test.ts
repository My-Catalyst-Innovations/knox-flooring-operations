import express from "express";
import request from "supertest";
import { beforeEach, expect, it, vi } from "vitest";
const fixture = vi.hoisted(() => ({ rows: {} as Record<string, any[]>, reads: [] as string[], writes: [] as string[] }));
vi.mock("@workspace/db", async () => {
  const schema = await import("@workspace/db/schema");
  const { getTableName } = await import("drizzle-orm");
  const { PgDialect } = await import("drizzle-orm/pg-core");
  const dialect = new PgDialect();
  const db: any = {
    select: () => ({ from: (table: any) => {
      const name = getTableName(table); fixture.reads.push(name);
      const select = (params: unknown[] = []) => structuredClone((fixture.rows[name] ?? []).filter(row => !params.length || params.includes(row.id)));
      return { then: (resolve: any) => Promise.resolve(select()).then(resolve), limit: async () => select(),
        where: (condition: any) => {
          const params = dialect.sqlToQuery(condition).params;
          const filtered = () => select(params).filter(row => name !== "estimate_drafts" || params.length < 2 || params.includes(row.ownerUserId));
          return { then: (resolve: any) => Promise.resolve(filtered()).then(resolve), for: async () => filtered() };
        } };
    } }),
    execute: async () => {},
    insert: (table: any) => ({ values: (value: any) => ({ returning: async () => {
      const name = getTableName(table); fixture.writes.push(name);
      if (name !== "estimate_drafts") throw new Error("No early job, customer, proposal or business write is permitted");
      const row = { revision: 1, state: "Draft", ...structuredClone(value) };
      (fixture.rows[name] ??= []).push(row); return [structuredClone(row)];
    } }) }),
    update: (table: any) => ({ set: (value: any) => ({ where: (condition: any) => ({ returning: async () => {
      const name = getTableName(table); fixture.writes.push(name);
      if (name !== "estimate_drafts") throw new Error("Only the explicit draft may change");
      const params = dialect.sqlToQuery(condition).params;
      const row = fixture.rows[name].find(row => params.includes(row.id));
      Object.assign(row, structuredClone(value)); return [structuredClone(row)];
    } }) }) }),
    delete: () => { throw new Error("No delete is part of measurement reuse"); },
    transaction: async (run: any) => {
      const prior = structuredClone(fixture.rows);
      try { return await run(db); } catch (error) { fixture.rows = prior; throw error; }
    },
  };
  return { ...schema, db };
});
vi.mock("../lib/auth", () => ({ getSession: vi.fn(), SESSION_COOKIE: "synthetic" }));
vi.mock("../lib/conversions", () => ({ insertSnapshotJob: () => { throw new Error("Job creation must remain an explicit later action"); } }));
import router from "./estimate-drafts";
function app(role = "owner", actualRole = role, userId = "fictional-owner") {
  return express().use(express.json(), (req, _res, next) => {
    req.auth = { userId, role, actualRole, previewRole: role === actualRole ? null : role, csrfToken: "synthetic", name: "Fictional", email: "fictional@example.invalid" } as Express.Request["auth"];
    next();
  }, router);
}
const measurement = { id: "measurement-a", leadId: "lead-a", label: "Two saved rooms", updatedAt: "2026-12-09T12:00:00.000Z", totalSqft: 300, rooms: [{ name: "Living Room", lengthFt: 12, widthFt: 15, sqft: 180 }, { name: "Bedroom", lengthFt: 10, widthFt: 12, sqft: 120 }] };
const body = () => ({ id: "10000000-0000-4000-8000-000000000001", title: "Fictional measured estimate", inputs: {
  leadId: "lead-a", customerName: "Fictional", city: "Knoxville", flooringType: "Hardwood", rooms: [{ id: "one", name: "Living Room", length: 12, width: 15 }, { id: "two", name: "Bedroom", length: 10, width: 12 }], lines: [], allowances: [], notes: "", policyVersion: 1, laborRate: null, wastePercent: 10, targetMarginPercent: 25,
  measurementSource: { id: measurement.id, leadId: measurement.leadId, label: measurement.label, updatedAt: measurement.updatedAt },
} });
beforeEach(() => {
  fixture.rows = { measurements: [structuredClone(measurement)], leads: [{ id: "lead-a", customerId: null, siteId: null }], products: [], settings: [{}], estimate_drafts: [] };
  fixture.reads = []; fixture.writes = [];
});
it.each(["owner", "sales"])("%s saves the two-room snapshot and retry returns the same draft without an early job", async role => {
  const first = await request(app(role)).post("/estimate-drafts").send(body()).expect(201);
  expect(first.body.snapshot.rawSqFt).toBe(300); expect(first.body.inputs.measurementSource).toEqual(body().inputs.measurementSource);
  const retry = await request(app(role)).post("/estimate-drafts").send(body()).expect(201);
  expect(retry.body.id).toBe(first.body.id); expect(fixture.rows.estimate_drafts).toHaveLength(1);
  expect(fixture.writes).toEqual(["estimate_drafts"]);
});
it.each([["operations", "operations"], ["installer", "installer"], ["operations", "owner"]])("effective %s (actual %s) cannot save or read draft context", async (role, actual) => {
  await request(app(role, actual)).post("/estimate-drafts").send(body()).expect(403);
  await request(app(role, actual)).get("/estimate-drafts").expect(403);
  expect(fixture.reads).toEqual([]); expect(fixture.writes).toEqual([]);
});
it("stale or wrong-lead geometry cannot create a saved draft", async () => {
  fixture.rows.measurements[0].updatedAt = "2026-12-10T12:00:00.000Z";
  await request(app()).post("/estimate-drafts").send(body()).expect(409);
  fixture.rows.measurements[0] = { ...measurement, leadId: "other-lead" };
  await request(app()).post("/estimate-drafts").send(body()).expect(404);
  expect(fixture.writes).toEqual([]);
});
it("a changed customer/site binding is rejected before draft creation", async () => {
  fixture.rows.leads[0].customerId = "new-customer";
  await request(app()).post("/estimate-drafts").send(body()).expect(409);
  expect(fixture.writes).toEqual([]);
});
it("resumes an editable saved snapshot after source deletion without refreshing or losing measured rooms", async () => {
  const first = await request(app()).post("/estimate-drafts").send(body()).expect(201);
  fixture.rows.measurements = []; fixture.rows.leads = []; fixture.reads = [];
  const inputs = { ...first.body.inputs, notes: "Reviewed after measurement changed", rooms: [{ ...first.body.inputs.rooms[0], width: 20 }] };
  const result = await request(app()).patch(`/estimate-drafts/${first.body.id}`).send({ inputs, revision: 1 }).expect(200);
  expect(result.body.inputs.rooms[0].width).toBe(20); expect(result.body.inputs.notes).toBe(inputs.notes);
  expect(fixture.reads).not.toContain("measurements"); expect(fixture.reads).not.toContain("leads");
  await request(app()).patch(`/estimate-drafts/${first.body.id}`).send({ inputs: { ...inputs, measurementSource: undefined }, revision: 2 }).expect(409);
  expect(fixture.rows.estimate_drafts[0].revision).toBe(2);
});
it("retains per-user draft ownership and revision protection for measurement snapshots", async () => {
  const first = await request(app()).post("/estimate-drafts").send(body()).expect(201);
  await request(app("sales", "sales", "other-owner")).get(`/estimate-drafts/${first.body.id}`).expect(404);
  await request(app()).patch(`/estimate-drafts/${first.body.id}`).send({ inputs: first.body.inputs, revision: 9 }).expect(409);
  expect(fixture.rows.estimate_drafts[0].revision).toBe(1);
});
