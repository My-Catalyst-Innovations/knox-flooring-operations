import { beforeEach, describe, expect, it, vi } from "vitest";
import { calculateEstimate, measurementEstimateRooms, type EstimateInput, type MeasuredRoomRecord } from "@workspace/domain";
const request = vi.hoisted(() => vi.fn());
vi.mock("./operations", () => ({ operation: request }));
import { leadMeasurementHref, loadMeasurementEstimate, measurementEstimateHref } from "./measurement-estimate";

const record: MeasuredRoomRecord = {
  id: "measurement-a", leadId: "lead-a", label: "Selected rooms", updatedAt: "2026-12-07T12:00:00.000Z", totalSqft: 200,
  rooms: [{ name: "Living room", lengthFt: 10, widthFt: 12, sqft: 120, product: "Unmatched imported product" }, { name: "Bedroom", lengthFt: 8, widthFt: 10, sqft: 80 }],
};
const initial: EstimateInput = { leadId: "lead-a", customerId: "customer-a", customerName: "Same name", city: "Knoxville", flooringType: "Hardwood", rooms: [], lines: [], allowances: [], wastePercent: 10, laborRate: 2, targetMarginPercent: 35, notes: "", policyVersion: 1 };
beforeEach(() => { request.mockReset(); });
describe("explicit measurement reuse", () => {
  it("selects the exact lead and measurement rather than another latest or same-name record", async () => {
    request.mockResolvedValue([{ ...record, id: "newer", totalSqft: 600, rooms: [{ name: "Other", lengthFt: 20, widthFt: 30, sqft: 600 }] }, record]);
    const result = await loadMeasurementEstimate(initial, "lead-a", record.id, "sales");
    expect(request).toHaveBeenCalledWith("/measurements?leadId=lead-a");
    expect(result.rooms).toEqual([{ id: "measurement:measurement-a:room:1", name: "Living room", length: 10, width: 12 }, { id: "measurement:measurement-a:room:2", name: "Bedroom", length: 8, width: 10 }]);
    expect(calculateEstimate(result).rawSqFt).toBe(200);
    expect(result.measurementSource).toEqual({ id: record.id, leadId: "lead-a", label: record.label, updatedAt: record.updatedAt });
    expect(result.lines).toEqual([]); expect(result.wastePercent).toBe(10); expect(result.laborRate).toBe(2);
    expect(result.customerId).toBe("customer-a"); expect(initial.rooms).toEqual([]);
  });
  it.each(["installer", "operations", undefined])("does not load measurements for %s", async role => {
    await expect(loadMeasurementEstimate(initial, "lead-a", record.id, role)).rejects.toThrow("Only owners and sales");
    expect(request).not.toHaveBeenCalled();
  });
  it("rejects missing lead before fetching, and wrong-lead or deleted measurements after fetching", async () => {
    await expect(loadMeasurementEstimate(initial, "another-lead", record.id, "owner")).rejects.toThrow("selected lead");
    expect(request).not.toHaveBeenCalled();
    request.mockResolvedValue([{ ...record, leadId: "another-lead" }]);
    await expect(loadMeasurementEstimate(initial, "lead-a", record.id, "owner")).rejects.toThrow("unavailable for this lead");
    request.mockResolvedValue([]);
    await expect(loadMeasurementEstimate(initial, "lead-a", record.id, "owner")).rejects.toThrow("unavailable for this lead");
  });
  it("rejects non-list replies and propagates load failure without supplying default rooms", async () => {
    request.mockResolvedValue({ error: "Invalid" });
    await expect(loadMeasurementEstimate(initial, "lead-a", record.id, "owner")).rejects.toThrow("could not be read");
    request.mockRejectedValue(new Error("Temporary network failure"));
    await expect(loadMeasurementEstimate(initial, "lead-a", record.id, "owner")).rejects.toThrow("network");
  });
  it("uses encoded stable identifiers in both directions, including the exact edit target", () => {
    const href = measurementEstimateHref("lead/a", "measurement?a", "request-one");
    expect(href).toBe("/estimator?create=1&new=request-one&leadId=lead%2Fa&measurementId=measurement%3Fa");
    expect(leadMeasurementHref("lead/a", "measurement?a")).toBe("/leads/lead%2Fa?tab=project&detail=Measurements&editMeasurement=measurement%3Fa");
  });
});
describe("representable measured geometry", () => {
  it.each([undefined, 0, -1, NaN, Infinity])("rejects missing or invalid width %s instead of deriving it from sqft", widthFt => {
    const result = measurementEstimateRooms({ ...record, rooms: [{ ...record.rooms[0], widthFt }] });
    expect(result.issues.join(" ")).toContain("enter positive length and width"); expect(result.rooms).toEqual([]);
  });
  it("rejects mismatched imported bounding boxes and total overrides", () => {
    const mismatched = measurementEstimateRooms({ ...record, totalSqft: 121, rooms: [{ ...record.rooms[0], sqft: 121 }] });
    expect(mismatched.issues.join(" ")).toContain("length × width is 120.00"); expect(mismatched.issues.join(" ")).toContain("split irregular geometry");
    expect(measurementEstimateRooms({ ...record, totalSqft: 201 }).issues.join(" ")).toContain("sum of the saved room areas");
  });
  it("checks saved hundredths without rounding recorded dimensions away from domain precision", () => {
    const precise = { ...record, totalSqft: 1.52, rooms: [{ name: "Nook", lengthFt: 1.2345, widthFt: 1.2345, sqft: 1.52 }] };
    const result = measurementEstimateRooms(precise);
    expect(result.issues).toEqual([]); expect(result.rooms[0].length).toBe(1.2345);
    expect(calculateEstimate({ ...initial, rooms: result.rooms }).rawSqFt).toBe(1.52399);
  });
  it("rejects absent rooms, missing names and quantities beyond domain safe precision", () => {
    expect(measurementEstimateRooms({ ...record, rooms: [] }).issues.length).toBeGreaterThan(0);
    expect(measurementEstimateRooms({ ...record, rooms: [{ ...record.rooms[0], name: "" }] }).issues.join(" ")).toContain("room name");
    expect(measurementEstimateRooms({ ...record, rooms: [{ ...record.rooms[0], lengthFt: 1e20 }] }).issues.join(" ")).toContain("supported precision");
  });
});
