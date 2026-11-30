import type { InvoiceStatus } from "@/lib/types";
import { recordedInvoicePayments, isOverdueInvoice, easternBusinessDate } from "@workspace/domain";

type InvoiceBalanceFields = {
  total: number;
  depositAmount?: number;
  paidAmount?: number;
  balanceAmount?: number;
};

export function invoiceBalance(invoice: InvoiceBalanceFields): number {
  if (Number.isFinite(invoice.balanceAmount)) {
    return Math.max(0, invoice.balanceAmount ?? 0);
  }
  return Math.max(
    0,
    invoice.total - (invoice.depositAmount ?? 0) - (invoice.paidAmount ?? 0),
  );
}

export const INVOICE_STATUSES: InvoiceStatus[] = [
  "Draft",
  "Sent",
  "Partial",
  "Paid",
  "Overdue",
  "Credited",
  "Refunded",
  "Voided",
];

export function invoiceStatusVariant(
  status: InvoiceStatus,
): "default" | "secondary" | "destructive" | "outline" {
  switch (status) {
    case "Paid":
      return "secondary";
    case "Partial":
    case "Credited":
    case "Refunded":
      return "secondary";
    case "Sent":
      return "default";
    case "Overdue":
      return "destructive";
    default:
      return "outline";
  }
}

/** Outstanding = billed but not fully paid (Sent + Partial + Overdue). */
export const OUTSTANDING_STATUSES: InvoiceStatus[] = ["Sent", "Partial", "Overdue"];

/** Due-date badges and filters are computed without rewriting accounting history. */
export function invoiceDueStatus(invoice: InvoiceBalanceFields & { status: InvoiceStatus; dueDate?: string }, today = easternBusinessDate()): InvoiceStatus {
  if (isOverdueInvoice(invoice, today)) return "Overdue";
  if (invoice.status === "Overdue") return (invoice.paidAmount ?? 0) > 0 ? "Partial" : "Sent";
  return invoice.status;
}

export function invoiceCollectionSummary(invoices: readonly (InvoiceBalanceFields & { status: string; refundedAmount?: number })[]): string {
  const issued = invoices.filter(invoice => !["Draft", "Voided"].includes(invoice.status));
  if (!issued.length) return invoices.some(invoice => invoice.status === "Draft") ? "Draft only — not yet invoiced" : "No issued invoices";
  const outstanding = issued.reduce((sum, invoice) => sum + invoiceBalance(invoice), 0);
  if (outstanding > 0) return `${outstanding.toLocaleString("en-US", { style: "currency", currency: "USD" })} outstanding`;
  return issued.every(invoice => invoice.status === "Paid" && recordedInvoicePayments(invoice) >= invoice.total) ? "Paid in full" : "No outstanding balance";
}
