import express from "express";
import request from "supertest";
import { beforeEach, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ rows: {} as Record<string, any[]>, calls: [] as string[], transactions: 0 }));
vi.mock("@workspace/db", () => {
  const tables = Object.fromEntries(["materials", "jobs", "auditEvents", "jobMaterials", "products", "settings", "crewBookings", "inventoryReservations", "inventoryMovements", "purchaseOrders", "purchaseOrderLines", "purchaseReceiptLines"].map(name => [name + "Table", { name, id: "id", jobId: "jobId", revision: "revision" }]));
  const database: any = {
    select: (projection?: unknown) => ({ from: (table: { name: string }) => {
      let joined = false;
      const query: any = {
        where: () => query, for: () => query, limit: () => query,
        innerJoin: () => { joined = true; return query; },
        then: (resolve: any, reject: any) => Promise.resolve(joined ? state.rows.materials.map(material => ({ material, jobRevision: state.rows.jobs[0].revision })) : structuredClone(state.rows[table.name])).then(resolve, reject),
      }; return query;
    } }),
    update: (table: { name: string }) => ({ set: (values: unknown) => ({ where: () => {
      state.calls.push(`update:${table.name}`);
      const rows = state.rows[table.name] = state.rows[table.name].map(row => ({ ...row, ...values as any }));
      return { returning: async () => structuredClone(rows), then: (resolve: any, reject: any) => Promise.resolve().then(resolve, reject) };
    } }) }),
    insert: (table: { name: string }) => ({ values: (value: any) => {
      state.calls.push(`insert:${table.name}`); state.rows[table.name].push(value);
      return { returning: async () => [structuredClone(value)], then: (resolve: any, reject: any) => Promise.resolve().then(resolve, reject) };
    } }),
    execute: async () => {},
  };
  database.transaction = async (fn: (tx: any) => unknown) => {
    state.transactions++; const before = structuredClone(state.rows);
    try { return await fn(database); } catch (error) { state.rows = before; throw error; }
  };
  return { db: database, ...tables };
});
vi.mock("../middlewares/auth", () => ({ requireRole: () => (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock("../lib/job-cutover", () => ({ assertCutoverJobEdit: vi.fn(), assertCutoverOperationalTransition: vi.fn() }));
import materialsRouter from "./materials";
import requirementsRouter from "./job-materials";
import { materialFingerprint } from "../lib/material-readiness";
import { jobReadiness } from "../lib/job-readiness";
import { db } from "@workspace/db";
const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.auth = { userId: "owner" } as any; req.log = { warn: vi.fn() } as any; next(); });
app.use(materialsRouter); app.use(requirementsRouter);
app.use((error: any, _req: any, res: any, _next: any) => res.status(error.status ?? 500).json({ error: error.message }));
beforeEach(() => {
  state.calls = []; state.transactions = 0;
  state.rows = {
    jobs: [{ id: "job-1", revision: 1, jobNumber: "J-1", customerName: "Fictional", city: "Knoxville", flooringType: "Carpet", materialStatus: "Received" }],
    materials: [{ id: "material-1", jobId: "job-1", jobNumber: "J-1", customer: "Fictional", city: "Knoxville", flooringType: "Carpet", supplier: "Supplier", orderedDate: "2026-11-29", expectedDeliveryDate: "2026-12-02", actualDeliveryDate: null, received: true, damaged: false, missingItems: "", notes: "Original", status: "Received" }],
    products: [{ id: "special", unit: "sqft", inventoryType: "Special Order" }], jobMaterials: [], auditEvents: [], settings: [{ transitionPolicy: { requireReceivedMaterials: true } }], crewBookings: [],
  };
});
const fingerprint = () => materialFingerprint(state.rows.materials[0], state.rows.jobs[0].revision);
it("readiness links preserve the blocked job for booking and materials review", async () => {
  state.rows.materials[0].received = false;
  const result = await jobReadiness(db as any, "job-1", "In Progress");
  expect(result.blockers).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: "booking_required", href: "/calendar?create=1&jobId=job-1" }),
    expect.objectContaining({ code: "materials_unconfirmed", href: "/materials?jobId=job-1" }),
  ]));
});
it("exposes a snapshot and rejects a stale delivery save with 409, preserving the newer notes", async () => {
  const initial = await request(app).get("/materials").expect(200);
  const expectedFingerprint = initial.body[0].fingerprint;
  expect(expectedFingerprint).toBe(fingerprint());
  await request(app).patch("/materials/material-1").send({ expectedFingerprint, notes: "Newer saved note" }).expect(200);
  await request(app).patch("/materials/material-1").send({ expectedFingerprint, notes: "Stale saved note" }).expect(409);
  expect(state.rows.materials[0].notes).toBe("Newer saved note");
  expect(state.rows.auditEvents).toHaveLength(1);
});
it("rejects invalid delivery chronology without any write and allows receipt withdrawal", async () => {
  await request(app).patch("/materials/material-1").send({ expectedFingerprint: fingerprint(), expectedDeliveryDate: "2026-11-28" }).expect(400);
  expect(state.calls).toHaveLength(0);
  await request(app).patch("/materials/material-1").send({ expectedFingerprint: fingerprint(), status: "Received", received: false }).expect(200);
  expect(state.rows.materials[0]).toMatchObject({ received: false, status: "Ordered" });
  expect(state.rows.jobs[0].materialStatus).toBe("Ordered");
});
it("adding an undelivered special-order requirement atomically withdraws old receipt readiness without stock writes", async () => {
  const oldFingerprint = fingerprint();
  await request(app).post("/jobs/job-1/materials").send({ name: "Special order", productId: "special", quantity: 10, unit: "sqft" }).expect(201);
  expect(state.transactions).toBe(1);
  expect(state.rows.jobMaterials).toHaveLength(1);
  expect(state.rows.materials[0]).toMatchObject({ received: false, status: "Ordered" });
  expect(state.rows.jobs[0]).toMatchObject({ revision: 2, materialStatus: "Ordered" });
  expect(state.rows.auditEvents[0].details.receiptConfirmationWithdrawn).toBe(true);
  expect(state.calls).toEqual(["insert:jobMaterials", "update:materials", "update:jobs", "insert:auditEvents"]);
  await request(app).post("/jobs/job-1/material-readiness").send({ expectedFingerprint: oldFingerprint, received: true }).expect(409);
  expect(state.rows.materials[0].received).toBe(false);
});
