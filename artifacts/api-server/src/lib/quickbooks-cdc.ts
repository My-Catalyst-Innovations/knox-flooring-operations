import { z } from "zod";

const id = z.string().regex(/^\d{1,30}$/);
const payment = z.object({
  Id: id.optional(),
  status: z.string().optional(),
  Line: z.array(z.object({
    LinkedTxn: z.array(z.object({ TxnType: z.string(), TxnId: z.string() })).default([]),
  }).passthrough()).default([]),
}).passthrough();
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const cdc = z.object({
  CDCResponse: z.array(z.object({
    QueryResponse: z.array(z.object({
      Invoice: z.array(z.object({ Id: id, status: z.string().optional() })).default([]),
      Payment: z.array(payment.extend({ Id: id })).default([]),
      startPosition: count.refine(value => value >= 1).optional(), maxResults: count.optional(), totalCount: count.optional(),
    }).strict()).min(1), size: count.optional(),
  }).strict()).min(1), time: z.string().datetime({ offset: true }).optional(),
}).strict();

export function quickBooksPaymentInvoiceIds(value: unknown) {
  if (value == null) return [];
  const { status, Line } = payment.parse(value);
  if (status === "Deleted") return [];
  return [...new Set(Line.flatMap((line) => line.LinkedTxn.flatMap((link) =>
    link.TxnType === "Invoice" && id.safeParse(link.TxnId).success ? [link.TxnId] : [],
  )))];
}

export function quickBooksCdcInvoiceChanges(value: unknown) {
  const invoiceIds = new Set<string>();
  const deletedInvoiceIds = new Set<string>(), deletedPaymentIds = new Set<string>();
  const changedPaymentIds = new Set<string>();
  const payments = new Map<string, Map<string, unknown>>();
  const parsed = cdc.safeParse(value);
  if (!parsed.success) throw new Error("QuickBooks did not return a complete invoice/payment change response. Its earlier checkpoint was retained.");
  const totalRows = parsed.data.CDCResponse.reduce((sum, response) => sum + response.QueryResponse.reduce((n, query) => n + query.Invoice.length + query.Payment.length, 0), 0);
  let changeCount = 0;
  for (const response of parsed.data.CDCResponse) {
    const responseCount = response.QueryResponse.reduce((sum, query) => sum + query.Invoice.length + query.Payment.length, 0);
    if (response.size !== undefined && response.size !== responseCount) throw new Error("QuickBooks returned an incomplete invoice/payment response size. Its earlier checkpoint was retained.");
    for (const query of response.QueryResponse) {
      const returned = query.Invoice.length + query.Payment.length;
      // Match the official CDC example's aggregate totalCount or an exact query total.
      if (query.startPosition !== undefined && query.startPosition !== 1 || query.maxResults !== undefined && query.maxResults !== returned
        || query.totalCount !== undefined && query.totalCount !== returned && query.totalCount !== totalRows)
        throw new Error("QuickBooks returned a partial invoice/payment change window. Its earlier checkpoint was retained.");
      changeCount += returned;
      for (const invoice of query.Invoice) {
        (invoice.status === "Deleted" ? deletedInvoiceIds : invoiceIds).add(invoice.Id);
      }
      for (const payment of query.Payment) {
        if (payment.status === "Deleted") {
          if (!payment.Id) throw new Error("A deleted QuickBooks payment has no identity. Retain the previous sync checkpoint.");
          deletedPaymentIds.add(payment.Id);
          continue;
        }
        if (payment.Id) changedPaymentIds.add(payment.Id);
        for (const invoiceId of quickBooksPaymentInvoiceIds(payment)) {
          invoiceIds.add(invoiceId);
          if (payment.Id) {
            const rows = payments.get(invoiceId) ?? new Map<string, unknown>();
            rows.set(payment.Id, payment); payments.set(invoiceId, rows);
          }
        }
      }
    }
  }
  if (changeCount >= 1000) throw new Error("QuickBooks returned its change limit. Review the missing sync window before advancing it.");
  for (const invoiceId of deletedInvoiceIds) invoiceIds.delete(invoiceId);
  return { invoiceIds, deletedInvoiceIds, deletedPaymentIds, changedPaymentIds, payments };
}
export function quickBooksCdcInvoiceIds(value: unknown) { return quickBooksCdcInvoiceChanges(value).invoiceIds; }
