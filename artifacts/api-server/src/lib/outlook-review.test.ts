import { describe, expect, it } from "vitest";
import { acceptedOutlookSchedule, detectOutlookReview, graphUtc, outlookEventSnapshotSchema, sameOutlookVersion, outlookReviewDiagnostics } from "./outlook-review";

const local = { jobNumber: "K-10", startAt: "2026-11-01T01:30:00-04:00", endAt: "2026-11-01T01:30:00-05:00" };
const remote = outlookEventSnapshotSchema.parse({ id: "event", "@odata.etag": 'W/"one"', changeKey: "one", subject: "Installation K-10",
  start: { dateTime: "2026-11-01T05:30:00.0000000", timeZone: "UTC" }, end: { dateTime: "2026-11-01T06:30:00", timeZone: "UTC" }, isCancelled: false, isAllDay: false, type: "singleInstance" });
describe("Outlook external-change review", () => {
  it("reports version-only evidence honestly without blocking a schedule-only patch", () => {
    const latest = { ...remote, etag: 'W/"new-version"', changeKey: "new-version" };
    expect(outlookReviewDiagnostics(remote, latest)).toEqual({ classification: "provider_version_changed", changedFields: [], changedVersionFields: ["etag", "changeKey"], contentComparison: "unavailable", previousPresent: true, remotePresent: true });
    expect(detectOutlookReview(remote, latest, local)).toBeNull();
    expect(detectOutlookReview(remote, latest, { ...local, status: "Cancelled" })).toBe("unverified");
    const diagnostic = JSON.stringify(outlookReviewDiagnostics(remote, latest));
    expect(diagnostic).not.toContain("new-version"); expect(diagnostic).not.toContain("Installation K-10");
  });
  it("distinguishes tracked content changes, missing baselines, deletions and an unchanged version", () => {
    expect(outlookReviewDiagnostics(remote, { ...remote, startAt: "2026-11-01T08:30:00.000Z", isCancelled: true }).changedFields).toEqual(["startAt", "isCancelled"]);
    expect(outlookReviewDiagnostics(null, remote).classification).toBe("baseline_missing");
    expect(outlookReviewDiagnostics(remote, null).classification).toBe("event_missing");
    expect(outlookReviewDiagnostics(remote, remote).classification).toBe("unchanged");
  });
  it("compares UTC instants through the repeated DST hour without server-local parsing", () => {
    expect(graphUtc("2026-11-01T05:30:00.0000000")).toBe("2026-11-01T05:30:00.000Z");
    expect(detectOutlookReview(null, remote, local)).toBeNull();
    expect(acceptedOutlookSchedule(remote)).toMatchObject({ startAt: "2026-11-01T05:30:00.000Z", endAt: "2026-11-01T06:30:00.000Z" });
  });
  it("requires review for legacy mismatches, tracked changes and deleted events", () => {
    expect(detectOutlookReview(null, { ...remote, subject: "Customer changed title" }, local)).toBe("unverified");
    expect(detectOutlookReview(remote, { ...remote, etag: 'W/"two"', subject: "Changed title" }, local)).toBe("edited");
    expect(detectOutlookReview(remote, null, local)).toBe("deleted");
    expect(detectOutlookReview(remote, remote, local)).toBeNull();
    expect(sameOutlookVersion(null, remote)).toBe(false);
  });
  it("accepts deletion only as an explicit booking cancellation and refuses unsupported recurring/all-day times", () => {
    expect(acceptedOutlookSchedule(null)).toEqual({ status: "Cancelled" });
    expect(acceptedOutlookSchedule({ ...remote, isCancelled: true })).toEqual({ status: "Cancelled" });
    expect(() => acceptedOutlookSchedule({ ...remote, isAllDay: true })).toThrow(/all-day/);
    expect(() => acceptedOutlookSchedule({ ...remote, type: "seriesMaster" })).toThrow(/recurring/);
    expect(() => acceptedOutlookSchedule({ ...remote, endAt: remote.startAt })).toThrow(/end time/);
    expect(() => graphUtc("not-a-time")).toThrow();
  });
});
