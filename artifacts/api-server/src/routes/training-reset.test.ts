import express from "express";
import request from "supertest";
import { getTableName } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  role: "owner", preview: null as string | null, signedIn: true, practice: true,
  transaction: vi.fn(), execute: vi.fn(), remove: vi.fn(), audit: vi.fn(),
  deletes: [] as { table: string; params: unknown[] }[],
}));
vi.mock("@workspace/db", async () => ({
  ...(await import("../../../../lib/db/src/schema")), db: { transaction: state.transaction },
}));
vi.mock("@workspace/db/workspace", () => ({
  currentWorkspace: () => null,
  workspaceEnvironment: () => ({
    PRACTICE_WORKSPACE_URL: "https://practice.example.invalid", APP_BASE_URL: "https://practice.example.invalid",
    DEMO_MODE: String(state.practice), ALLOW_DEMO_SEED: "true", BACKGROUND_WORKERS_ENABLED: "false", COMMS_DELIVERY_MODE: "capture",
  }),
}));
vi.mock("../lib/auth", () => ({
  SESSION_COOKIE: "session", audit: state.audit,
  getSession: async () => state.signedIn ? {
    user: { id: "owner-one", name: "Fixture", email: "fixture@example.invalid", role: state.role },
    session: { csrfToken: "csrf", previewRole: state.preview },
  } : null,
}));
vi.mock("../lib/tutorial-narration", () => ({ getTutorialNarrationStatus: () => ({ provider: "Unavailable" }), generateTutorialNarration: vi.fn() }));
import { requireAuth } from "../middlewares/auth";
import demo from "./demo";
const app = express().use(express.json(), (req, _res, next) => { req.cookies = {}; next(); }, requireAuth, demo);
const dialect = new PgDialect();
const tx = { execute: state.execute, delete: state.remove };
const post = (route = "/demo/training/reset", body = {}) => request(app).post(route).set("Host", "practice.example.invalid").set("x-csrf-token", "csrf").send(body);
beforeEach(() => {
  vi.clearAllMocks(); state.role = "owner"; state.preview = null; state.signedIn = true; state.practice = true; state.deletes = [];
  state.audit.mockResolvedValue(undefined);
  state.transaction.mockImplementation(async (work) => work(tx));
  state.execute.mockResolvedValue([]);
  state.remove.mockImplementation((table) => ({ where: async (where: Parameters<typeof dialect.sqlToQuery>[0]) => {
    state.deletes.push({ table: getTableName(table), params: dialect.sqlToQuery(where).params });
  } }));
});
it("locks and deletes only the authenticated owner's three progress tables; audits through the same transaction", async () => {
  const response = await post("/demo/training/reset", { userId: "someone-else", scope: "all" }).expect(200);
  expect(response.body).toEqual({ ok: true, scope: "self", invitationRestored: true, businessRecordsPreserved: true });
  expect(state.deletes).toEqual(["training_runs", "tour_progress", "training_preferences"].map(table => ({ table, params: ["owner-one"] })));
  expect(dialect.sqlToQuery(state.execute.mock.calls[0][0]).params).toEqual([JSON.stringify(["training.user", "owner-one"])]);
  expect(state.audit).toHaveBeenCalledWith("training.reset", expect.objectContaining({ userId: "owner-one", details: { scope: "self", invitationRestored: true, businessRecordsPreserved: true } }), tx);
});
it("does not return success if the transaction's audit fails", async () => {
  state.audit.mockRejectedValueOnce(new Error("fixture audit unavailable"));
  await post().expect(500);
});
it.each([
  { role: "sales", preview: null, practice: true, reason: "owner_required" },
  { role: "owner", preview: "operations", practice: true, reason: "exit_role_preview" },
  { role: "owner", preview: null, practice: false, reason: "practice_workspace_required" },
])("rejects $reason before any progress transaction", async values => {
  Object.assign(state, values); await post().expect(403);
  expect(state.transaction).not.toHaveBeenCalled();
  expect(state.audit).toHaveBeenCalledWith("training.reset.denied", expect.objectContaining({ details: { reason: values.reason } }));
});
it("requires authentication and CSRF", async () => {
  await request(app).post("/demo/training/reset").send({}).expect(403);
  state.signedIn = false; await post().expect(401);
  expect(state.transaction).not.toHaveBeenCalled();
});
it("exposes honest self-progress capability without pretending to preview a business restore", async () => {
  const response = await request(app).get("/demo/reset/preview").set("Host", "practice.example.invalid").expect(200);
  expect(response.body.progressReset).toEqual({ available: true, scope: "self", entrypoint: "training_center" });
  expect(response.body.restoration).toMatchObject({ available: false, code: "baseline_restore_unavailable" });
  expect(response.body).not.toHaveProperty("demoRecords");
  expect(state.transaction).not.toHaveBeenCalled();
});
it.each(["all", "factory", "residential-lvp", "unknown"])("fails closed for legacy %s even with seed enabled and exact factory phrase", async scope => {
  const response = await post("/demo/reset", { scope, confirmation: "DELETE ALL DATA" }).expect(409);
  expect(response.body.code).toBe("baseline_restore_unavailable");
  expect(state.transaction).not.toHaveBeenCalled(); expect(state.remove).not.toHaveBeenCalled();
  expect(state.audit).toHaveBeenCalledWith("demo.reset.unavailable", expect.objectContaining({ details: { reason: "baseline_restore_unavailable" } }));
});
