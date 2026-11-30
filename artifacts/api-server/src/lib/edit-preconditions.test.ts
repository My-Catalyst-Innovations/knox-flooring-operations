import { describe, expect, it } from "vitest";
import { assertEditTimestamp, assertJobFields, nextEditTimestamp, requireEditRevision, requireEditTimestamp } from "./edit-preconditions";

describe("interactive edit preconditions", () => {
  it.each([undefined, null, 0, -1, 1.5, "1", Infinity])("rejects missing or invalid record version %s", value => {
    expect(() => requireEditRevision(value)).toThrow(/version you opened/);
    try { requireEditRevision(value); } catch (error) { expect(error).toMatchObject({ status: 428 }); }
  });
  it("requires the invoice version, rejects stale versions and serializes same-millisecond tokens", () => {
    const original = "2026-11-30T15:00:00.000Z";
    expect(requireEditRevision(2)).toBe(2);
    expect(requireEditTimestamp(original)).toBe(original);
    for (const invalid of [undefined, null, "", "invalid"]) expect(() => requireEditTimestamp(invalid)).toThrow(/version you opened/);
    const newer = nextEditTimestamp(original, Date.parse(original));
    expect(newer).toBe("2026-11-30T15:00:00.001Z");
    expect(() => assertEditTimestamp(newer, original)).toThrow(/draft was not saved/);
    expect(() => assertEditTimestamp(newer, newer)).not.toThrow();
    expect(nextEditTimestamp(newer, Date.parse(original) - 100)).toBe("2026-11-30T15:00:00.002Z");
  });
  it.each(["squareFootage", "estRevenue", "laborEstimate", "materialEstimate", "estLaborHours", "actualRevenue", "actualLaborCost", "actualMaterialCost", "actualAddOnCost"])("rejects negative/nonfinite %s", field => {
    for (const value of [-1, Infinity, NaN, "10", null]) expect(() => assertJobFields({ [field]: value })).toThrow(/non-negative/);
    expect(() => assertJobFields({ [field]: 0 })).not.toThrow();
  });
  it("validates identity but permits a blank optional email and genuine negative profit", () => {
    expect(() => assertJobFields({ customerName: "  " })).toThrow(/customer name/);
    expect(() => assertJobFields({ email: "not-an-email" })).toThrow(/email/);
    expect(() => assertJobFields({ customerName: "Fixture", email: "", estGrossProfit: -50, grossMarginPct: -10 })).not.toThrow();
    expect(() => assertJobFields({ email: "fixture@example.invalid" })).not.toThrow();
  });
});
