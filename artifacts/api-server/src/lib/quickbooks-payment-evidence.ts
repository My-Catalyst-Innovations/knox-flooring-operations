import { z } from "zod";

export const quickBooksTransactionId = z.string().regex(/^\d{1,30}$/);
const references = z.array(z.object({ TxnType: z.string(), TxnId: z.string().optional() }));
const paymentSchema = z.object({
  Id: quickBooksTransactionId,
  status: z.string().optional(),
  TotalAmt: z.number(),
  UnappliedAmt: z.number().optional(),
  TxnDate: z.string().optional(),
  PaymentRefNum: z.string().optional(),
  Line: z.array(z.object({ Amount: z.number(), LinkedTxn: references.default([]) })).default([]),
});

export const invoiceReversalWarning = "QuickBooks reports a credit, refund, or reversal affecting this invoice. Review it in QuickBooks before changing the retained local amounts.";
export const invoiceDeletedWarning = "QuickBooks reports this invoice was deleted. Its local invoice and payment history were retained for accounting review.";
export const invoiceAllocationWarning = "The QuickBooks balance could not be reconciled to verified cash applied to this invoice. Local amounts were retained for accounting review.";
export const invoiceAmountWarning = "The QuickBooks total differs from the retained local invoice. Review its accounting terms before importing payment changes.";

export function isStaleQuickBooksInvoiceVersion(remote: unknown, synchronized: string) {
  const version = (value: unknown) => typeof value === "string" && /^\d{1,30}$/.test(value) ? BigInt(value) : null;
  const incoming = version(remote);
  const saved = version(synchronized);
  return incoming !== null && saved !== null && incoming < saved;
}

export function quickBooksCurrencyCents(value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  const cents = Math.round(value * 100);
  return Number.isSafeInteger(cents) && Math.abs(value - cents / 100) < 1e-8 ? cents : null;
}

export function quickBooksInvoicePaymentLinks(value: unknown) {
  const links = references.safeParse(value ?? []);
  if (!links.success) return null;
  const ids = new Set<string>();
  let reversal = false;
  for (const { TxnType, TxnId } of links.data) {
    if (TxnType === "CreditMemo" || TxnType === "RefundReceipt" || TxnType === "ChargeCredit") reversal = true;
    if (TxnType !== "Payment") continue;
    if (!TxnId || !quickBooksTransactionId.safeParse(TxnId).success) return null;
    ids.add(TxnId);
  }
  return { ids, reversal };
}

function paymentCalendarDate(date: string | undefined) {
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const day = new Date(date + "T00:00:00Z");
  return Number.isFinite(day.valueOf()) && day.toISOString().slice(0, 10) === date ? date : null;
}

type PaymentApplication = { id: string; amountCents: number; date: string | null; reference: string };
type CashEvidence =
  | { warning: string; paidAt?: never; paymentReference?: never; payments?: never }
  | { warning?: never; paidAt: string | null; paymentReference: string; payments: PaymentApplication[] };

export function quickBooksCashEvidence(invoiceId: string, expectedCents: number, candidates: ReadonlyMap<string, unknown>): CashEvidence {
  const payments: PaymentApplication[] = [];
  for (const [requestedId, candidate] of candidates) {
    const parsed = paymentSchema.safeParse(candidate);
    if (!parsed.success || parsed.data.Id !== requestedId) return { warning: invoiceAllocationWarning } as const;
    const payment = parsed.data;
    const total = quickBooksCurrencyCents(payment.TotalAmt);
    const unapplied = quickBooksCurrencyCents(payment.UnappliedAmt ?? 0);
    if (total === null || unapplied === null || unapplied > total || payment.status === "Deleted") {
      return { warning: invoiceAllocationWarning } as const;
    }
    // Credit can be applied on another line of the same Payment. Do not count
    // that allocation as cash, or infer how it was distributed among invoices.
    if (payment.Line.some(line => line.LinkedTxn.some(link => link.TxnType !== "Invoice"))) {
      return { warning: invoiceReversalWarning } as const;
    }
    let allocated = 0;
    let invoiceAllocation = 0;
    for (const line of payment.Line) {
      if (!line.LinkedTxn.length) continue;
      if (line.LinkedTxn.length !== 1 || !quickBooksTransactionId.safeParse(line.LinkedTxn[0].TxnId).success) {
        return { warning: invoiceAllocationWarning } as const;
      }
      const amount = quickBooksCurrencyCents(line.Amount);
      if (amount === null) return { warning: invoiceAllocationWarning } as const;
      allocated += amount;
      if (line.LinkedTxn[0].TxnId === invoiceId) invoiceAllocation += amount;
    }
    if (!Number.isSafeInteger(allocated) || allocated > total - unapplied) {
      return { warning: invoiceAllocationWarning } as const;
    }
    if (invoiceAllocation > 0) payments.push({
      id: payment.Id,
      amountCents: invoiceAllocation,
      date: paymentCalendarDate(payment.TxnDate),
      reference: (payment.PaymentRefNum ?? "").trim().slice(0, 100),
    });
  }
  if (payments.reduce((sum, payment) => sum + payment.amountCents, 0) !== expectedCents) {
    return { warning: invoiceAllocationWarning } as const;
  }
  payments.sort((a, b) => a.id.localeCompare(b.id));
  // A date with unknown ordering cannot supply a verified latest payment date.
  const days = payments.map(payment => payment.date);
  const paidAt = days.every(day => day !== null) ? days.sort().at(-1) ?? null : null;
  const latest = paidAt ? payments.filter(payment => payment.date === paidAt) : payments;
  const paymentReference = [...new Set(latest.map(payment => payment.reference).filter(Boolean))].join(", ").slice(0, 240);
  return { paidAt, paymentReference, payments };
}
