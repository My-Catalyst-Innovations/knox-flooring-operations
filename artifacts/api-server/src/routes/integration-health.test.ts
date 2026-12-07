import express from "express";
import request from "supertest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
const state = vi.hoisted(() => ({ rows: {} as Record<string, any[]>, queries: [] as any[], error: false, env: {} as NodeJS.ProcessEnv, emailMode: "capture", smsMode: "capture" }));
vi.mock("@workspace/db", async () => {
  const schema = await import("@workspace/db/schema"); const { getTableName } = await import("drizzle-orm");
  return { ...schema, db: { select: (fields: unknown) => ({ from: (table: any) => {
    const query: any = { table: getTableName(table), fields }; state.queries.push(query);
    const result: any = { innerJoin: () => result, where: (where: unknown) => { query.where = where; return result; }, orderBy: () => result,
      limit: (limit: number) => { query.limit = limit; return result; }, then: (resolve: any, reject: any) => (state.error ? Promise.reject(new Error("PRIVATE database detail")) : Promise.resolve(state.rows[query.table] ?? [])).then(resolve, reject) };
    return result;
  } }) } };
});
vi.mock("@workspace/db/workspace", () => ({ workspaceEnvironment: () => state.env }));
vi.mock("../lib/auth", () => ({ getSession: vi.fn(), SESSION_COOKIE: "test" }));
vi.mock("../lib/openai", () => ({ hasOpenAI: () => Boolean(state.env.OPENAI_API_KEY), getOpenAIModel: () => "fixture-model" }));
vi.mock("../lib/tutorial-narration", () => ({ getTutorialNarrationStatus: () => ({ provider: "ElevenLabs", voice: "Teacher", model: "fixture-tts" }) }));
vi.mock("../lib/outlook-graph", () => ({ getOutlookConfig: () => Boolean(state.env.OUTLOOK_CLIENT_ID), hasOutlookMailScope: (scope: string) => scope.includes("Mail.Send") }));
vi.mock("../lib/comms", () => ({ emailDeliveryCapability: () => ({ mode: state.emailMode, configured: true }), smsDeliveryCapability: () => ({ mode: state.smsMode, provider: null, detail: "SMS is captured." }) }));
import router from "./integration-health";
function appFor(role = "owner") {
  const app = express(); app.use((req, _res, next) => { req.auth = { role, actualRole: role, userId: "tester", email: "fixture@example.invalid" } as Express.Request["auth"]; req.log = { error: vi.fn() } as any; next(); }); app.use(router); return app;
}
beforeEach(() => {
  state.error = false; state.queries = []; state.rows = {}; state.emailMode = "capture"; state.smsMode = "capture";
  state.env = { DEMO_MODE: "true", OPENAI_API_KEY: "PRIVATE-KEY", MEASURE_SQUARE_API_KEY: "PRIVATE-MEASURE", OUTLOOK_CLIENT_ID: "fixture-app", QUICKBOOKS_CLIENT_ID: "fixture", QUICKBOOKS_CLIENT_SECRET: "PRIVATE-QBO", QUICKBOOKS_REDIRECT_URI: "fixture", QUICKBOOKS_ENCRYPTION_KEY: "PRIVATE-ENCRYPTION" };
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-12-07T14:00:00Z")); vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("Provider calls prohibited"))));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
it("keys alone remain Configured, with independent actual modes and no provider request", async () => {
  state.emailMode = "allowlist";
  const { body, headers } = await request(appFor()).get("/integrations/health").expect(200);
  expect(headers["cache-control"]).toBe("no-store");
  for (const key of ["openai", "tutorial_voice", "measure_square"]) expect(body.integrations.find((row: any) => row.key === key).status).toBe("Configured");
  expect(body.controls).toMatchObject({ workspaceDemo: true, emailMode: "allowlist", smsMode: "capture", quickbooksMode: "simulated" });
  expect(JSON.stringify(body)).not.toMatch(/PRIVATE|"Live"/); expect(fetch).not.toHaveBeenCalled();
  expect(state.queries.every(query => query.fields && query.limit <= 50)).toBe(true);
});
it("scopes stored observations to the current QBO connection/company/environment and Outlook account/calendar", async () => {
  const fresh = "2026-12-07T13:50:00Z";
  state.rows.quickbooks_connections = [{ id: "connection-current", realmId: "realm-current", environment: "sandbox", companyName: "Fictional sandbox", status: "connected", readinessStatus: "reconciliation_required", lastCdcAt: fresh, lastSyncAt: fresh, createdAt: "2026-12-01T00:00:00Z", encryptedAccessToken: "PRIVATE-TOKEN" }];
  state.rows.outlook_calendar_connection = [{ accountId: "account-current", accountName: "Fictional mailbox", calendarId: "calendar-current", calendarName: "Dedicated test", status: "connected", hasTokens: true, grantedScopes: "Mail.Send", accessToken: "PRIVATE-TOKEN" }];
  state.rows.outlook_booking_sync = [{ lastSyncedAt: fresh, externalCheckedAt: fresh, hasError: false, pending: false, updatedAt: fresh, externalSnapshot: { subject: "PRIVATE-SUBJECT" } }];
  const { body } = await request(appFor()).get("/integrations/health").expect(200);
  expect(body.integrations.find((row: any) => row.key === "quickbooks")).toMatchObject({ mode: "sandbox", status: "Verified" });
  expect(body.integrations.find((row: any) => row.key === "outlook").status).toBe("Verified");
  expect(JSON.stringify(body)).not.toMatch(/PRIVATE/); expect(fetch).not.toHaveBeenCalled();
  const dialect = new PgDialect();
  const filter = (table: string) => dialect.sqlToQuery(state.queries.find(query => query.table === table).where);
  expect(filter("audit_events").params).toEqual(expect.arrayContaining(["connection-current", "realm-current", "sandbox"]));
  expect(filter("quickbooks_entity_mappings").params).toEqual(expect.arrayContaining(["realm-current", "sandbox"]));
  for (const table of ["quickbooks_sync_jobs", "quickbooks_job_cost_exports"]) expect(filter(table).params).toEqual(expect.arrayContaining(["connection-current", "realm-current", "sandbox", "failed", "retry", "pending_approval"]));
  expect(filter("quickbooks_sync_jobs").sql).toContain("quickBooksGenericExportAttempt");
  expect(filter("quickbooks_sync_jobs").sql).not.toContain("migrationCutoverApproval");
  for (const table of ["outlook_booking_sync", "outlook_booking_reviews"]) {
    expect(filter(table).params).toEqual(expect.arrayContaining(["account-current", "calendar-current"]));
    expect(filter(table).sql).toContain('"calendar_id"');
  }
  const fields = state.queries.flatMap(query => Object.keys(query.fields));
  for (const privateField of ["encryptedAccessToken", "accessToken", "refreshToken", "payload", "approvedOutput", "externalSnapshot", "lastError"]) expect(fields).not.toContain(privateField);
});
it("reports scoped queue errors without exposing transaction payloads or stored provider messages", async () => {
  state.rows.quickbooks_connections = [{ id: "connection-current", realmId: "realm-current", environment: "sandbox", companyName: "Fictional sandbox", status: "connected", readinessStatus: "ready", lastCdcAt: "2026-12-07T13:50:00Z", lastSyncAt: null, createdAt: "2026-12-01T00:00:00Z" }];
  state.rows.quickbooks_sync_jobs = [{ id: "failed-generic", payload: { private: "PRIVATE-PAYLOAD" }, lastError: "PRIVATE-ERROR" }];
  state.rows.quickbooks_job_cost_exports = [{ id: "failed-cost", document: { private: "PRIVATE-DOCUMENT" }, lastError: "PRIVATE-ERROR" }];
  const { body } = await request(appFor()).get("/integrations/health").expect(200);
  const qbo = body.integrations.find((row: any) => row.key === "quickbooks");
  expect(qbo.status).toBe("Error");
  expect(qbo.observations.find((row: any) => row.label === "Scoped export exceptions").value).toContain("2 unresolved");
  expect(JSON.stringify(body)).not.toContain("PRIVATE"); expect(fetch).not.toHaveBeenCalled();
});
it("does not reuse observations after the connection disappears, and labels AI history as unverifiable for current credentials", async () => {
  state.rows.ai_request_audits = [{ model: "fixture-model", status: "success", createdAt: "2026-12-07T13:55:00Z" }];
  state.rows.outlook_booking_sync = [{ lastSyncedAt: "2026-12-07T13:55:00Z" }];
  const { body } = await request(appFor()).get("/integrations/health").expect(200);
  expect(body.integrations.find((row: any) => row.key === "openai").status).toBe("Configured");
  expect(JSON.stringify(body)).toContain("not tied to the current API key");
  for (const table of ["outlook_booking_sync", "audit_events", "quickbooks_webhook_events"]) expect(state.queries.map(query => query.table)).not.toContain(table);
});
it.each(["sales", "installer"])("rejects %s without loading private connection metadata", async role => {
  await request(appFor(role)).get("/integrations/health").expect(403); expect(state.queries).toEqual([]);
});
it("returns a recoverable safe failure rather than an empty success page", async () => {
  state.error = true; const { body } = await request(appFor()).get("/integrations/health").expect(503);
  expect(body.error).toContain("Retry"); expect(JSON.stringify(body)).not.toContain("PRIVATE"); expect(fetch).not.toHaveBeenCalled();
});
