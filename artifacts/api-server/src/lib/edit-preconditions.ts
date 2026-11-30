import { z } from "zod";
import { DomainError } from "./operations-rules";

// Explicit HTTP-edit preconditions. Internal workflow helpers may deliberately
// lock and derive their own version; an interactive PATCH may never omit it.
export function requireEditRevision(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1)
    throw new DomainError(428, "This edit needs the version you opened. Reload the record and review your draft before saving.");
  return value as number;
}

export function requireEditTimestamp(value: unknown): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value)))
    throw new DomainError(428, "This edit needs the version you opened. Reload the invoice and review your draft before saving.");
  return value;
}

export function assertEditTimestamp(actual: string, expected: string) {
  if (actual !== expected)
    throw new DomainError(409, "This invoice changed after you opened it. Your draft was not saved. Reload and review the newer invoice before trying again.");
}

export function nextEditTimestamp(previous: string, now = Date.now()): string {
  // Even two serialized edits in one millisecond must get distinct tokens.
  return new Date(Math.max(now, Date.parse(previous) + 1)).toISOString();
}

const optionalEmail = z.union([z.literal(""), z.string().email()]);
export function assertJobFields(data: Record<string, unknown>) {
  if ("customerName" in data && (typeof data.customerName !== "string" || !data.customerName.trim()))
    throw new DomainError(400, "Enter a customer name.");
  if ("email" in data && !optionalEmail.safeParse(data.email).success)
    throw new DomainError(400, "Enter a valid customer email address, or leave it blank.");
  for (const field of ["squareFootage", "estRevenue", "laborEstimate", "materialEstimate", "estLaborHours", "actualRevenue", "actualLaborCost", "actualMaterialCost", "actualAddOnCost"]) {
    if (field in data && (typeof data[field] !== "number" || !Number.isFinite(data[field]) || Number(data[field]) < 0))
      throw new DomainError(400, `${field} must be a finite, non-negative number.`);
  }
  // Profit and margin can legitimately be negative; do not clamp them.
}
