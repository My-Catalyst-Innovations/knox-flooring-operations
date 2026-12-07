import express from "express";
import cookieParser from "cookie-parser";
import request from "supertest";
import { getTableName } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({
  session: null as any,
  preferences: [] as any[],
  reads: [] as string[],
  predicates: [] as unknown[],
  select: vi.fn(),
  insert: vi.fn(),
  update: vi.fn(),
  transaction: vi.fn(),
  ownedRun: null as Record<string, unknown> | null,
  audit: vi.fn(),
}));
vi.mock("@workspace/db", async () => ({
  ...(await import("../../../../lib/db/src/schema")),
  db: { select: state.select, insert: state.insert, update: state.update, transaction: state.transaction },
}));
vi.mock("@workspace/db/workspace", () => ({
  currentWorkspace: () => null,
  workspaceEnvironment: () => ({
    PRACTICE_WORKSPACE_URL: "https://practice.example.invalid",
    APP_BASE_URL: "https://practice.example.invalid",
    DEMO_MODE: "true",
    BACKGROUND_WORKERS_ENABLED: "false",
    COMMS_DELIVERY_MODE: "capture",
  }),
}));
vi.mock("../lib/auth", () => ({
  SESSION_COOKIE: "session",
  getSession: async () => state.session,
  audit: state.audit,
}));
vi.mock("../lib/tutorial-narration", () => ({
  getTutorialNarrationStatus: () => ({
    provider: "Unavailable",
    voice: "none",
    model: "none",
  }),
  generateTutorialNarration: vi.fn(),
}));
import { enforceRoleAccess, requireAuth } from "../middlewares/auth";
import boundary from "./installer-access";
import demo from "./demo";
import { TRAINING_MANIFEST_VERSION } from "../lib/training";
const app = express().use(
  express.json(),
  cookieParser(),
  requireAuth,
  enforceRoleAccess,
  boundary,
  demo,
);
const dialect = new PgDialect();
function session(preview = false) {
  state.session = {
    user: {
      id: "named-installer",
      name: "Fixture",
      email: "fixture@example.invalid",
      role: preview ? "owner" : "installer",
    },
    session: { csrfToken: "csrf", previewRole: preview ? "installer" : null },
  };
}
beforeEach(() => {
  vi.clearAllMocks();
  state.preferences = [];
  state.ownedRun = null;
  state.transaction.mockReset();
  state.reads = [];
  state.predicates = [];
  session();
  state.select.mockImplementation(() => {
    let table = "";
    const rows = () => {
      if (table === "training_preferences") return state.preferences;
      if (table === "training_runs" && state.ownedRun) return [state.ownedRun];
      if (table === "tour_progress" && state.ownedRun) return [{ id: "installer-progress" }];
      if (table === "training_runs" || table === "tour_progress")
        return ["owner", "installer"].map((missionKey) => ({
          id: missionKey,
          userId: "named-installer",
          missionKey,
          manifestVersion: TRAINING_MANIFEST_VERSION,
          startedAt: "2026-12-07T12:00:00Z",
          practiceData: { secret: "private" },
        }));
      throw new Error(`Unexpected non-training read: ${table}`);
    };
    const q: any = {
      from(t: any) {
        table = getTableName(t);
        state.reads.push(table);
        return q;
      },
      where(p: any) {
        state.predicates.push(dialect.sqlToQuery(p));
        return q;
      },
      orderBy() {
        return q;
      },
      limit() {
        return q;
      },
      then(resolve: any, reject: any) {
        return Promise.resolve().then(rows).then(resolve, reject);
      },
    };
    return q;
  });
  state.insert.mockImplementation(() => ({
    values: (value: any) => {
      state.preferences = [value];
      return Promise.resolve();
    },
  }));
  state.update.mockImplementation(() => ({
    set: (value: any) => ({
      where: () => {
        state.preferences = [{ ...state.preferences[0], ...value }];
        return Promise.resolve();
      },
    }),
  }));
  state.transaction.mockImplementation(async (work) => work({
    execute: async () => [], select: state.select, insert: state.insert, update: state.update,
  }));
});

