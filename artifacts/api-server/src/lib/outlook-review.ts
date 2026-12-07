import { z } from "zod";
import { createHash } from "node:crypto";
import { DomainError } from "./operations-rules";

const utcDateTime = z.object({ dateTime: z.string(), timeZone: z.literal("UTC") });
// Only a complete ordinary appointment can establish automatic deletion
// evidence. Attachments/online meetings require an explicit owner review because
// their full contents are not read here. Never persist raw body/attendee data.
const eventContent = z.object({
  body: z.object({ contentType: z.enum(["text", "html"]), content: z.string() }),
  attendees: z.array(z.record(z.string(), z.unknown())),
  location: z.record(z.string(), z.unknown()),
  locations: z.array(z.record(z.string(), z.unknown())),
  categories: z.array(z.string()), showAs: z.string(), sensitivity: z.string(), importance: z.string(),
  isReminderOn: z.boolean(), reminderMinutesBeforeStart: z.number().int(),
  responseRequested: z.boolean(), allowNewTimeProposals: z.boolean(), hideAttendees: z.boolean(),
  isOrganizer: z.boolean(), organizer: z.record(z.string(), z.unknown()), responseStatus: z.record(z.string(), z.unknown()),
  isDraft: z.literal(false), hasAttachments: z.literal(false), isOnlineMeeting: z.literal(false), recurrence: z.null(),
});
export const outlookSnapshotSelection = "id,changeKey,subject,start,end,isCancelled,isAllDay,type," + Object.keys(eventContent.shape).join(",");
function canonicalContent(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalContent);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, canonicalContent(item)]));
  return value;
}
function contentFingerprint(value: unknown) {
  const parsed = eventContent.safeParse(value);
  return parsed.success ? createHash("sha256").update(JSON.stringify([1, canonicalContent(parsed.data)])).digest("hex") : undefined;
}
export const outlookEventSnapshotSchema = z.object({
  id: z.string().min(1), "@odata.etag": z.string().min(1), changeKey: z.string().min(1), subject: z.string(),
  start: utcDateTime, end: utcDateTime, isCancelled: z.boolean(), isAllDay: z.boolean(), type: z.string(),
}).passthrough().transform((event) => {
  const fingerprint = contentFingerprint(event);
  return { id: event.id, etag: event["@odata.etag"], changeKey: event.changeKey, subject: event.subject,
    startAt: graphUtc(event.start.dateTime), endAt: graphUtc(event.end.dateTime), isCancelled: event.isCancelled, isAllDay: event.isAllDay, type: event.type,
    ...(fingerprint ? { contentFingerprint: fingerprint } : {}) };
});

export type OutlookEventSnapshot = z.output<typeof outlookEventSnapshotSchema>;
export type OutlookReviewKind = "edited" | "deleted" | "unverified";

/** Graph is explicitly requested in UTC; never interpret its suffixless value in
 * the server's local zone (including ambiguous/repeated daylight-saving hours). */
export function graphUtc(value: string) {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?(?:Z|[+-]\d\d:\d\d)?$/.test(value)) throw new DomainError(502, "Microsoft returned an invalid event time.");
  const parsed = Date.parse(/(?:Z|[+-]\d\d:\d\d)$/.test(value) ? value : `${value}Z`);
  if (!Number.isFinite(parsed)) throw new DomainError(502, "Microsoft returned an invalid event time.");
  return new Date(parsed).toISOString();
}

export function sameOutlookVersion(left: OutlookEventSnapshot | null, right: OutlookEventSnapshot | null) {
  return left === null || right === null ? left === right : left.id === right.id && left.etag === right.etag && left.changeKey === right.changeKey;
}

/** Explain the evidence without claiming a person edited the event. A version
 * change may involve fields outside this deliberately limited schedule snapshot. */
export function outlookReviewDiagnostics(previous: OutlookEventSnapshot | null, remote: OutlookEventSnapshot | null) {
  const tracked = ["subject", "startAt", "endAt", "isCancelled", "isAllDay", "type"] as const;
  const version = ["id", "etag", "changeKey"] as const;
  const changedFields = previous && remote ? tracked.filter(field => previous[field] !== remote[field]) : [];
  const changedVersionFields = previous && remote ? version.filter(field => previous[field] !== remote[field]) : [];
  return {
    classification: !remote ? "event_missing" : !previous ? "baseline_missing" : changedFields.length ? "tracked_fields_changed" : changedVersionFields.length ? "provider_version_changed" : "unchanged",
    changedFields, changedVersionFields,
    contentComparison: !previous?.contentFingerprint || !remote?.contentFingerprint ? "unavailable" : previous.contentFingerprint === remote.contentFingerprint ? "same" : "different",
    // No tokens, raw version values, subject text or customer details in audits.
    previousPresent: previous !== null, remotePresent: remote !== null,
  };
}

export function matchesLocalOutlookSchedule(remote: OutlookEventSnapshot, local: { jobNumber: string; startAt: string; endAt: string }) {
  return !remote.isCancelled && !remote.isAllDay && remote.type === "singleInstance" && remote.subject === `Installation ${local.jobNumber}` &&
    remote.startAt === new Date(local.startAt).toISOString() && remote.endAt === new Date(local.endAt).toISOString();
}

export function detectOutlookReview(previous: OutlookEventSnapshot | null, remote: OutlookEventSnapshot | null,
  local: { jobNumber: string; startAt: string; endAt: string; status?: string }): OutlookReviewKind | null {
  if (!remote) return "deleted";
  const cancelling = local.status === "Cancelled";
  if (!previous) return !cancelling && matchesLocalOutlookSchedule(remote, local) ? null : "unverified";
  const tracked = ["id", "subject", "startAt", "endAt", "isCancelled", "isAllDay", "type"] as const;
  if (tracked.some(field => previous[field] !== remote[field])) return "edited";
  if (cancelling) {
    if (!previous.contentFingerprint || !remote.contentFingerprint) return "unverified";
    if (previous.contentFingerprint !== remote.contentFingerprint) return "edited";
  }
  // A schedule-only PATCH preserves untracked content. The fresh remote eTag
  // still guards the actual write; a 412 continues to require owner review.
  return null;
}

export function acceptedOutlookSchedule(remote: OutlookEventSnapshot | null) {
  if (!remote || remote.isCancelled) return { status: "Cancelled" } as const;
  if (remote.isAllDay || remote.type !== "singleInstance") throw new DomainError(400, "Review this all-day or recurring event in Outlook and restore it to a single timed installation before accepting it.");
  if (Date.parse(remote.endAt) <= Date.parse(remote.startAt)) throw new DomainError(400, "The Outlook end time must follow its start time.");
  return { status: "Confirmed", startAt: remote.startAt, endAt: remote.endAt } as const;
}
