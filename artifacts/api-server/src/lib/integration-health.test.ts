import { describe, expect, it, vi } from "vitest";
import { outlookHealth, quickBooksHealth } from "./integration-health";
import { observeQuickBooksPoll } from "./quickbooks-poll-observation";
const now = Date.parse("2026-12-07T14:00:00Z");
const fresh = "2026-12-07T13:50:00Z";
const company = { id: "connection", realmId: "company", environment: "sandbox", companyName: "Fictional company", status: "connected", readinessStatus: "reconciliation_required", lastSyncAt: fresh, lastCdcAt: fresh, createdAt: "2026-12-01T00:00:00Z" };
const qb = { connection: company, ambiguous: false, configured: true, demo: true, now, owner: true, poll: null, mappingErrors: 0, exportErrors: { generic: 0, jobCost: 0 }, webhook: null };
describe("stored integration health evidence", () => {
  it("separates verified activity from sandbox mode and unfinished accounting acceptance", () => {
    const item = quickBooksHealth(qb);
    expect(item).toMatchObject({ mode: "sandbox", status: "Verified" });
    expect(item.detail).toContain("reconciliation required");
    expect(item.observations.find(row => row.label === "Webhook inbox")?.value).toContain("not verified");
  });
  it("never verifies a configured, stale, disconnected or conflicting company", () => {
    expect(quickBooksHealth({ ...qb, connection: { ...company, lastSyncAt: null, lastCdcAt: null } }).status).toBe("Configured");
    expect(quickBooksHealth({ ...qb, connection: { ...company, lastSyncAt: "2020-01-01", lastCdcAt: null } }).status).toBe("Configured");
    expect(quickBooksHealth({ ...qb, connection: { ...company, status: "disconnected", readinessStatus: "revocation_confirmed" } }).status).toBe("Disconnected");
    expect(quickBooksHealth({ ...qb, connection: { ...company, environment: "production" } }).status).toBe("Error");
    expect(quickBooksHealth({ ...qb, ambiguous: true, connection: null }).status).toBe("Error");
  });
  it("reports the latest scoped poll failure even if a later export succeeded, and never exposes arbitrary error text", () => {
    const item = quickBooksHealth({ ...qb, connection: { ...company, lastSyncAt: "2026-12-07T13:59:00Z" }, poll: { action: "quickbooks.poll_failed", createdAt: "2026-12-07T13:55:00Z", errorCategory: "Bearer PRIVATE-SECRET" } });
    expect(item.status).toBe("Error"); expect(JSON.stringify(item)).not.toContain("PRIVATE-SECRET");
    expect(JSON.stringify(item)).toContain("operation_error");
  });
  it("never uses an environment-unscoped webhook as proof of current provider health", () => {
    const item = quickBooksHealth({ ...qb, connection: { ...company, lastSyncAt: null, lastCdcAt: null }, webhook: { status: "processed", receivedAt: fresh, processedAt: fresh, hasError: false } });
    expect(item.status).toBe("Configured"); expect(JSON.stringify(item)).toContain("excluded from verification");
  });
  it("does not show successful polling as healthy while a scoped export has failed", () => {
    for (const exportErrors of [{ generic: 1, jobCost: 0 }, { generic: 0, jobCost: 1 }]) {
      const item = quickBooksHealth({ ...qb, exportErrors });
      expect(item.status).toBe("Error");
      expect(item.observations.find(row => row.label === "Scoped export exceptions")?.value).toContain("1 unresolved");
    }
    expect(JSON.stringify(quickBooksHealth(qb))).toContain("legacy queues lack reliable connection scope");
  });
  it("distinguishes Outlook configuration, recent success, errors and unresolved schedule review", () => {
    const input = { connection: { accountId: "account", accountName: "Fictional mailbox", calendarId: "calendar", calendarName: "Test calendar", status: "connected", hasTokens: true, mailGranted: true }, configured: true, rows: [], reviewCount: 0, now, owner: true };
    expect(outlookHealth(input).status).toBe("Configured");
    const row = { lastSyncedAt: fresh, externalCheckedAt: fresh, hasError: false, updatedAt: fresh, pending: false };
    expect(outlookHealth({ ...input, rows: [row] }).status).toBe("Verified");
    expect(outlookHealth({ ...input, rows: [{ ...row, hasError: true }] }).status).toBe("Error");
    expect(outlookHealth({ ...input, rows: [row], reviewCount: 1 }).status).toBe("Needs review");
    expect(outlookHealth({ ...input, connection: { ...input.connection, status: "disconnected" }, rows: [row] }).status).toBe("Disconnected");
    expect(outlookHealth({ ...input, rows: [row] }).detail).toContain("real updates");
  });
  it("preserves an explicit Outlook disconnect even while app credentials and past observations remain", () => {
    const input = { connection: { accountId: "account", accountName: "Fictional mailbox", calendarId: "calendar", calendarName: "Test calendar", status: "disconnected", hasTokens: false, mailGranted: false }, configured: true, rows: [], reviewCount: 0, now, owner: true };
    expect(outlookHealth(input)).toMatchObject({ status: "Disconnected", mode: "not connected" });
    const pastFailure = { lastSyncedAt: fresh, externalCheckedAt: fresh, hasError: true, updatedAt: fresh, pending: true };
    expect(outlookHealth({ ...input, rows: [pastFailure], reviewCount: 1 })).toMatchObject({ status: "Disconnected", mode: "not connected" });
    expect(outlookHealth({ ...input, connection: null }).status).toBe("Configured");
  });
});
describe("durable QuickBooks polling observations", () => {
  it("records scoped success only when the current connection checkpoint was saved", async () => {
    const audit = vi.fn(); await observeQuickBooksPoll(company, async () => true, audit);
    expect(audit).toHaveBeenCalledWith("quickbooks.poll_succeeded", { entityType: "quickbooks_connection", entityId: company.id, details: { realmId: company.realmId, environment: company.environment } });
    audit.mockClear(); await observeQuickBooksPoll(company, async () => false, audit); expect(audit).not.toHaveBeenCalled();
  });
  it("retains the original failure while saving a bounded safe error category", async () => {
    const audit = vi.fn(); const failure = Object.assign(new Error("Bearer PRIVATE-TOKEN customer invoice body"), { status: 401 });
    await expect(observeQuickBooksPoll(company, async () => { throw failure; }, audit)).rejects.toBe(failure);
    expect(audit.mock.calls[0][0]).toBe("quickbooks.poll_failed");
    expect(audit.mock.calls[0][1].details).toEqual({ realmId: company.realmId, environment: company.environment, errorCategory: "authorization" });
    expect(JSON.stringify(audit.mock.calls)).not.toMatch(/PRIVATE|invoice body/);
  });
});
