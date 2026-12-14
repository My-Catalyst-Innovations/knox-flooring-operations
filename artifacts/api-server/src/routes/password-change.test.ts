import express from "express";
import cookieParser from "cookie-parser";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ users: [] as any[], sessions: [] as any[], audits: [] as any[], mutations: 0 }));
vi.mock("@workspace/db", async () => {
  const schema = await import("../../../../lib/db/src/schema/index");
  const { getTableName } = await import("drizzle-orm");
  const { PgDialect } = await import("drizzle-orm/pg-core");
  const dialect = new PgDialect();
  const rows = (table: any, condition?: any) => {
    const params = condition ? dialect.sqlToQuery(condition).params : [];
    if (getTableName(table) === "users") return state.users.filter(user => params.includes(user.id) || params.includes(user.email)).map(user => structuredClone(user));
    if (getTableName(table) === "sessions") return state.sessions.filter(session => params.includes(session.tokenHash) && session.expiresAt > new Date().toISOString())
      .flatMap(session => { const user = state.users.find(user => user.id === session.userId && user.active); return user ? [{ session: structuredClone(session), user: structuredClone(user) }] : []; });
    return [];
  };
  const select = (table: any, condition?: any): any => ({
    innerJoin: () => select(table, condition), where: (next: any) => select(table, next),
    limit: async () => rows(table, condition), for: async () => rows(table, condition),
  });
  const db: any = {
    select: () => ({ from: (table: any) => select(table) }),
    update: (table: any) => ({ set: (values: any) => ({ where: async (condition: any) => {
      const params = dialect.sqlToQuery(condition).params;
      const target = getTableName(table) === "users" ? state.users : state.sessions;
      target.filter(row => params.includes(row.id)).forEach(row => { Object.assign(row, structuredClone(values)); state.mutations++; });
    } }) }),
    delete: () => ({ where: async () => { state.mutations++; state.sessions = []; } }),
    insert: (table: any) => ({ values: async (values: any) => {
      if (getTableName(table) !== "audit_events") throw new Error("Unexpected fixture insert");
      state.audits.push(structuredClone(values));
    } }),
  };
  db.transaction = (work: any) => work(db);
  return { ...schema, db };
});

import { hashPassword, hashToken, verifyPassword } from "../lib/auth";
import authRouter from "./auth";

const original = "  Fictional original password 2026  ";
const replacement = "  Fictional replacement password 2026  ";
const app = express().use(express.json(), cookieParser()).use("/api", authRouter);
const submit = (body: object) => request(app).post("/api/auth/password/change")
  .set("Cookie", "knox_session=fictional-owner-session").set("x-csrf-token", "fictional-csrf").send(body);

beforeEach(async () => {
  const hash = await hashPassword(original);
  state.users = [
    { id: "owner-a", email: "owner-a@example.test", name: "Fictional Owner A", role: "owner", active: true, passwordHash: hash, updatedAt: "2026-12-11T12:00:00.000Z" },
    { id: "owner-b", email: "owner-b@example.test", name: "Fictional Owner B", role: "owner", active: true, passwordHash: hash, updatedAt: "2026-12-11T12:00:00.000Z" },
  ];
  state.sessions = [
    { id: "session-a", userId: "owner-a", tokenHash: hashToken("fictional-owner-session"), csrfToken: "fictional-csrf", previewRole: null, expiresAt: "2099-01-01T00:00:00.000Z" },
    { id: "session-a2", userId: "owner-a", tokenHash: hashToken("fictional-second-session"), csrfToken: "fictional-csrf-2", previewRole: null, expiresAt: "2099-01-01T00:00:00.000Z" },
    { id: "session-b", userId: "owner-b", tokenHash: hashToken("fictional-other-owner"), csrfToken: "fictional-csrf-b", previewRole: null, expiresAt: "2099-01-01T00:00:00.000Z" },
  ];
  state.audits = []; state.mutations = 0;
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("No provider calls allowed in password-change tests"); }));
});
afterEach(() => vi.unstubAllGlobals());

async function rejectWithoutChanges(body: object, message?: RegExp) {
  const targetHash = state.users[0].passwordHash, otherHash = state.users[1].passwordHash;
  const sessions = structuredClone(state.sessions);
  const result = await submit(body).expect(400);
  if (message) expect(result.body.error).toMatch(message);
  expect(state.users[0].passwordHash === targetHash).toBe(true);
  expect(state.users[1].passwordHash === otherHash).toBe(true);
  expect(state.sessions).toEqual(sessions);
  expect(state.mutations).toBe(0);
  expect(state.audits).toEqual([]);
  expect(await verifyPassword(targetHash, original)).toBe(true);
}

