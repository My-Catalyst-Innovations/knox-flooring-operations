import express from "express";
import request from "supertest";
import { beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ once: vi.fn(), push: vi.fn(), task: {} as any }));
vi.mock("@workspace/db", () => ({ tasksTable: { id: "id" }, db: {
  select: () => ({ from: () => ({ where: async () => [state.task] }) }),
  update: () => ({ set: (data: any) => ({ where: async () => { Object.assign(state.task, data); } }) }),
} }));
vi.mock("../lib/creation-request", () => ({ createOnce: state.once }));
vi.mock("../lib/google-calendar", () => ({ gcalInsertEvent: state.push, gcalPatchEvent: vi.fn(), gcalDeleteEvent: vi.fn() }));
import router from "./tasks";
const app = express(); app.use(express.json());
app.use((req: any, _res, next) => { req.auth = { userId: "fictional-owner" }; req.log = { warn: vi.fn(), error: vi.fn() }; next(); }); app.use(router);
const input = { title: "Fictional appointment", startAt: "2026-12-07T15:00:00Z", endAt: "2026-12-07T16:00:00Z", requestKey: "fictional-request-0001" };
beforeEach(() => { vi.clearAllMocks(); state.task = { id: "task-1", title: input.title, startAt: input.startAt, endAt: input.endAt, description: "", allDay: false, status: "Open", createdAt: "2026-12-07T14:00:00Z", updatedAt: "2026-12-07T14:00:00Z" }; state.push.mockResolvedValue("event-1"); });
it("does not create a second calendar event when the durable processor returns a replay", async () => {
  state.once.mockResolvedValueOnce({ record: state.task, protected: true, replayed: false }).mockResolvedValue({ record: state.task, protected: true, replayed: true });
  const first = await request(app).post("/tasks").send(input).expect(201);
  const retry = await request(app).post("/tasks").send(input).expect(201);
  expect(first.headers["idempotency-status"]).toBe("created"); expect(retry.headers["idempotency-status"]).toBe("replayed");
  expect(retry.body.id).toBe(first.body.id); expect(state.push).toHaveBeenCalledOnce();
  expect(state.once).toHaveBeenCalledWith(expect.objectContaining({ requestKey: input.requestKey, actorUserId: "fictional-owner", operation: "task.create" }));
});
it("keeps local success when calendar is unavailable, without re-pushing on replay", async () => {
  state.push.mockRejectedValue(new Error("Synthetic unavailable provider"));
  state.once.mockResolvedValueOnce({ record: state.task, protected: true, replayed: false }).mockResolvedValue({ record: state.task, protected: true, replayed: true });
  await request(app).post("/tasks").send(input).expect(201);
  await request(app).post("/tasks").send(input).expect(201);
  expect(state.push).toHaveBeenCalledOnce();
});
