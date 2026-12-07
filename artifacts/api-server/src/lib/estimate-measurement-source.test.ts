import { describe, expect, it, vi } from "vitest";
import type { EstimateInput, MeasuredRoomRecord } from "@workspace/domain";
import { estimateMeasurementSourceSchema, reviewEstimateMeasurementSource as review } from "./estimate-measurement-source";
const record: MeasuredRoomRecord = { id: "m1", leadId: "l1", label: "Stored label", updatedAt: "2026-12-07T12:00:00.000Z", totalSqft: 120, rooms: [{ name: "Room", lengthFt: 10, widthFt: 12, sqft: 120 }] };
const input = (): EstimateInput => ({ customerName: "Fixture", customerId: "c1", siteId: "s1", leadId: "l1", city: "Knoxville", flooringType: "Hardwood", rooms: [{ id: "r1", name: "Room", length: 10, width: 12 }], wastePercent: 10, laborRate: null, targetMarginPercent: 35, lines: [], allowances: [], notes: "", policyVersion: 1, measurementSource: { id: "m1", leadId: "l1", label: "Client label", updatedAt: record.updatedAt } });
const rows = () => ({ measurement: structuredClone(record), lead: { id: "l1", customerId: "c1", siteId: "s1" } });
describe("first measurement source attachment", () => {
  it("accepts stable legacy text IDs but rejects empty IDs and invalid source versions", () => {
    expect(estimateMeasurementSourceSchema.parse(input().measurementSource).leadId).toBe("l1");
    expect(() => estimateMeasurementSourceSchema.parse({ ...input().measurementSource, id: "" })).toThrow();
    expect(() => estimateMeasurementSourceSchema.parse({ ...input().measurementSource, updatedAt: "unknown" })).toThrow();
  });
  it("loads exact IDs and stores the canonical label without replacing estimator edits or adding products", async () => {
    const next = input(); next.rooms[0].width = 13;
    const load = vi.fn().mockResolvedValue(rows());
    await review(next, undefined, load);
    expect(load).toHaveBeenCalledWith("m1", "l1"); expect(next.measurementSource?.label).toBe("Stored label");
    expect(next.rooms[0].width).toBe(13); expect(next.lines).toEqual([]);
  });
  it("keeps legacy drafts unchanged and does not load a source when none was attached", async () => {
    const next = input(); delete next.measurementSource;
    const load = vi.fn(); await review(next, undefined, load); expect(load).not.toHaveBeenCalled();
  });
  it("rejects absent, deleted, wrong-lead and wrong-measurement sources", async () => {
    for (const result of [{}, { measurement: record }, { ...rows(), measurement: { ...record, leadId: "other" } }, { ...rows(), measurement: { ...record, id: "other" } }, { ...rows(), lead: { id: "other" } }])
      await expect(review(input(), undefined, vi.fn().mockResolvedValue(result))).rejects.toMatchObject({ status: 404 });
  });
  it("rejects client-forged source lead, stale source timestamp and changed customer/site identity", async () => {
    const forged = input(); forged.measurementSource!.leadId = "other";
    const load = vi.fn(); await expect(review(forged, undefined, load)).rejects.toMatchObject({ status: 400 }); expect(load).not.toHaveBeenCalled();
    await expect(review(input(), undefined, vi.fn().mockResolvedValue({ ...rows(), measurement: { ...record, updatedAt: "2026-12-08T12:00:00.000Z" } }))).rejects.toMatchObject({ status: 409 });
    for (const patch of [{ customerId: "other" }, { siteId: "other" }])
      await expect(review(input(), undefined, vi.fn().mockResolvedValue({ ...rows(), lead: { ...rows().lead, ...patch } }))).rejects.toMatchObject({ status: 409 });
  });
  it("rejects absent dimensions and imported geometry that the estimator cannot represent", async () => {
    for (const room of [{ name: "Room", sqft: 120 }, { name: "Room", lengthFt: 10, widthFt: 12, sqft: 100 }])
      await expect(review(input(), undefined, vi.fn().mockResolvedValue({ ...rows(), measurement: { ...record, rooms: [room] } }))).rejects.toMatchObject({ status: 422 });
  });
  it("preserves saved/edited snapshots when the original source later changes or is deleted", async () => {
    const prior = input(), next = input(); next.rooms[0].width = 20; next.notes = "Reviewed change";
    const load = vi.fn().mockRejectedValue(new Error("Source must not be queried"));
    await review(next, prior, load); expect(load).not.toHaveBeenCalled(); expect(next.rooms[0].width).toBe(20);
  });
  it("does not permit an attached source or its stable lead/customer identity to be replaced or dropped", async () => {
    const prior = input();
    for (const patch of [{ measurementSource: undefined }, { leadId: "other" }, { customerId: "other" }, { siteId: "other" }, { measurementSource: { ...prior.measurementSource!, label: "Another" } }]) {
      const load = vi.fn(); await expect(review({ ...input(), ...patch }, prior, load)).rejects.toMatchObject({ status: 409 }); expect(load).not.toHaveBeenCalled();
    }
  });
});
