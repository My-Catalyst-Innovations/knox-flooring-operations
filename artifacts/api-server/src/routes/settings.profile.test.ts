import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
const fixture = vi.hoisted(() => ({ writes: vi.fn(), stored: { companyName: "Practice Company", email: "office@example.test" } as Record<string, unknown>, actualRole: "owner", previewRole: null as string | null }));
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
app.use((req, _res, next) => { req.auth = { userId: "owner", role: fixture.previewRole ?? fixture.actualRole, actualRole: fixture.actualRole, previewRole: fixture.previewRole } as Express.Request["auth"]; next(); });
app.use(router);
beforeEach(() => { fixture.writes.mockClear(); fixture.actualRole = "owner"; fixture.previewRole = null; fixture.stored = { companyName: "Practice Company", email: "office@example.test" }; });
describe("company profile validation (SET-08)", () => {
  it.each(["sales", "operations", "installer", "owner-preview"])("refuses review-link configuration by %s", async role => {
    fixture.actualRole = role === "owner-preview" ? "owner" : role;
    fixture.previewRole = role === "owner-preview" ? "sales" : null;
    expect((await request(app).patch("/settings").send({ customerReviewUrl: "https://reviews.example.test/" })).status).toBe(403);
    expect(fixture.writes).not.toHaveBeenCalled();
  });
  it.each(["http://reviews.example.test/form", "https://name:private-token@reviews.example.test/form", "https://@reviews.example.test/form", "javascript:alert(1)", "reviews.example.test/form", "https://reviews.example.test/has a space", "https://reviews.example.test/\nreview", "https://reviews.example.test\\review", "https://", "https://reviews.example.test/" + "x".repeat(2048)])("rejects unsafe review URLs without echoing input or writing settings", async customerReviewUrl => {
    const response = await request(app).patch("/settings").send({ customerReviewUrl });
    expect(response.status).toBe(400);
    expect(response.body.error).toBe("Enter a complete HTTPS customer review URL without sign-in credentials or spaces, or leave it blank.");
    expect(fixture.writes).not.toHaveBeenCalled();
  });
  it("preserves the exact dedicated review URL including query and fragment; clearing disables it", async () => {
    const customerReviewUrl = "https://reviews.example.test/Review?source=Company%20Profile&place=AbC#write";
    const response = await request(app).patch("/settings").send({ customerReviewUrl: ` ${customerReviewUrl} ` });
    expect(response.status).toBe(200);
    expect(fixture.stored.customerReviewUrl).toBe(customerReviewUrl);
    expect(fixture.writes).toHaveBeenCalledWith({ customerReviewUrl });
    expect((await request(app).patch("/settings").send({ customerReviewUrl: " " })).status).toBe(200);
    expect(fixture.stored.customerReviewUrl).toBe("");
  });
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