it.each([
  { operation: "resume", saved: false, previous: true, expected: false },
  { operation: "restart", saved: true, previous: false, expected: true },
  { operation: "resume", saved: undefined, previous: true, expected: true },
])("uses the current account narration setting when asked to $operation a run (saved=$saved)", async ({ operation, saved, previous, expected }) => {
  state.preferences = saved === undefined ? [] : [{ userId: "named-installer", voiceEnabled: saved }];
  state.ownedRun = {
    id: "installer-run",
    userId: "named-installer",
    missionKey: "installer",
    manifestVersion: TRAINING_MANIFEST_VERSION,
    status: operation === "restart" ? "dismissed" : "paused",
    currentStep: 1,
    voiceEnabled: previous,
    checkpoints: ["installer-work:skipped"],
    startedAt: "2026-12-07T12:00:00Z",
  };
  state.transaction.mockImplementation(async (work) => work({
    execute: async () => [],
    select: state.select,
    update: (table: Parameters<typeof getTableName>[0]) => ({
      set: (values: Record<string, unknown>) => ({
        where: () => {
          if (getTableName(table) !== "training_runs" || values.status !== "active") return Promise.resolve();
          state.ownedRun = { ...state.ownedRun, ...values };
          return { returning: async () => [state.ownedRun] };
        },
      }),
    }),
  }));

  const result = operation === "restart"
    ? request(app).post("/demo/missions/installer/restart").send({ runId: "installer-run" })
    : request(app).put("/demo/missions/installer").send({ runId: "installer-run", status: "active", currentStep: 1 });
  const response = await result.set("Host", "practice.example.invalid").set("x-csrf-token", "csrf").expect(200);
  expect(response.body).toMatchObject({ id: "installer-run", voiceEnabled: expected });
  expect(state.ownedRun?.voiceEnabled).toBe(expected);
});
it("authenticates Installer training, excludes baseline/business data and filters effective-role progress", async () => {
  const response = await request(app)
    .get("/demo/training/status")
    .set("Host", "practice.example.invalid")
    .expect(200);
  expect(response.body.missions.map((item: any) => item.key)).toEqual([
    "installer",
  ]);
  expect(response.body.pageGuides.map((item: any) => item.key)).toEqual([
    "installer-work",
  ]);
  expect(response.body.runs.map((item: any) => item.missionKey)).toEqual([
    "installer",
  ]);
  expect(response.body.progress.map((item: any) => item.missionKey)).toEqual([
    "installer",
  ]);
  expect(response.body.runs[0]).not.toHaveProperty("practiceData");
  expect(response.body.baseline).toBeNull();
  expect(state.reads).not.toContain("demo_baselines");
  expect(
    state.predicates.every((query: any) =>
      query.params.includes("named-installer"),
    ),
  ).toBe(true);
  session(true);
  const preview = await request(app)
    .get("/demo/training/status")
    .set("Host", "practice.example.invalid")
    .expect(200);
  expect(preview.body.missions.map((item: any) => item.key)).toEqual([
    "installer",
  ]);
});
it("persists the named user's dismissal/voice settings without granting an owner identity", async () => {
  await request(app)
    .put("/demo/preferences")
    .send({ welcomeDismissed: true })
    .expect(403);
  await request(app)
    .put("/demo/preferences")
    .set("x-csrf-token", "csrf")
    .send({
      welcomeDismissed: true,
      voiceEnabled: true,
      userId: "other",
      role: "owner",
    })
    .expect(200);
  const response = await request(app).get("/demo/training/status").expect(200);
  expect(response.body.preferences).toMatchObject({
    userId: "named-installer",
    welcomeDismissed: true,
    voiceEnabled: true,
    captionsEnabled: true,
  });
  expect(state.audit).toHaveBeenCalledWith(
    "training.preferences.updated",
    expect.objectContaining({ userId: "named-installer" }),
    expect.objectContaining({ execute: expect.any(Function) }),
  );
});
it.each([
  "/demo/status",
  "/demo/outbox",
  "/demo/reset/preview",
  "/demo/audio/owner-reports",
  "/demo/audio/guide-inventory",
])("blocks unrelated Installer read %s", async (path) => {
  await request(app).get(path).expect(403);
  expect(state.select).not.toHaveBeenCalled();
});
it.each([
  "/demo/reset",
  "/demo/training/reset",
  "/demo/missions/owner/start",
  "/demo/missions/sales/exit",
])("blocks unrelated Installer mutation %s", async (path) => {
  await request(app)
    .post(path)
    .set("x-csrf-token", "csrf")
    .send({})
    .expect(403);
  expect(state.insert).not.toHaveBeenCalled();
});
it("requires sign-in for definitions and preferences", async () => {
  state.session = null;
  await request(app).get("/demo/training/status").expect(401);
  await request(app).put("/demo/preferences").send({}).expect(401);
  expect(state.select).not.toHaveBeenCalled();
});
