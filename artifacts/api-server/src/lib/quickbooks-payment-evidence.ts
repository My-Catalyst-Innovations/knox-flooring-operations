import { z } from "zod";

export const quickBooksTransactionId = z.string().regex(/^\d{1,30}$/);
const reference = z.object({ value: z.string().min(1) });
const links = z.array(z.object({ TxnType: z.string(), TxnId: quickBooksTransactionId }));
const transaction = z.object({
  Id: quickBooksTransactionId,
  status: z.string().optional(),
  CustomerRef: reference,
  CurrencyRef: reference.optional(),
  TotalAmt: z.number(),
  TxnDate: z.string().optional(),
});
const paymentSchema = transaction.extend({
  UnappliedAmt: z.number().optional(), PaymentRefNum: z.string().optional(),
  Line: z.array(z.object({ Amount: z.number(), LinkedTxn: links.default([]) })).default([]),
});
const creditSchema = transaction.extend({ Balance: z.number().optional(), DocNumber: z.string().optional() });

export const invoiceReversalWarning = "QuickBooks reports a refund or another allocation that cannot be assigned safely to this invoice. The last confirmed cash and credit amounts were retained for accounting review.";
export const invoiceRefundSourceWarning = "A reviewed QuickBooks refund changed or was removed. Its last confirmed refund amount and history were retained. Refresh the source and review its local invoice association.";
export const invoiceDeletedWarning = "QuickBooks reports this invoice was deleted. Its local invoice and settlement history were retained for accounting review.";
export const invoiceAllocationWarning = "The QuickBooks balance could not be reconciled to verified cash and credits applied to this invoice. The last confirmed amounts were retained for accounting review.";
export const invoiceAmountWarning = "The QuickBooks total differs from the retained local invoice. Review its accounting terms before importing settlement changes.";
export const invoiceCurrencyWarning = "The currency of the QuickBooks invoice and its settlement records could not be verified. The last confirmed amounts were retained for accounting review.";
export function invoiceAccountingReviewWarning(value: unknown) {
  if (typeof value !== "string" || !value.trim()) return null;
  return [invoiceReversalWarning, invoiceRefundSourceWarning, invoiceDeletedWarning, invoiceAllocationWarning, invoiceAmountWarning, invoiceCurrencyWarning].includes(value)
    ? value : "An accounting update needs review in QuickBooks settings. The saved invoice and confirmed settlement amounts were retained.";
}

export function quickBooksCurrencyCents(value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  const cents = Math.round(value * 100);
  return Number.isSafeInteger(cents) && Math.abs(value - cents / 100) < 1e-8 ? cents : null;
}
/** Existing invoice money is PostgreSQL REAL. Accept only its exact known-cent
 * float32 representation; provider numbers still use the strict parser above. */
