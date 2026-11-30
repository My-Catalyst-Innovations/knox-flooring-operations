import { describe, expect, it } from "vitest";
import type { MaterialRow } from "@workspace/db";
import { assertMaterialSnapshot, materialFingerprint, resolveMaterialReadiness, validateMaterialDates } from "./material-readiness";

const row = { id: "m1", jobId: "j1", jobNumber: "J-1", customer: "Fictional", city: "Knoxville", flooringType: "Carpet", supplier: "Supplier", orderedDate: "2026-11-29", expectedDeliveryDate: "2026-12-02", actualDeliveryDate: null, received: false, damaged: true, missingItems: "Trim", notes: "Original", status: "Damaged" } as MaterialRow;
describe("material readiness corrections", () => {
  it("clears stale damaged/missing flags and withdraws a mistaken receipt without contradictory labels", () => {
    expect(resolveMaterialReadiness(row, { damaged: false, missingItems: "", status: "Damaged" })).toMatchObject({ damaged: false, missingItems: "", received: false, status: "Ordered" });
    expect(resolveMaterialReadiness({ ...row, status: "Received", damaged: false, missingItems: "", received: true }, { received: false, status: "Received" })).toMatchObject({ received: false, status: "Ordered" });
    for (const status of ["Ordered", "In Transit", "Delayed"])
      expect(resolveMaterialReadiness({ ...row, status, damaged: false, missingItems: "" }, {})).toMatchObject({ status });
  });
  it("requires affirmative receipt and condition evidence for new exceptional statuses", () => {
    const ordinary = { ...row, status: "Ordered", damaged: false, missingItems: "" };
    expect(() => resolveMaterialReadiness(ordinary, { status: "Received" })).toThrow("Confirm actual receipt");
    expect(() => resolveMaterialReadiness(ordinary, { status: "Damaged" })).toThrow("Damage reported");
    expect(resolveMaterialReadiness(ordinary, { received: true })).toMatchObject({ status: "Received" });
  });
  it("rejects invalid dates and delivery before ordering while allowing legitimate early delivery", () => {
    expect(() => validateMaterialDates({ ...row, expectedDeliveryDate: "2026-11-28" })).toThrow("Expected delivery cannot");
    expect(() => validateMaterialDates({ ...row, actualDeliveryDate: "2026-11-28" })).toThrow("Actual delivery cannot");
    expect(() => validateMaterialDates({ ...row, actualDeliveryDate: "2026-02-30" })).toThrow("valid calendar date");
    expect(() => validateMaterialDates({ ...row, actualDeliveryDate: "2026-11-30" })).not.toThrow();
  });
  it("rejects stale note edits and job requirement changes without rejecting the current snapshot", () => {
    const fingerprint = materialFingerprint(row, 1);
    expect(() => assertMaterialSnapshot(row, 1, fingerprint)).not.toThrow();
    expect(() => assertMaterialSnapshot({ ...row, notes: "Newer saved note" }, 1, fingerprint)).toThrow("changed after you opened");
    expect(() => assertMaterialSnapshot(row, 2, fingerprint)).toThrow("changed after you opened");
    expect(() => assertMaterialSnapshot(undefined, 2, null, 1)).toThrow("changed after you opened");
    expect(() => assertMaterialSnapshot(undefined, 2, null, 2)).not.toThrow();
  });
});
