import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const fixture = vi.hoisted(() => ({ database: vi.fn(), fetch: vi.fn() }));
vi.mock("@workspace/db", async () => {
  const schema = await import("@workspace/db/schema");
  const blocked = () => { fixture.database(); throw new Error("A blocked calendar operation must not touch the queue"); };
  return { ...schema, db: { select: blocked, transaction: blocked, insert: blocked, update: blocked }, withWorkspaceConnection: (work: () => unknown) => work() };
});
vi.mock("../lib/auth", () => ({ audit: vi.fn(), getSession: vi.fn(), SESSION_COOKIE: "fixture" }));
import { calendarPublicationAllowed, CALENDAR_PUBLICATION_BLOCKED } from "./calendar-publication-policy";
import { getOutlookConfig, outlookGraph } from "./outlook-graph";
import { finishOutlookConnection, processOutlookBookingQueue, requestOutlookBookingSync, startOutlookBookingWorker, stopOutlookBookingWorker, queueUpcomingOutlookBookings, selectOutlookCalendar, resolveOutlookBookingReview, trackOutlookBooking } from "./outlook-calendar";
import { gcalInsertEvent, gcalPatchEvent, gcalDeleteEvent, gcalListChanges, isGoogleCalendarConnected } from "./google-calendar";
import outlookRouter from "../routes/outlook-calendar";
import googleRouter from "../routes/google-calendar";
import { inWorkspace, registerTrustedWorkspace } from "@workspace/db/workspace";
import { trainingPracticeAccess } from "./training-practice";