export function quickBooksStoredCurrencyCents(value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  const cents = Math.round(value * 100);
  return Number.isSafeInteger(cents) && (value === cents / 100 || value === Math.fround(cents / 100)) ? cents : null;
}
export function isStaleQuickBooksInvoiceVersion(remote: unknown, synchronized: string) {
  const version = (value: unknown) => typeof value === "string" && /^\d{1,30}$/.test(value) ? BigInt(value) : null;
  const incoming = version(remote), saved = version(synchronized);
  return incoming !== null && saved !== null && incoming < saved;
}
export function quickBooksInvoicePaymentLinks(value: unknown) {
  const parsed = links.safeParse(value ?? []);
  if (!parsed.success) return null;
  const ids = new Set<string>();
  let reversal = false;
  for (const link of parsed.data) {
    if (link.TxnType === "Payment") ids.add(link.TxnId);
    else reversal = true;
  }
  return { ids, reversal };
}
export function quickBooksSingleCurrency(preferences: unknown, invoiceCurrency?: string) {
  const parsed = z.object({ CurrencyPrefs: z.object({ MultiCurrencyEnabled: z.literal(false), HomeCurrency: reference.optional() }) }).safeParse(preferences);
  if (!parsed.success) return null;
  const home = parsed.data.CurrencyPrefs.HomeCurrency?.value;
  if (home && invoiceCurrency && home !== invoiceCurrency) return null;
  const currency = home ?? invoiceCurrency;
  return currency && /^[A-Z]{3}$/.test(currency) ? currency : null;
}
export function hasConcurrentQuickBooksInvoiceChanges(local: string, synchronized: string | null, incoming: unknown) {
  if (!synchronized) return false;
  const saved = Date.parse(synchronized), edited = Date.parse(local), changed = typeof incoming === "string" ? Date.parse(incoming) : NaN;
  // Once local edits are newer than synchronization, an absent/invalid provider timestamp
  // cannot prove it is safe to replace the financial projection.
  return !Number.isFinite(saved) || !Number.isFinite(edited) || edited > saved && (!Number.isFinite(changed) || changed > saved);
}
function calendarDate(date: string | undefined) {
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const day = new Date(date + "T00:00:00Z");
  return Number.isFinite(day.valueOf()) && day.toISOString().slice(0, 10) === date ? date : null;
}
export type InvoiceSettlement = {
  id: string; amountCents: number; date: string | null; reference: string;
  kind: "cash" | "credit"; paymentId: string; currency: string;
};
type SettlementResult = { warning: string; settlements?: never; cashCents?: never; creditCents?: never; paidAt?: never; paymentReference?: never; currency?: never }
  | { warning?: never; settlements: InvoiceSettlement[]; cashCents: number; creditCents: number; paidAt: string | null; paymentReference: string; currency: string };

/** A balance delta is never cash evidence. Payment owns the invoice/credit allocation.
 * RefundReceipt has no ordinary invoice allocation in the supported linked-transaction protocol.
 * Ambiguous reimbursements/refunds/mixed multi-invoice credits remain held, without guessing.
 */
