import express from "express";
import request from "supertest";
import { beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ rows: [] as any[] }));
vi.mock("@workspace/db", () => ({
  laborEntriesTable: { jobId: "jobId" }, jobsTable: {}, crewsTable: {}, crewBookingsTable: {},
  db: { select: () => ({ from: () => ({ where: async () => state.rows }) }) },
}));
vi.mock("../lib/entry-references", () => ({ validateLaborReferences: vi.fn() }));
vi.mock("../lib/job-accounting", () => ({ assertCostSourceEditable: vi.fn(), assertLaborNotReplaced: vi.fn() }));
import router from "./labor-entries";
const app = express();
app.use(router);
app.use((error: any, _req: any, res: any, _next: any) => res.status(500).json({ error: error.message }));
beforeEach(() => {
  state.rows = ["unmapped", "employee", "contractor", "Employee", "Vendor"].map((workerType, i) => ({
    id: `entry-${i}`, jobId: "job-1", date: "2026-11-30", crew: "Synthetic worker", workerType,
    hourlyCost: 37.5, hours: 0.5, notes: "", accountingStatus: "not_synced", createdAt: "2026-11-30T12:00:00Z",
  }));
});
it("lists reviewed employee and vendor costs alongside unreviewed operational labor without dropping entries", async () => {
  const response = await request(app).get("/jobs/job-1/labor").expect(200);
  expect(response.body).toHaveLength(5);
  expect(response.body.map((row: any) => row.workerType)).toEqual(["unmapped", "employee", "contractor", "Employee", "Vendor"]);
  expect(response.body[3]).toMatchObject({ hours: 0.5, hourlyCost: 37.5, date: "2026-11-30" });
});
