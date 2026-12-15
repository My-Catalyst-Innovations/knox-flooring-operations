import { z } from "zod";
import { cutoverHash } from "./cutover-hash";
import { DomainError } from "./operations-rules";
import { quickBooksCurrencyCents, quickBooksTransactionId } from "./quickbooks-payment-evidence";

export const settlementEntity = z.enum(["RefundReceipt", "CreditMemo"]);
export type SettlementEntity = z.infer<typeof settlementEntity>;
const ref = z.object({ value: quickBooksTransactionId });
const date = (value: string | undefined) => { if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null; const day = new Date(value + "T00:00:00Z"); return Number.isFinite(day.valueOf()) && day.toISOString().slice(0, 10) === value ? value : null; };
const schema = z.object({
  Id: quickBooksTransactionId, SyncToken: quickBooksTransactionId, CustomerRef: ref.optional(),
  CurrencyRef: z.object({ value: z.string().regex(/^[A-Z]{3}$/) }).optional(),
  TotalAmt: z.number(), TxnDate: z.string().optional(), DocNumber: z.string().max(100).optional(), PaymentRefNum: z.string().max(100).optional(),
  DepositToAccountRef: ref.optional(), Balance: z.number().optional(), RemainingCredit: z.number().optional(),
  PrivateNote: z.string().max(4000).optional(),
  MetaData: z.object({ LastUpdatedTime: z.string().datetime({ offset: true }).optional() }).optional(),
  Line: z.array(z.object({ Id: z.string().max(30).optional(), Amount: z.number().optional(), DetailType: z.string().max(80).optional(), SalesItemLineDetail: z.object({ ItemRef: ref.optional(), Qty: z.number().finite().optional() }).optional() })).max(1000).optional(),
});
export type SettlementProjection = {
  entityType: SettlementEntity; providerId: string; syncToken: string | null; sourceModifiedAt: string | null;
  customerId: string | null; currency: string | null; totalCents: number; transactionDate: string | null;
  reference: string; status: "recorded" | "zero" | "voided" | "deleted" | "needs_review";
  accountId: string | null; remainingCreditCents: number | null; lines: { id: string | null; detailType: string | null; amountCents: number; itemId: string | null; quantity: number | null }[];
  currencyEvidence: { basis: "explicit_transaction" | "verified_single_currency_company" | "unverified"; multiCurrencyEnabled?: false; homeCurrency?: string | null; customerCurrency?: string | null };
};
export function settlementProjection(type: SettlementEntity, id: string, input: unknown, singleCurrency?: string | null, currencyProof?: { multiCurrencyEnabled: false; homeCurrency: string | null; customerCurrency: string | null }): SettlementProjection {
  const parsed = schema.safeParse(input);
  if (!parsed.success || parsed.data.Id !== id) throw new DomainError(409, "QuickBooks did not return the requested refund or credit. The saved evidence was retained.");
  const value = parsed.data, cents = quickBooksCurrencyCents(value.TotalAmt);
  const signedCents = (amount: number) => { const cents = quickBooksCurrencyCents(Math.abs(amount)); return cents === null ? null : Math.sign(amount) * cents; };
  const lines = (value.Line ?? []).map(row => ({ id: row.Id ?? null, detailType: row.DetailType ?? null, amountCents: row.Amount === undefined && ["DescriptionOnly", "DescriptionOnlyLineDetail"].includes(row.DetailType ?? "") ? 0 : signedCents(row.Amount ?? NaN), itemId: row.SalesItemLineDetail?.ItemRef?.value ?? null, quantity: row.SalesItemLineDetail?.Qty ?? null }));
  if (cents === null || lines.some(row => row.amountCents === null)) throw new DomainError(409, "The accounting source contains an unsupported amount. Review its exact currency and cents in QuickBooks.");
  const currency = value.CurrencyRef?.value ?? singleCurrency ?? null;
  const customerId = value.CustomerRef?.value ?? null, transactionDate = date(value.TxnDate);
  const voided = cents === 0 && /^Voided\b/i.test(value.PrivateNote ?? "");
  const accountId = value.DepositToAccountRef?.value ?? null;
  return { entityType: type, providerId: id, syncToken: value.SyncToken, sourceModifiedAt: value.MetaData?.LastUpdatedTime ?? null, customerId,
    currency, totalCents: cents, transactionDate, reference: value.DocNumber ?? value.PaymentRefNum ?? "",
    status: voided ? "voided" : !customerId || !currency || !transactionDate || type === "RefundReceipt" && (!accountId || !lines.length) ? "needs_review" : cents ? "recorded" : "zero",
    accountId,
    currencyEvidence: value.CurrencyRef?.value ? { basis: "explicit_transaction" } : singleCurrency && currencyProof ? { basis: "verified_single_currency_company", ...currencyProof } : { basis: "unverified" },
    remainingCreditCents: type === "CreditMemo" ? quickBooksCurrencyCents(value.RemainingCredit) : null,
    lines: lines as SettlementProjection["lines"] };
}
export function settlementFingerprint(value: SettlementProjection) { return cutoverHash(value); }
export function latestRefundReviews<T extends { sourceId: string; invoiceId: string; sourceRevision: number; decision: string; amountCents: number }>(rows: T[]) {
  const latest = new Map<string, T>();
  for (const row of rows) { const key = row.sourceId + ":" + row.invoiceId, prior = latest.get(key); if (!prior || row.sourceRevision > prior.sourceRevision) latest.set(key, row); }
  return [...latest.values()];
}
export function assertRefundCapacity(input: { sourceTotalCents: number; invoiceGrossCashCents: number; amountCents: number; otherSourceCents: number; otherInvoiceCents: number; decision: "associate" | "revoke" }) {
  if (Object.entries(input).some(([key, value]) => key !== "decision" && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0))) throw new DomainError(409, "The saved refund capacity could not be verified in exact cents.");
  if (input.decision === "revoke") { if (input.amountCents !== 0) throw new DomainError(400, "Removing an association must record zero cents."); return; }
  if (input.amountCents <= 0 || input.otherSourceCents + input.amountCents > input.sourceTotalCents) throw new DomainError(409, "This amount exceeds the refund available after the other saved associations. Refresh the source and review again.");
  if (input.otherInvoiceCents + input.amountCents > input.invoiceGrossCashCents) throw new DomainError(409, "This refund exceeds the cash and deposit recorded for this invoice. Leave the unmatched amount unallocated for accounting review.");
}
export function quickBooksSettlementCdcChanges(input: unknown) {
  // Intuit documents blank QueryResponse:{} and these metadata fields. Unknown
  // envelope keys (including Fault/Warnings or another entity) must never become
  // an empty successful window through Zod's default unknown-key stripping.
  const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
  const item = z.object({ Id: quickBooksTransactionId, status: z.string().optional() });
  const query = z.object({ RefundReceipt: z.array(item).default([]), CreditMemo: z.array(item).default([]),
    startPosition: count.refine(value => value >= 1).optional(), maxResults: count.optional(), totalCount: count.optional() }).strict();
  const parsed = z.object({ CDCResponse: z.array(z.object({ QueryResponse: z.array(query).min(1), size: count.optional() }).strict()).min(1),
    time: z.string().datetime({ offset: true }).optional() }).strict().safeParse(input);
  if (!parsed.success) throw new DomainError(409, "QuickBooks did not return a complete refund/credit change response. Its earlier checkpoint was retained.");
  const rows = parsed.data.CDCResponse.flatMap(response => response.QueryResponse.flatMap(query => [
    ...query.RefundReceipt.map(row => ({ entityType: "RefundReceipt" as const, id: row.Id, deleted: row.status === "Deleted" })),
    ...query.CreditMemo.map(row => ({ entityType: "CreditMemo" as const, id: row.Id, deleted: row.status === "Deleted" })),
  ]));
  if (rows.length >= 1000) throw new DomainError(409, "QuickBooks reached its refund/credit change limit. The checkpoint was retained; review the missing source window.");
  for (const response of parsed.data.CDCResponse) {
    const responseCount = response.QueryResponse.reduce((sum, query) => sum + query.RefundReceipt.length + query.CreditMemo.length, 0);
    if (response.size !== undefined && response.size !== responseCount) throw new DomainError(409, "QuickBooks returned an incomplete refund/credit response size. Its earlier checkpoint was retained.");
    for (const query of response.QueryResponse) {
      const returned = query.RefundReceipt.length + query.CreditMemo.length;
      // The official mixed-entity CDC example places the aggregate totalCount on
      // its last query. Accept that exact total or the exact per-query total.
      if (query.startPosition !== undefined && query.startPosition !== 1 || query.maxResults !== undefined && query.maxResults !== returned
        || query.totalCount !== undefined && query.totalCount !== returned && query.totalCount !== rows.length)
        throw new DomainError(409, "QuickBooks returned a partial refund/credit change window. Its earlier checkpoint was retained.");
    }
  }
  return rows;
}