export function quickBooksSettlementEvidence(input: {
  invoice: unknown; payments: ReadonlyMap<string, unknown>; credits: ReadonlyMap<string, unknown>;
  singleCurrency?: string | null;
  expectedCurrency?: string;
}): SettlementResult {
  const invoice = transaction.extend({ Balance: z.number(), Deposit: z.number().optional(), LinkedTxn: links.default([]) }).safeParse(input.invoice);
  if (!invoice.success || invoice.data.status === "Deleted") return { warning: invoiceAllocationWarning };
  const source = invoice.data, total = quickBooksCurrencyCents(source.TotalAmt), balance = quickBooksCurrencyCents(source.Balance), deposit = quickBooksCurrencyCents(source.Deposit ?? 0);
  if (total === null || balance === null || deposit === null || balance + deposit > total) return { warning: invoiceAllocationWarning };
  const currency = source.CurrencyRef?.value ?? input.singleCurrency;
  if (!currency || !/^[A-Z]{3}$/.test(currency)) return { warning: invoiceCurrencyWarning };
  if (input.expectedCurrency && currency !== input.expectedCurrency) return { warning: invoiceCurrencyWarning };
  const sameParty = (candidate: z.infer<typeof transaction>) => candidate.CustomerRef.value === source.CustomerRef.value;
  const sameCurrency = (candidate: z.infer<typeof transaction>) => (candidate.CurrencyRef?.value ?? input.singleCurrency) === currency;
  const linked = quickBooksInvoicePaymentLinks(source.LinkedTxn);
  if (!linked || linked.reversal) return { warning: invoiceReversalWarning };
  const settlements: InvoiceSettlement[] = [];
  const usedCredits = new Map<string, number>();
  let cashCents = 0, creditCents = 0;
  for (const id of linked.ids) {
    const parsed = paymentSchema.safeParse(input.payments.get(id));
    if (!parsed.success || parsed.data.Id !== id || !sameParty(parsed.data) || parsed.data.status === "Deleted") return { warning: invoiceAllocationWarning };
    const payment = parsed.data;
    if (!sameCurrency(payment)) return { warning: invoiceCurrencyWarning };
    const amount = quickBooksCurrencyCents(payment.TotalAmt), unapplied = quickBooksCurrencyCents(payment.UnappliedAmt ?? 0);
    if (amount === null || unapplied === null || unapplied > amount) return { warning: invoiceAllocationWarning };
    const invoiceLines: Array<{ id: string; cents: number }> = [], creditLines: Array<{ id: string; cents: number }> = [];
    for (const line of payment.Line) {
      const cents = quickBooksCurrencyCents(line.Amount);
      if (cents === null || line.LinkedTxn.length !== 1) return { warning: invoiceAllocationWarning };
      const link = line.LinkedTxn[0];
      if (link.TxnType === "Invoice") invoiceLines.push({ id: link.TxnId, cents });
      else if (link.TxnType === "CreditMemo") creditLines.push({ id: link.TxnId, cents });
      else return { warning: invoiceReversalWarning };
    }
    if (!invoiceLines.some(line => line.id === source.Id)) return { warning: invoiceAllocationWarning };
    const allocated = invoiceLines.reduce((sum, line) => sum + line.cents, 0), credits = creditLines.reduce((sum, line) => sum + line.cents, 0);
    if (!Number.isSafeInteger(allocated) || !Number.isSafeInteger(credits) || allocated !== amount - unapplied + credits) return { warning: invoiceAllocationWarning };
    // A mixed payment covering several invoices doesn't identify which invoice received each credit.
    if (credits && new Set(invoiceLines.map(line => line.id)).size !== 1) return { warning: invoiceReversalWarning };
    const invoiceApplied = invoiceLines.filter(line => line.id === source.Id).reduce((sum, line) => sum + line.cents, 0);
    const cash = invoiceApplied - credits;
    if (cash < 0) return { warning: invoiceAllocationWarning };
    cashCents += cash;
    if (cash) settlements.push({ id, paymentId: id, kind: "cash", amountCents: cash, date: calendarDate(payment.TxnDate), reference: (payment.PaymentRefNum ?? "").trim().slice(0, 100), currency });
    for (const line of creditLines) {
      const parsedCredit = creditSchema.safeParse(input.credits.get(line.id));
      if (!parsedCredit.success || parsedCredit.data.Id !== line.id || !sameParty(parsedCredit.data) || parsedCredit.data.status === "Deleted") return { warning: invoiceAllocationWarning };
      const credit = parsedCredit.data;
      if (!sameCurrency(credit)) return { warning: invoiceCurrencyWarning };
      const creditTotal = quickBooksCurrencyCents(credit.TotalAmt), creditBalance = quickBooksCurrencyCents(credit.Balance ?? 0);
      const used = (usedCredits.get(line.id) ?? 0) + line.cents;
      if (creditTotal === null || creditBalance === null || creditBalance > creditTotal || used > creditTotal) return { warning: invoiceAllocationWarning };
      usedCredits.set(line.id, used); creditCents += line.cents;
      settlements.push({ id: line.id, paymentId: id, kind: "credit", amountCents: line.cents, date: calendarDate(payment.TxnDate), reference: (credit.DocNumber ?? "").trim().slice(0, 100), currency });
    }
  }
  if (!Number.isSafeInteger(cashCents + creditCents) || cashCents + creditCents !== total - balance - deposit) return { warning: invoiceAllocationWarning };
  settlements.sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id) || a.paymentId.localeCompare(b.paymentId));
  const cash = settlements.filter(row => row.kind === "cash"), days = cash.map(row => row.date);
  const paidAt = days.length && days.every(day => day !== null) ? days.sort().at(-1)! : null;
  const latest = paidAt ? cash.filter(row => row.date === paidAt) : cash;
  const paymentReference = [...new Set(latest.map(row => row.reference).filter(Boolean))].join(", ").slice(0, 240);
  return { settlements, cashCents, creditCents, paidAt, paymentReference, currency };
}
