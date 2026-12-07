import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
const fixture = vi.hoisted(() => ({ writes: vi.fn(), stored: { companyName: "Practice Company", email: "office@example.test" } as Record<string, unknown> }));
vi.mock("@workspace/db", () => ({
  settingsTable: { id: "id" },
  db: {
    insert: () => ({ values: () => ({ onConflictDoNothing: async () => {} }) }),
    update: () => ({ set: (data: Record<string, unknown>) => {
      fixture.writes(data); fixture.stored = { ...fixture.stored, ...data };
      return { where: () => ({ returning: async () => [fixture.stored] }) };
    } }),
  },
}));
vi.mock("@workspace/api-zod", async importOriginal => ({ ...(await importOriginal<typeof import("@workspace/api-zod")>()), UpdateSettingsResponse: { parse: (value: unknown) => value } }));
vi.mock("../lib/auth", () => ({ getSession: vi.fn(), SESSION_COOKIE: "test" }));
vi.mock("../lib/file-store", () => ({ assertOwnedFile: vi.fn(), externalImageUrl: vi.fn(), storedFilePath: vi.fn() }));
import router from "./settings";
const app = express(); app.use(express.json());
app.use((req, _res, next) => { req.auth = { userId: "owner", role: "owner", actualRole: "owner", previewRole: null } as Express.Request["auth"]; next(); });
app.use(router);
beforeEach(() => { fixture.writes.mockClear(); fixture.stored = { companyName: "Practice Company", email: "office@example.test" }; });
describe("company profile validation (SET-08)", () => {
  it.each([{ companyName: "" }, { companyName: "  " }, { email: "not-an-email" }, { email: "user@@example.test" }, { email: "user@" }])("rejects invalid profile without a write: %j", async body => {
    const before = structuredClone(fixture.stored);
    const response = await request(app).patch("/settings").send(body);
    expect(response.status).toBe(400);
    expect(response.body.error).toMatch(/company|email/);
    expect(fixture.writes).not.toHaveBeenCalled();
    expect(fixture.stored).toEqual(before);
  });
  it("persists trimmed valid contact details and permits optional empty contact email", async () => {
    const response = await request(app).patch("/settings").send({ companyName: " Practice Company ", email: " office+sales@example.test ", address: " 100 Practice Way " });
    expect(response.status).toBe(200);
    expect(fixture.writes).toHaveBeenCalledWith({ companyName: "Practice Company", email: "office+sales@example.test", address: "100 Practice Way" });
    expect((await request(app).patch("/settings").send({ email: " " })).status).toBe(200);
    expect(fixture.stored.email).toBe("");
  });
});
