type InvoiceStatusSource = {
  status: string;
  total?: number;
  balanceAmount?: number;
  paidAmount?: number;
  depositAmount?: number;
  creditedAmount?: number;
  refundedAmount?: number;
};
export type PortalInvoiceStatusInput = {
  invoices: readonly InvoiceStatusSource[];
  outstanding: number | null | undefined;
  historyUnreconciled?: boolean;
  allowFullPaymentLabel?: boolean;
};
type Kind = "none" | "draft" | "void" | "unreconciled" | "outstanding" | "settled" | "paid";
export type PortalInvoiceStatus = { kind: Kind; label: string; active: boolean; highlight: boolean };
const status = (kind: Kind, label: string, active = false): PortalInvoiceStatus => ({kind, label, active, highlight: kind === "outstanding"});
/** Describe the evidence already supplied by the caller; never recompute a balance. */
export function portalInvoiceStatus(input: PortalInvoiceStatusInput): PortalInvoiceStatus {
  if (input.historyUnreconciled) return status("unreconciled", "Unreconciled", input.invoices.some(invoice => invoice.status !== "Draft" && invoice.status !== "Voided"));
  if (!input.invoices.length) return status("none", "No invoices yet");
  const issued = input.invoices.filter(invoice => invoice.status !== "Draft" && invoice.status !== "Voided");
  const hasDraft = input.invoices.some(invoice => invoice.status === "Draft");
  if (!issued.length) return hasDraft ? status("draft", "Not yet invoiced") : status("void", "No active invoices");
  if (typeof input.outstanding !== "number" || !Number.isFinite(input.outstanding) || input.outstanding < 0) return status("unreconciled", "Unreconciled", true);
  if (input.outstanding > 0) return status("outstanding", "Outstanding", true);
  const paidByRecordedCash = issued.every(invoice =>
    invoice.status === "Paid" && typeof invoice.total === "number" && Number.isFinite(invoice.total) && invoice.total > 0 &&
    invoice.balanceAmount === 0 && Number.isFinite(invoice.paidAmount ?? 0) && Number.isFinite(invoice.depositAmount ?? 0) &&
    (invoice.paidAmount ?? 0) >= 0 && (invoice.depositAmount ?? 0) >= 0 &&
    (invoice.paidAmount ?? 0) + (invoice.depositAmount ?? 0) >= invoice.total &&
    (invoice.creditedAmount ?? 0) === 0 && (invoice.refundedAmount ?? 0) === 0);
  if (input.allowFullPaymentLabel !== false && !hasDraft && paidByRecordedCash) return status("paid", "Paid in full", true);
  return status("settled", "No balance due on issued invoices", true);
}
