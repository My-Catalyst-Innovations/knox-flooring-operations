import { describe, expect, it, vi } from "vitest";
import { invoiceRetryDispositionRecord } from "./quickbooks-invoice-create";
import { quickBooksRetryPolicy } from "./quickbooks-retry-policy";

vi.mock("@workspace/db", () => ({ db: {}, quickbooksConnectionsTable: {} }));

const now = new Date("2026-12-18T18:00:00Z");
const row = {
  status: "failed", nextAttemptAt: "2026-12-18T18:02:00Z", approvedAt: "2026-12-18T17:58:00Z",
  approvedBy: "fictional-owner", payload: {},
};

describe("QuickBooks exception retry eligibility", () => {
  it("holds scheduled retries until the durable due time", () => {
    const scheduled = { ...row, status: "retry" };
    expect(quickBooksRetryPolicy(scheduled, now)).toMatchObject({ mode: "scheduled", available: false });
    expect(quickBooksRetryPolicy(scheduled, new Date(scheduled.nextAttemptAt))).toMatchObject({ mode: "scheduled", available: true });
    expect(quickBooksRetryPolicy({ ...scheduled, nextAttemptAt: null }, now)).toMatchObject({ mode: "held", available: false });
  });
  it("only allows a retained failed row with a recognized safe recovery disposition", () => {
    for (const mode of ["reconcile", "corrected_validation"] as const) {
      expect(quickBooksRetryPolicy({ ...row, payload: { [invoiceRetryDispositionRecord]: mode } }, now)).toMatchObject({ mode, available: true });
    }
    expect(quickBooksRetryPolicy(row, now)).toMatchObject({ mode: "held", available: false });
    expect(quickBooksRetryPolicy({ ...row, status: "retry", payload: { [invoiceRetryDispositionRecord]: "hold" } }, now)).toMatchObject({ mode: "held", available: false });
  });
  it("refuses a missing approval or a completed row", () => {
    const payload = { [invoiceRetryDispositionRecord]: "reconcile" };
    expect(quickBooksRetryPolicy({ ...row, approvedBy: null, payload }, now)).toMatchObject({ mode: "held", available: false });
    expect(quickBooksRetryPolicy({ ...row, status: "completed", payload }, now)).toMatchObject({ mode: "held", available: false });
  });
});
