import type { IntegrationHealthItem } from "@workspace/domain";

export const healthEvidenceLimit = 50;
export const healthRecentMs = 24 * 60 * 60_000;
export function healthDate(value: unknown) {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
}
export function latestHealthDate(values: unknown[]) {
  return values.map(healthDate).filter((value): value is string => value !== null).sort().at(-1) ?? null;
}
export function recentHealthEvidence(value: unknown, now: number) {
  const at = healthDate(value); return Boolean(at && Date.parse(at) <= now && now - Date.parse(at) <= healthRecentMs);
}
export type QuickBooksHealthConnection = { id: string; realmId: string; environment: string; companyName: string; status: string; readinessStatus: string; lastSyncAt: string | null; lastCdcAt: string | null; createdAt: string };
export type PollObservation = { action: string; createdAt: string; errorCategory: string | null };
export function quickBooksHealth(input: {
  connection: QuickBooksHealthConnection | null; ambiguous: boolean; configured: boolean; demo: boolean; now: number; owner: boolean;
  poll: PollObservation | null; mappingErrors: number; exportErrors: { generic: number; jobCost: number }; webhook: { status: string; receivedAt: string; processedAt: string | null; hasError: boolean } | null;
}): IntegrationHealthItem {
  const c = input.connection;
  const successful = latestHealthDate([c?.lastSyncAt, c?.lastCdcAt]);
  const pollFailed = input.poll?.action === "quickbooks.poll_failed" && (!c?.lastCdcAt || Date.parse(input.poll.createdAt) >= Date.parse(c.lastCdcAt));
  const category = ["authorization", "rate_limited", "provider_unavailable", "timeout", "operation_error"].includes(input.poll?.errorCategory ?? "") ? input.poll!.errorCategory : "operation_error";
  const invalid = input.ambiguous || Boolean(c && !["production", "sandbox"].includes(c.environment)) || Boolean(input.demo && c?.environment === "production");
  const exportErrors = input.exportErrors.generic + input.exportErrors.jobCost;
  const error = invalid || pollFailed || input.mappingErrors > 0 || exportErrors > 0 || c?.status === "reconnect_required" || Boolean(c?.readinessStatus.startsWith("revocation_") && c.readinessStatus !== "revocation_confirmed");
  const mode = c?.environment ?? (input.demo ? "simulated" : "not connected");
  return {
    key: "quickbooks", name: "QuickBooks Online", mode,
    status: error ? "Error" : c?.status === "connected" ? (input.configured && recentHealthEvidence(successful, input.now) ? "Verified" : "Configured") : input.demo && !c ? "Simulated" : input.configured && !c ? "Configured" : "Disconnected",
    detail: invalid ? "The saved connection conflicts with this workspace. Owner review is required."
      : c ? `${c.companyName || "Saved company"} · ${c.status.replaceAll("_", " ")}. Readiness: ${c.readinessStatus.replaceAll("_", " ")}. ${input.configured ? "" : "Server configuration is incomplete. "}Verification covers stored successful activity for this connection only.`
        : input.demo ? "Interactive accounting simulation is available; no connected Intuit company." : "Authorize and reconcile a company in QuickBooks settings.",
    observations: [
      { label: "Last successful activity", value: successful ? recentHealthEvidence(successful, input.now) ? "Recorded within 24 hours" : "Older than 24 hours; not current verification" : "No successful activity recorded", at: successful },
      { label: "Change polling", value: pollFailed ? `Failed (${category}); review and retry` : c?.lastCdcAt ? "Last completed polling checkpoint" : "No completed polling checkpoint", at: healthDate(c?.lastCdcAt) },
      { label: "Latest poll attempt", value: input.poll ? input.poll.action === "quickbooks.poll_failed" ? "Failure recorded" : "Success recorded" : "Unknown; older worker failures were not stored", at: healthDate(input.poll?.createdAt) },
      { label: "Mapping exceptions", value: `${input.mappingErrors}${input.mappingErrors === healthEvidenceLimit ? "+" : ""} current-company errors in the last 30 days` },
      { label: "Scoped export exceptions", value: `${exportErrors}${input.exportErrors.generic === healthEvidenceLimit || input.exportErrors.jobCost === healthEvidenceLimit ? "+" : ""} unresolved customer/estimate or job-cost errors for this connection. Ordinary invoice and legacy queues lack reliable connection scope here; review them in QuickBooks settings.` },
      { label: "Webhook inbox", value: input.webhook ? `${input.webhook.status}${input.webhook.hasError ? " · processing error" : ""}. Company-scoped only; environment was not recorded, so excluded from verification.` : "No company-matched webhook since this connection began. Delivery is not verified.", at: healthDate(input.webhook?.receivedAt) },
    ],
    actions: input.owner ? [{ label: "Review QuickBooks connection and exceptions", href: "/settings#quickbooks-integration" }] : [],
  };
}
export type OutlookHealthConnection = { accountId: string; accountName: string; calendarId: string | null; calendarName: string | null; status: string; hasTokens: boolean; mailGranted: boolean };
export type OutlookHealthObservation = { lastSyncedAt: string | null; externalCheckedAt: string | null; hasError: boolean; updatedAt: string; pending: boolean };
export function outlookHealth(input: { connection: OutlookHealthConnection | null; configured: boolean; rows: OutlookHealthObservation[]; reviewCount: number; now: number; owner: boolean }): IntegrationHealthItem {
  const c = input.connection;
  const connected = Boolean(input.configured && c?.status === "connected" && c.hasTokens && c.calendarId);
  const checked = latestHealthDate(input.rows.map(row => row.externalCheckedAt));
  const synced = latestHealthDate(input.rows.map(row => row.lastSyncedAt));
  const last = latestHealthDate([checked, synced]);
  const errors = input.rows.filter(row => row.hasError);
  return {
    key: "outlook", name: "Outlook Calendar", mode: connected ? "connected Microsoft calendar" : "not connected",
    status: c?.status === "disconnected" ? "Disconnected" : c?.status === "reconnect_required" || errors.length ? "Error" : input.reviewCount ? "Needs review" : connected && recentHealthEvidence(last, input.now) ? "Verified" : input.configured ? "Configured" : "Disconnected",
    detail: c ? `${c.accountName} · ${c.calendarName || "No calendar selected"}. ${connected ? "This calendar can receive real updates; demo mode does not simulate Microsoft." : "Authorize the account and select a calendar in Settings."}` : "Authorize a Microsoft mailbox and select its calendar.",
    observations: [
      { label: "Last external check", value: checked ? "Stored check for this account and calendar" : "No external check recorded for this account and calendar", at: checked },
      { label: "Last successful sync", value: synced ? "Stored sync for this account and calendar" : "No successful sync recorded for this account and calendar", at: synced },
      { label: "Verification", value: last && recentHealthEvidence(last, input.now) ? "Successful activity within 24 hours; not end-to-end acceptance" : "Current provider operation has not been verified within 24 hours" },
      { label: "Recent synchronization errors", value: `${errors.length}${input.rows.length === healthEvidenceLimit ? " in the latest 50 records" : ""}; review details in calendar settings`, at: latestHealthDate(errors.map(row => row.updatedAt)) },
      { label: "Pending local changes", value: `${input.rows.filter(row => row.pending).length}${input.rows.length === healthEvidenceLimit ? " in the latest 50 records" : ""}` },
      { label: "External changes needing review", value: `${input.reviewCount}${input.reviewCount === healthEvidenceLimit ? "+" : ""}; schedules are not silently overwritten` },
    ],
    actions: input.owner ? [{ label: "Review Outlook connection and schedule conflicts", href: "/settings#outlook-integration" }] : [{ label: "Review installation schedule", href: "/calendar" }],
  };
}

/** Durable diagnostics contain a category only, never provider/error messages. */
export function pollFailureCategory(error: unknown): string {
  const status = (error as { status?: unknown } | null)?.status;
  if (status === 401 || status === 403) return "authorization";
  if (status === 429) return "rate_limited";
  if (typeof status === "number" && status >= 500) return "provider_unavailable";
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) return "timeout";
  return "operation_error";
}