const malformed = [null, undefined, true, 1234567890123, {}, [], [original]];
describe("password-change request validation on the actual authenticated route", () => {
  it.each(malformed)("rejects malformed newPassword without changing credentials: %j", async value => {
    await rejectWithoutChanges({ currentPassword: original, newPassword: value });
  });
  it.each(malformed)("rejects malformed currentPassword without changing credentials: %j", async value => {
    await rejectWithoutChanges({ currentPassword: value, newPassword: replacement });
  });
  it.each([{}, null, [], "not an object"])("rejects a missing or malformed request body: %j", async body => {
    // JSON strings are otherwise rejected by Express's strict JSON parser before auth.
    if (typeof body === "string" || body === null) {
      const hashes = state.users.map(user => user.passwordHash);
      const sessions = structuredClone(state.sessions);
      await request(app).post("/api/auth/password/change").set("Cookie", "knox_session=fictional-owner-session")
        .set("x-csrf-token", "fictional-csrf").set("Content-Type", "application/json").send(JSON.stringify(body)).expect(400);
      expect(state.users.every((user, index) => user.passwordHash === hashes[index])).toBe(true);
      expect(state.sessions).toEqual(sessions); expect(state.mutations).toBe(0); expect(state.audits).toEqual([]);
    } else await rejectWithoutChanges(body);
  });
  it("requires a nonempty current password and a different new password", async () => {
    await rejectWithoutChanges({ currentPassword: "", newPassword: replacement }, /Current password/);
    await rejectWithoutChanges({ currentPassword: original, newPassword: original }, /different/);
    await rejectWithoutChanges({ currentPassword: "wrong current password", newPassword: replacement }, /incorrect/);
  });
  it.each(["", "x".repeat(11), "x".repeat(257)])("rejects an out-of-range new password while preserving hash and sessions", async value => {
    await rejectWithoutChanges({ currentPassword: original, newPassword: value }, /at least 12|at most 256/);
  });
  it.each([12, 256])("accepts a %i-character string through native Argon2 and changes only the intended user", async length => {
    const next = "x".repeat(length), otherHash = state.users[1].passwordHash;
    const sessions = structuredClone(state.sessions);
    await submit({ currentPassword: original, newPassword: next }).expect(204);
    expect(await verifyPassword(state.users[0].passwordHash, next)).toBe(true);
    expect(await verifyPassword(state.users[0].passwordHash, original)).toBe(false);
    expect(state.users[1].passwordHash === otherHash).toBe(true);
    expect(state.sessions).toEqual(sessions);
    expect(state.audits).toHaveLength(1);
    expect(state.audits[0]).toMatchObject({ action: "auth.password_changed", actorUserId: "owner-a", entityType: "user", entityId: "owner-a", details: {} });
    expect(JSON.stringify(state.audits).includes(original) || JSON.stringify(state.audits).includes(next)).toBe(false);
  });
  it("does not trim string passwords or change the existing two-field API and retained-session behavior", async () => {
    await submit({ currentPassword: original, newPassword: replacement, unrelatedExistingField: "ignored as before" }).expect(204);
    expect(await verifyPassword(state.users[0].passwordHash, replacement)).toBe(true);
    expect(await verifyPassword(state.users[0].passwordHash, replacement.trim())).toBe(false);
    for (const token of ["fictional-owner-session", "fictional-second-session", "fictional-other-owner"]) {
      await request(app).get("/api/auth/session").set("Cookie", "knox_session=" + token).expect(200);
    }
  });
  it.each(["short", "x".repeat(300)])("allows an already valid historical current password without silently trimming or imposing a new length policy", async current => {
    state.users[0].passwordHash = await hashPassword(current);
    await submit({ currentPassword: current, newPassword: replacement }).expect(204);
    expect(await verifyPassword(state.users[0].passwordHash, replacement)).toBe(true);
  });

  it("preserves authentication and CSRF checks before any password write", async () => {
    const hashes = state.users.map(user => user.passwordHash), sessions = structuredClone(state.sessions);
    await request(app).post("/api/auth/password/change").send({ currentPassword: original, newPassword: replacement }).expect(401);
    await request(app).post("/api/auth/password/change").set("Cookie", "knox_session=fictional-owner-session")
      .send({ currentPassword: original, newPassword: replacement }).expect(403);
    expect(state.users.every((user, index) => user.passwordHash === hashes[index])).toBe(true);
    expect(state.sessions).toEqual(sessions); expect(state.mutations).toBe(0); expect(state.audits).toEqual([]);
  });
});
