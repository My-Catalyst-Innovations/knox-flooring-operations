import { measurementEstimateRooms, type EstimateInput, type MeasuredRoomRecord } from "@workspace/domain";
import { operation } from "./operations";

export function leadMeasurementHref(leadId: string, measurementId: string) {
  return `/leads/${encodeURIComponent(leadId)}?${new URLSearchParams({ tab: "project", detail: "Measurements", editMeasurement: measurementId })}`;
}
export function measurementEstimateHref(leadId: string, measurementId: string, requestId: string) {
  return `/estimator?${new URLSearchParams({ create: "1", new: requestId, leadId, measurementId })}`;
}
export async function loadMeasurementEstimate(initial: EstimateInput, leadId: string | null, measurementId: string, role: string | undefined): Promise<EstimateInput> {
  if (role !== "owner" && role !== "sales") throw new Error("Only owners and sales staff can create estimates from measurements.");
  if (!leadId || initial.leadId !== leadId) throw new Error("The selected lead is unavailable. Return to the lead before choosing its measurement.");
  const records = await operation<MeasuredRoomRecord[]>(`/measurements?${new URLSearchParams({ leadId })}`);
  if (!Array.isArray(records)) throw new Error("Measurements could not be read. Retry or return to the lead.");
  const selected = records.find(record => record.id === measurementId && record.leadId === leadId);
  if (!selected) throw new Error("The selected measurement is unavailable for this lead. Return to the lead and choose a saved measurement.");
  const { rooms, issues } = measurementEstimateRooms(selected);
  if (issues.length) throw new Error(issues.join(" "));
  return { ...initial, rooms, measurementSource: { id: selected.id, leadId, label: selected.label, updatedAt: selected.updatedAt } };
}
