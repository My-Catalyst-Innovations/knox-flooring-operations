import { describe, expect, it } from "vitest";
import { hasConcurrentQuickBooksInvoiceChanges as changed } from "./quickbooks-invoice-conflict";

describe("QuickBooks invoice conflict timestamps", () => {
  const baseline = "2026-12-01T15:00:00.000Z";
  const edited = "2026-12-01T15:01:00.000Z";
  it("detects a later Intuit offset time whose text sorts before UTC", () => {
    expect(changed(edited, baseline, "2026-12-01T10:02:00-05:00")).toBe(true);
  });
  it("does not create a conflict for an earlier instant whose text sorts after UTC", () => {
    expect(changed(edited, baseline, "2026-12-01T17:59:00+03:00")).toBe(false);
  });
  it("treats equivalent offset and UTC timestamps as the same instant", () => {
    expect(changed(edited, baseline, "2026-12-01T10:00:00-05:00")).toBe(false);
    expect(changed("2026-12-01T10:00:00-05:00", baseline, edited)).toBe(false);
  });
  it("handles comparisons across midnight and milliseconds", () => {
    expect(changed("2026-12-02T00:02:00Z", "2026-12-02T00:00:00Z", "2026-12-01T19:00:00.001-05:00")).toBe(true);
  });
  it("allows initial imports with no prior synchronization baseline", () => {
    expect(changed(edited, null, undefined)).toBe(false);
  });
  it("does not require a remote timestamp when the local invoice is unchanged", () => {
    expect(changed(baseline, baseline, undefined)).toBe(false);
  });
  it.each([undefined, "", "invalid", "2026-12-01T16:00:00", "2026-13-01T16:00:00Z", "2026-02-30T16:00:00Z", "2026-02-29T16:00:00-05:00", "2026-12-01T24:00:00Z"])("preserves a locally edited invoice when the remote time is unsafe: %s", remote => {
    expect(() => changed(edited, baseline, remote)).toThrow(/Local values were preserved/);
  });
  it("rejects invalid stored synchronization timestamps instead of overwriting", () => {
    expect(() => changed(edited, "invalid", edited)).toThrow(/last synchronized/);
    expect(() => changed("invalid", baseline, edited)).toThrow(/local invoice/);
  });
});
