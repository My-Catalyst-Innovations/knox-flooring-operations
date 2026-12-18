import { cutoverHash } from "./cutover-hash";
import { DomainError } from "./operations-rules";

/** The complete persisted projection invalidates an edit after any source or financial
 * writer changes it, even when two writes share the same millisecond timestamp. */
export function invoiceEditVersion(invoice: object) {
  return cutoverHash(invoice);
}
export function assertInvoiceEditVersion(expected: unknown, invoice: object) {
  if (expected === undefined) return;
  if (typeof expected !== "string" || expected !== invoiceEditVersion(invoice))
    throw new DomainError(409, "This invoice changed since you opened it. Your changes were not saved. Refresh and review the saved invoice before trying again.");
}
export function assertInvoiceSourceFieldsReadOnly(input: unknown) {
  if (!input || typeof input !== "object") return;
  const fields = ["paidAmount", "creditedAmount", "refundedAmount", "balanceAmount", "subtotal", "taxableAmount", "total", "paidAt", "paymentReference", "editVersion", "accountingReviewWarning"];
  if (fields.some(field => Object.hasOwn(input, field)))
    throw new DomainError(400, "Recorded cash, credits, refunds and calculated invoice values are read-only. Refresh the accounting source instead of editing them here.");
}
export function assertSettledInvoiceTerms(current: { creditedAmount?: number; refundedAmount?: number }, changes: object) {
  if (((current.creditedAmount ?? 0) > 0 || (current.refundedAmount ?? 0) > 0) && Object.keys(changes).some(key => key !== "notes" && key !== "expectedEditVersion"))
    throw new DomainError(409, "This invoice has a confirmed credit or refund. Its financial terms are retained for accounting review; you can still edit Notes.");
}
