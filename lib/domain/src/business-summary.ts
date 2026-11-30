/** Calendar-only values are business dates, not midnight-UTC timestamps. */
export function easternBusinessDate(date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

export function formatBusinessDate(value: string, month: "short" | "long" = "short"): string {
  if (!value) return "—";
  const calendarOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const date = new Date(calendarOnly ? `${value}T00:00:00Z` : value);
  if (!Number.isFinite(date.getTime()) || (calendarOnly && date.toISOString().slice(0, 10) !== value)) return value;
  return date.toLocaleDateString("en-US", { timeZone: calendarOnly ? "UTC" : "America/New_York", month, day: "numeric", year: "numeric" });
}

export function isActiveJob(job: { status: string }): boolean {
  return !["Completed", "Invoiced", "Paid", "Cancelled"].includes(job.status);
}

type InvoiceSummaryFields = { status: string; total: number; dueDate?: string | null; balanceAmount?: number | null; depositAmount?: number | null; paidAmount?: number | null; refundedAmount?: number | null };
export function remainingInvoiceBalance(invoice: InvoiceSummaryFields): number {
  return Math.max(0, Number.isFinite(invoice.balanceAmount) ? invoice.balanceAmount! : invoice.total - (invoice.depositAmount ?? 0) - (invoice.paidAmount ?? 0));
}
export function isOverdueInvoice(invoice: InvoiceSummaryFields, today = easternBusinessDate()): boolean {
  return ["Sent", "Partial", "Overdue"].includes(invoice.status) && remainingInvoiceBalance(invoice) > 0 && Boolean(invoice.dueDate && invoice.dueDate < today);
}
/** A manual deposit/credit reduces the balance; it is not evidence of collected cash. */
export function recordedInvoicePayments(invoice: InvoiceSummaryFields): number {
  return ["Draft", "Voided"].includes(invoice.status) ? 0 : Math.max(0, (invoice.paidAmount ?? 0) - (invoice.refundedAmount ?? 0));
}

type MaterialRisk = { id: string; jobId?: string | null; status?: string; received?: boolean; damaged?: boolean; missingItems?: string | null; expectedDeliveryDate?: string | null };
export function isMaterialException(material: Omit<MaterialRisk, "id">, today = easternBusinessDate()): boolean {
  return ["Delayed", "Damaged", "Missing Items", "Backordered"].includes(material.status ?? "") || Boolean(material.damaged || material.missingItems?.trim() || (!material.received && material.expectedDeliveryDate && material.expectedDeliveryDate <= today));
}
/** Count affected jobs once, including job-only risks without delivery rows. */
export function materialExceptionCount(jobs: readonly { id: string; status: string; materialStatus: string }[], materials: readonly MaterialRisk[], today = easternBusinessDate()): number {
  const active = new Set(jobs.filter(isActiveJob).map(job => job.id));
  const keys = new Set(jobs.filter(job => isActiveJob(job) && isMaterialException({ status: job.materialStatus }, today)).map(job => `job:${job.id}`));
  for (const material of materials) {
    if (material.jobId && !active.has(material.jobId)) continue;
    if (isMaterialException(material, today)) keys.add(material.jobId ? `job:${material.jobId}` : `material:${material.id}`);
  }
  return keys.size;
}
