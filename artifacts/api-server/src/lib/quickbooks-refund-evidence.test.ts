import { expect, it } from "vitest";
import { assertRefundCapacity, latestRefundReviews, quickBooksSettlementCdcChanges, settlementFingerprint, settlementProjection } from "./quickbooks-refund-evidence";
const receipt = { Id: "9001", SyncToken: "0", CustomerRef: { value: "9101" }, CurrencyRef: { value: "USD" }, TotalAmt: 50, TxnDate: "2026-12-15", DocNumber: "FICTIONAL-REFUND", DepositToAccountRef: { value: "35" }, Line: [{ Id: "1", Amount: 50, SalesItemLineDetail: { ItemRef: { value: "7" }, Qty: 1 } }] };
it("records the actual refund source without inventing an invoice association or bank-clearance proof", () => {
  const source = settlementProjection("RefundReceipt", "9001", { ...receipt, InvoiceRef: { value: "8801" }, CreditCardPayment: { secret: "never-copy" } });
  expect(source).toMatchObject({ totalCents: 5000, customerId: "9101", currency: "USD", status: "recorded", accountId: "35" });
  expect(JSON.stringify(source)).not.toMatch(/8801|secret|bankCleared|CreditCardPayment/);
});
it.each([50.001, -50, Infinity, NaN])("holds unsupported refund amount %s", amount => expect(() => settlementProjection("RefundReceipt", "9001", { ...receipt, TotalAmt: amount })).toThrow());
it("holds missing customer/currency and invalid dates without defaulting USD", () => {
  expect(settlementProjection("RefundReceipt", "9001", { ...receipt, CustomerRef: undefined, CurrencyRef: undefined, TxnDate: "2026-99-99" })).toMatchObject({ status: "needs_review", currency: null, customerId: null, transactionDate: null });
});
it("retains credit as credit, supports documented discount lines, and fingerprints selected evidence deterministically", () => {
  const value = { ...receipt, TotalAmt: 45, RemainingCredit: 45, Line: [...receipt.Line, { Id: "2", Amount: -5 }] };
  const credit = settlementProjection("CreditMemo", "9001", value);
  expect(credit.remainingCreditCents).toBe(4500); expect(credit.lines[1].amountCents).toBe(-500);
  expect(settlementFingerprint(credit)).toBe(settlementFingerprint(settlementProjection("CreditMemo", "9001", { ...value, PrivateNote: "Private text is not retained" })));
});
it("selects each source/invoice's last immutable decision and keeps different sources separate", () => {
  const rows = [{ sourceId: "A", invoiceId: "I", sourceRevision: 2, decision: "associate", amountCents: 50 }, { sourceId: "A", invoiceId: "I", sourceRevision: 3, decision: "revoke", amountCents: 0 }, { sourceId: "B", invoiceId: "I", sourceRevision: 1, decision: "associate", amountCents: 20 }];
  expect(latestRefundReviews(rows).map(row => row.amountCents)).toEqual([0, 20]);
});
it("bounds both source allocation and invoice gross cash without using credits or adding refund to debt", () => {
  const values = { sourceTotalCents: 5000, invoiceGrossCashCents: 150000, otherSourceCents: 1000, otherInvoiceCents: 145000, amountCents: 4000, decision: "associate" as const };
  expect(() => assertRefundCapacity(values)).not.toThrow();
  expect(() => assertRefundCapacity({ ...values, amountCents: 4001 })).toThrow(/exceeds the refund/);
  expect(() => assertRefundCapacity({ ...values, otherInvoiceCents: 148000 })).toThrow(/exceeds the cash/);
  expect(() => assertRefundCapacity({ ...values, decision: "revoke", amountCents: 0 })).not.toThrow();
});
it("captures standalone credit/refund CDC deletion and refuses malformed or capped windows", () => {
  const data = { CDCResponse: [{ QueryResponse: [{ RefundReceipt: [{ Id: "9001", status: "Deleted" }], CreditMemo: [{ Id: "9002" }] }] }] };
  expect(quickBooksSettlementCdcChanges(data)).toEqual([{ entityType: "RefundReceipt", id: "9001", deleted: true }, { entityType: "CreditMemo", id: "9002", deleted: false }]);
  expect(() => quickBooksSettlementCdcChanges({})).toThrow(/checkpoint/);
  expect(() => quickBooksSettlementCdcChanges({ CDCResponse: [{ QueryResponse: [{ RefundReceipt: Array.from({ length: 1000 }, (_, n) => ({ Id: String(n) })) }] }] })).toThrow(/limit/);
});

it("accepts the documented blank CDC and normal full-response metadata", () => { expect(quickBooksSettlementCdcChanges({ CDCResponse: [{ QueryResponse: [{}] }], time: "2015-12-23T12:36:51.763-08:00" })).toEqual([]); expect(quickBooksSettlementCdcChanges({ CDCResponse: [{ size: 2, QueryResponse: [{ RefundReceipt: [{ Id: "1", TotalAmt: 50, CustomerRef: { value: "9" } }], startPosition: 1, maxResults: 1 }, { CreditMemo: [{ Id: "2" }], startPosition: 1, maxResults: 1, totalCount: 2 }] }], time: "2026-12-15T12:00:00Z" })).toHaveLength(2); });
it.each([
  { CDCResponse: [{ QueryResponse: [{}] }], Fault: { Error: [{ code: "100" }] } },
  { CDCResponse: [{ QueryResponse: [{}], Fault: { Error: [{ code: "100" }] } }] },
  { CDCResponse: [{ QueryResponse: [{ Fault: { Error: [{ code: "100" }] } }] }] },
  { CDCResponse: [{ QueryResponse: [{ RefundReceipt: [{ Id: "9001" }] }, { Fault: { Error: [{ code: "100" }] } }] }] },
  { CDCResponse: [{ QueryResponse: [{ Invoice: [{ Id: "9001" }] }] }] },
  { CDCResponse: [{ QueryResponse: [{ RefundReceipt: [{ Id: "9001" }], startPosition: 2, maxResults: 1 }] }] },
  { CDCResponse: [{ QueryResponse: [{ RefundReceipt: [{ Id: "9001" }], totalCount: 2 }] }] },
  { CDCResponse: [{ QueryResponse: [{ RefundReceipt: [{ Id: "9001" }], maxResults: 2 }] }] },
  { CDCResponse: [{ QueryResponse: [{ RefundReceipt: [{ Id: "9001" }], nextPage: "unknown" }] }] },
  { CDCResponse: [] }, { CDCResponse: [{ QueryResponse: [] }] },
])("rejects faulted, unknown or demonstrably partial CDC envelopes before advancing a checkpoint: %j", value => expect(() => quickBooksSettlementCdcChanges(value)).toThrow(/checkpoint/));
