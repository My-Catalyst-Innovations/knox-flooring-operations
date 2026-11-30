import { createHash } from "node:crypto";
import type { MaterialRow } from "@workspace/db";
import { DomainError } from "./operations-rules";

type Readiness = Pick<MaterialRow, "received" | "damaged" | "missingItems" | "status" | "orderedDate" | "expectedDeliveryDate" | "actualDeliveryDate">;
const ordinaryStatuses = new Set(["Not Ordered", "Ordered", "In Transit", "Delayed"]);

export function materialFingerprint(record: MaterialRow, jobRevision: number) {
  // Stable field ordering; include the job revision so changed requirements also
  // invalidate an already-open confirmation form, even if its flags stayed false.
  return createHash("sha256").update(JSON.stringify([
    record.id, record.jobId, jobRevision, record.jobNumber, record.customer,
    record.city, record.flooringType, record.supplier, record.orderedDate,
    record.expectedDeliveryDate, record.actualDeliveryDate, record.received,
    record.damaged, record.missingItems, record.notes, record.status,
  ])).digest("hex");
}

export function assertMaterialSnapshot(record: MaterialRow | undefined, jobRevision: number, expectedFingerprint: string | null, expectedJobRevision?: number) {
  if (record ? expectedFingerprint !== materialFingerprint(record, jobRevision) : expectedFingerprint !== null || expectedJobRevision !== jobRevision)
    throw new DomainError(409, "This delivery or its job requirements changed after you opened it. Your edits have not been saved. Reload the current record and review your changes.");
}

export function resolveMaterialReadiness(current: Readiness | undefined, change: Partial<Readiness>) {
  const received = change.received ?? current?.received ?? false;
  const damaged = change.damaged ?? current?.damaged ?? false;
  const missingItems = change.missingItems ?? current?.missingItems ?? "";
  if (change.status === "Received" && !received && !(current?.status === "Received" && change.received === false))
    throw new DomainError(400, "Confirm actual receipt before marking materials received.");
  if (change.status === "Damaged" && !damaged && current?.status !== "Damaged")
    throw new DomainError(400, "Check Damage reported before marking materials damaged.");
  if (change.status === "Missing Items" && !missingItems.trim() && current?.status !== "Missing Items")
    throw new DomainError(400, "Describe missing items before selecting Missing Items.");
  const fallback = ordinaryStatuses.has(change.status ?? "") ? change.status!
    : ordinaryStatuses.has(current?.status ?? "") ? current!.status
      : (change.orderedDate ?? current?.orderedDate) ? "Ordered" : "Not Ordered";
  return { received, damaged, missingItems, status: damaged ? "Damaged" : missingItems.trim() ? "Missing Items" : received ? "Received" : fallback };
}

export function validateMaterialDates(value: Pick<Readiness, "orderedDate" | "expectedDeliveryDate" | "actualDeliveryDate">) {
  for (const date of [value.orderedDate, value.expectedDeliveryDate, value.actualDeliveryDate]) {
    if (date != null && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(`${date}T12:00:00Z`)) || new Date(`${date}T12:00:00Z`).toISOString().slice(0, 10) !== date))
      throw new DomainError(400, "Use a valid calendar date for each delivery date.");
  }
  if (value.orderedDate && value.expectedDeliveryDate && value.expectedDeliveryDate < value.orderedDate)
    throw new DomainError(400, "Expected delivery cannot be before the order date.");
  if (value.orderedDate && value.actualDeliveryDate && value.actualDeliveryDate < value.orderedDate)
    throw new DomainError(400, "Actual delivery cannot be before the order date.");
}
