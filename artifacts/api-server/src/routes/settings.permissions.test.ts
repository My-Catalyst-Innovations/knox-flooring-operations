import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
const fixture = vi.hoisted(() => ({ write: vi.fn() }));
vi.mock("@workspace/db", () => ({ settingsTable: { id: "id" }, db: { insert: fixture.write, update: fixture.write } }));
vi.mock("../lib/auth", () => ({ getSession: vi.fn(), SESSION_COOKIE: "test" }));
vi.mock("../lib/file-store", () => ({ assertOwnedFile: vi.fn(), externalImageUrl: vi.fn(), storedFilePath: vi.fn() }));
import router from "./settings";
describe("company compensation policy changes", () => {
  it.each(["sales", "operations", "installer"])("denies direct %s changes before any settings write", async role => {
    const app = express(); app.use(express.json());
    app.use((req, _res, next) => { req.auth = { role, actualRole: role, previewRole: null } as Express.Request["auth"]; next(); });
    app.use(router);
    const response = await request(app).patch("/settings").send({ defaultCommissionRate: 99, commissionBasis: "Revenue" });
    expect(response.status).toBe(403);
    expect(response.body.error).toBe("Owner access is required to use these controls");
    expect(fixture.write).not.toHaveBeenCalled();
  });
  it("requires leaving owner preview before changing company policy", async () => {
    const app = express(); app.use(express.json());
    app.use((req, _res, next) => { req.auth = { role: "sales", actualRole: "owner", previewRole: "sales" } as Express.Request["auth"]; next(); });
    app.use(router);
    const response = await request(app).patch("/settings").send({ defaultCommissionRate: 99 });
    expect(response.status).toBe(403);
    expect(response.body.error).toBe("Exit role preview to use owner controls");
    expect(fixture.write).not.toHaveBeenCalled();
  });
});