const event = { jobNumber: "JOB-FICTIONAL", crewName: "Fictional crew", startAt: "2099-01-01T10:00:00Z", endAt: "2099-01-01T11:00:00Z" };
const task = { id: "fictional", title: "Fictional task", description: "No real event", startAt: event.startAt, endAt: event.endAt, allDay: false };
const environment = {
  DEMO_MODE: "true", DEMO_ACCESS_ENABLED: "false", BACKGROUND_WORKERS_ENABLED: "true",
  OUTLOOK_CLIENT_ID: "fictional-app", OUTLOOK_CLIENT_SECRET: "fictional-secret",
  OUTLOOK_REDIRECT_URI: "https://practice.invalid/api/calendar/outlook/callback", OUTLOOK_ENCRYPTION_KEY: "fictional-32-character-minimum-key-only",
  REPLIT_CONNECTORS_HOSTNAME: "fictional-connectors.invalid", REPL_IDENTITY: "fictional-identity",
};
beforeEach(() => {
  fixture.database.mockReset(); fixture.fetch.mockReset();
  fixture.fetch.mockImplementation(() => { throw new Error("Unexpected simulated provider attempt"); });
  for (const [name, value] of Object.entries(environment)) vi.stubEnv(name, value);
  vi.stubGlobal("fetch", fixture.fetch);
});
afterEach(() => { stopOutlookBookingWorker(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
const app = (owner = true) => express().use(express.json(), (req, _res, next) => {
  req.auth = { userId: "fictional-owner", role: owner ? "owner" : "operations", actualRole: owner ? "owner" : "operations", previewRole: null, csrfToken: "fixture", email: "fixture@example.invalid", name: "Fixture" };
  next();
}, outlookRouter, googleRouter);

describe("calendar-only practice and evaluation boundary", () => {
  it.each([
    [{}, false], [{ DEMO_MODE: "true" }, false], [{ DEMO_MODE: "false", DEMO_ACCESS_ENABLED: "true" }, false],
    [{ DEMO_MODE: "false" }, true], [{ DEMO_MODE: "false", DEMO_ACCESS_ENABLED: "false" }, true],
  ])("requires explicit production mode: %j", (env, allowed) => expect(calendarPublicationAllowed(env)).toBe(allowed));

  it("blocks actual Outlook publish/retry/connect/callback and review actions before transport or queue changes", async () => {
    for (const [method, path, body] of [
      ["post", "/calendar/outlook/connect", {}], ["post", "/calendar/outlook/publish-upcoming", {}],
      ["post", "/calendar/outlook/retry", {}], ["put", "/calendar/outlook/calendar", { calendarId: "fictional-calendar" }],
      ["post", "/calendar/outlook/reviews/fictional/resolve", { bookingRevision: 1, reviewRevision: 1, action: "reapply_local", note: "Fictional decision" }],
    ] as const) {
      const result = await request(app())[method](path).send(body).expect(409);
      expect(result.body.error).toBe(CALENDAR_PUBLICATION_BLOCKED);
    }
    await request(app()).get("/calendar/outlook/callback?state=fictional&code=fictional").expect(409);
    expect(fixture.database).not.toHaveBeenCalled(); expect(fixture.fetch).not.toHaveBeenCalled();
  });

  it("preserves owner authorization before mode guidance", async () => {
    await request(app(false)).post("/calendar/outlook/publish-upcoming").send({}).expect(403);
    expect(fixture.database).not.toHaveBeenCalled(); expect(fixture.fetch).not.toHaveBeenCalled();
  });

  it("blocks actual queue/manual service/worker entrypoints even when workers and credentials are configured", async () => {
    expect(getOutlookConfig()).not.toBeNull();
    await expect(finishOutlookConnection(getOutlookConfig()!, "fictional-code", "fictional-verifier")).rejects.toMatchObject({ status: 409 });
    await expect(queueUpcomingOutlookBookings()).rejects.toMatchObject({ status: 409 });
    await expect(selectOutlookCalendar("fictional-calendar")).rejects.toMatchObject({ status: 409 });
    await expect(resolveOutlookBookingReview("fictional", { bookingRevision: 1, reviewRevision: 1, action: "use_outlook", note: "Local fixture" }, "owner")).rejects.toMatchObject({ status: 409 });
    await trackOutlookBooking({} as any, "fictional", "Confirmed");
    await processOutlookBookingQueue(); requestOutlookBookingSync(); startOutlookBookingWorker();
    expect(fixture.database).not.toHaveBeenCalled(); expect(fixture.fetch).not.toHaveBeenCalled();
  });

  it("has a final Outlook calendar transport guard against direct calls", async () => {
    const graph = outlookGraph("fictional-token", fixture.fetch);
    await expect(graph.calendars()).rejects.toMatchObject({ status: 409 });
    await expect(graph.createReviewedInstallation("fictional-calendar", "fictional-key", event)).rejects.toMatchObject({ status: 409 });
    await expect(graph.updateReviewedInstallation("fictional-calendar", "fictional-event", event, "fictional-etag", true)).rejects.toMatchObject({ status: 409 });
    await expect(graph.deleteReviewedInstallation("fictional-calendar", "fictional-event", "fictional-etag")).rejects.toMatchObject({ status: 409 });
    expect(fixture.fetch).not.toHaveBeenCalled();
  });

  it("blocks Google sync and all task calendar writes without falsely succeeding on delete", async () => {
    await request(app()).post("/calendar/google/sync").send({}).expect(409);
    await expect(gcalInsertEvent(task)).rejects.toMatchObject({ status: 409 });
    await expect(gcalPatchEvent("fictional", task)).rejects.toMatchObject({ status: 409 });
    await expect(gcalDeleteEvent("fictional")).rejects.toMatchObject({ status: 409 });
    await expect(gcalListChanges(null)).rejects.toMatchObject({ status: 409 });
    expect(await isGoogleCalendarConnected()).toBe(false);
    expect(fixture.fetch).not.toHaveBeenCalled(); expect(fixture.database).not.toHaveBeenCalled();
  });

  it("checks mode before reusing a Google token cached in an explicitly production context", async () => {
    vi.stubEnv("DEMO_MODE", "false");
    fixture.fetch.mockImplementation(async (url: string) => String(url).includes("connection?")
      ? Response.json({ items: [{ settings: { access_token: "fictional-cached-token" } }] })
      : Response.json({ id: "fictional-event" }));
    expect(await gcalInsertEvent(task)).toBe("fictional-event");
    const before = fixture.fetch.mock.calls.length;
    vi.stubEnv("DEMO_MODE", "true");
    await expect(gcalInsertEvent(task)).rejects.toMatchObject({ status: 409 });
    expect(fixture.fetch.mock.calls.length).toBe(before);
  });

  it("uses effective workspace mode rather than another company's production mode", async () => {
    const production = registerTrustedWorkspace({ key: "calendar-production", host: "production.calendar.invalid", origin: "https://production.calendar.invalid", databaseUrl: "postgresql://fixture@127.0.0.1/calendar_production", poolMax: 1, environment: Object.freeze({ DEMO_MODE: "false", DEMO_ACCESS_ENABLED: "false" }) });
    const practice = registerTrustedWorkspace({ key: "calendar-practice", host: "practice.calendar.invalid", origin: "https://practice.calendar.invalid", databaseUrl: "postgresql://fixture@127.0.0.1/calendar_practice", poolMax: 1, environment: Object.freeze({ DEMO_MODE: "true", DEMO_ACCESS_ENABLED: "false" }) });
    await Promise.all([
      inWorkspace(production, async () => { await Promise.resolve(); expect(calendarPublicationAllowed()).toBe(true); }),
      inWorkspace(practice, async () => { await Promise.resolve(); expect(calendarPublicationAllowed()).toBe(false); await processOutlookBookingQueue(); }),
    ]);
    expect(fixture.database).not.toHaveBeenCalled(); expect(fixture.fetch).not.toHaveBeenCalled();
  });

  it("keeps credential-free interactive training available instead of blanket blocking practice", () => {
    expect(trainingPracticeAccess({ DEMO_MODE: "true", DEMO_ACCESS_ENABLED: "false", BACKGROUND_WORKERS_ENABLED: "false", COMMS_DELIVERY_MODE: "capture", APP_BASE_URL: "https://practice.calendar.invalid", PRACTICE_WORKSPACE_URL: "https://practice.calendar.invalid", OPENAI_API_KEY: "fictional-training-key" }, "practice.calendar.invalid", true).enabled).toBe(true);
  });
});
