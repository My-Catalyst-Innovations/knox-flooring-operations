import { describe, expect, it } from "vitest";
import { hasConcurrentQuickBooksInvoiceChanges, invoiceAccountingReviewWarning, invoiceAllocationWarning, invoiceCurrencyWarning, invoiceReversalWarning, quickBooksCurrencyCents, quickBooksStoredCurrencyCents, quickBooksSettlementEvidence, quickBooksSingleCurrency } from "./quickbooks-payment-evidence";

const invoice = { Id: "8801", CustomerRef: { value: "9101" }, CurrencyRef: { value: "USD" }, TotalAmt: 3190, Deposit: 1000, Balance: 1590, LinkedTxn: [{ TxnType: "Payment", TxnId: "8802" }, { TxnType: "Payment", TxnId: "8803" }] };
const cash = { Id: "8802", CustomerRef: { value: "9101" }, TotalAmt: 500, UnappliedAmt: 0, TxnDate: "2026-12-10", PaymentRefNum: "FIN03-CREDIT-CASH500", Line: [{ Amount: 500, LinkedTxn: [{ TxnId: "8801", TxnType: "Invoice" }] }] };
const credit = { Id: "8803", CustomerRef: { value: "9101" }, TotalAmt: 0, UnappliedAmt: 0, TxnDate: "2026-12-10", Line: [{ Amount: 100, LinkedTxn: [{ TxnId: "8801", TxnType: "Invoice" }] }, { Amount: 100, LinkedTxn: [{ TxnId: "8810", TxnType: "CreditMemo" }] }] };
const memo = { Id: "8810", CustomerRef: { value: "9101" }, TotalAmt: 100, Balance: 0, DocNumber: "FIN03-CREDIT100" };
function evidence(overrides: Record<string, unknown> = {}) {
  return quickBooksSettlementEvidence({ invoice, payments: new Map([[cash.Id, cash], [credit.Id, credit]]), credits: new Map([[memo.Id, memo]]), singleCurrency: "USD", ...overrides });
}
describe("verified cash and credit allocations", () => {
  it("reconciles the actual FIN03 source worksheet without classifying100 credit as cash", () => {
    expect(evidence()).toMatchObject({ cashCents: 50000, creditCents: 10000, currency: "USD", paidAt: "2026-12-10", paymentReference: "FIN03-CREDIT-CASH500" });
    expect(evidence().settlements).toEqual([expect.objectContaining({ id: "8802", kind: "cash", amountCents: 50000 }), expect.objectContaining({ id: "8810", paymentId: "8803", kind: "credit", amountCents: 10000 })]);
  });
  it("never invents cash from an unexplained balance delta or a missing Payment", () => {
    expect(evidence({ payments: new Map() })).toEqual({ warning: invoiceAllocationWarning });
    expect(evidence({ invoice: { ...invoice, Balance: 1490 } })).toEqual({ warning: invoiceAllocationWarning });
  });
  it("requires the linked credit memo and exact customer, currency and provider identities", () => {
    expect(evidence({ credits: new Map() })).toEqual({ warning: invoiceAllocationWarning });
    for (const changed of [{ ...memo, Id: "999" }, { ...memo, CustomerRef: { value: "other" } }, { ...memo, TotalAmt: 99 }]) expect(evidence({ credits: new Map([[memo.Id, changed]]) })).toEqual({ warning: invoiceAllocationWarning });
    expect(evidence({ credits: new Map([[memo.Id, { ...memo, CurrencyRef: { value: "CAD" } }]]) })).toEqual({ warning: invoiceCurrencyWarning });
  });
  it("accepts an unambiguous single-invoice mixed payment but holds cross-invoice credit attribution", () => {
    const mixed = { ...credit, TotalAmt: 25, Line: [{ ...credit.Line[0], Amount: 125 }, credit.Line[1]] };
    expect(evidence({ invoice: { ...invoice, Balance: 1565 }, payments: new Map([[cash.Id, cash], [mixed.Id, mixed]]) })).toMatchObject({ cashCents: 52500, creditCents: 10000 });
    const ambiguous = { ...mixed, Line: [...mixed.Line, { Amount: 10, LinkedTxn: [{ TxnId: "other", TxnType: "Invoice" }] }], TotalAmt: 35 };
    expect(evidence({ payments: new Map([[cash.Id, cash], [mixed.Id, ambiguous]]) }).warning).toBeTruthy();
  });
  it("does not assign refunds/reimbursements/unknown allocations to an invoice", () => {
    const refund = { ...credit, Line: [credit.Line[0], { Amount: 100, LinkedTxn: [{ TxnId: "8810", TxnType: "Expense" }] }] };
    expect(evidence({ payments: new Map([[cash.Id, cash], [refund.Id, refund]]) })).toEqual({ warning: invoiceReversalWarning });
    expect(evidence({ invoice: { ...invoice, LinkedTxn: [{ TxnType: "RefundReceipt", TxnId: "99" }] } })).toEqual({ warning: invoiceReversalWarning });
  });
  it("does not guess USD or an omitted multicurrency transaction currency", () => {
    expect(evidence({ singleCurrency: null })).toEqual({ warning: invoiceCurrencyWarning });
    expect(quickBooksSingleCurrency({ CurrencyPrefs: { MultiCurrencyEnabled: false } }, "USD")).toBe("USD");
    expect(quickBooksSingleCurrency({ CurrencyPrefs: { MultiCurrencyEnabled: true } }, "USD")).toBeNull();
    expect(quickBooksSingleCurrency({ CurrencyPrefs: { MultiCurrencyEnabled: false } })).toBeNull();
    expect(quickBooksSingleCurrency({ CurrencyPrefs: { MultiCurrencyEnabled: false, HomeCurrency: { value: "CAD" } } }, "USD")).toBeNull();
  });
  it("holds fractional cents, malformed dates, deleted payments and overallocated credit", () => {
    expect(evidence({ payments: new Map([[cash.Id, { ...cash, TotalAmt: 500.001 }], [credit.Id, credit]]) }).warning).toBeTruthy();
    expect(evidence({ payments: new Map<string, unknown>([[cash.Id, { ...cash, status: "Deleted" }], [credit.Id, credit]]) }).warning).toBeTruthy();
    expect(evidence({ payments: new Map([[cash.Id, { ...cash, TxnDate: "2026-02-30" }], [credit.Id, credit]]) }).paidAt).toBeNull();
  });
  it("is deterministic under transaction order/replay and counts each invoice payment once", () => {
    const reversed = evidence({ payments: new Map([[credit.Id, credit], [cash.Id, cash]]), invoice: { ...invoice, LinkedTxn: [...invoice.LinkedTxn, invoice.LinkedTxn[0]].reverse() } });
    expect(reversed).toEqual(evidence());
  });
  it("compares actual offset instants and holds invalid provider timestamps after a local edit", () => {
    expect(hasConcurrentQuickBooksInvoiceChanges("2026-12-10T18:00:02Z", "2026-12-10T18:00:00Z", "2026-12-10T10:00:01-08:00")).toBe(true);
    expect(hasConcurrentQuickBooksInvoiceChanges("2026-12-10T18:00:02Z", "2026-12-10T18:00:00Z", "invalid")).toBe(true);
    expect(hasConcurrentQuickBooksInvoiceChanges("2026-12-10T18:00:02Z", "2026-12-10T18:00:00Z", "2026-12-10T09:59:59-08:00")).toBe(false);
  });
  it("shows only fixed safe staff guidance rather than an arbitrary provider error", () => {
    expect(invoiceAccountingReviewWarning(invoiceReversalWarning)).toBe(invoiceReversalWarning);
    expect(invoiceAccountingReviewWarning("Provider credential-bearing detail must not be presented")).toBe("An accounting update needs review in QuickBooks settings. The saved invoice and confirmed settlement amounts were retained.");
    expect(invoiceAccountingReviewWarning(null)).toBeNull();
  });
  it("accepts exact persisted REAL cents without weakening provider amount validation", () => {
    expect(quickBooksStoredCurrencyCents(Math.fround(223.08))).toBe(22308);
    expect(quickBooksStoredCurrencyCents(Math.fround(100.10))).toBe(10010);
    expect(quickBooksCurrencyCents(Math.fround(223.08))).toBeNull();
    expect(quickBooksStoredCurrencyCents(223.081)).toBeNull();
  });
  it("does not import foreign-currency invoices into the USD Works invoice model", () => {
    expect(evidence({ invoice: { ...invoice, CurrencyRef: { value: "CAD" } }, singleCurrency: "CAD", expectedCurrency: "USD" })).toEqual({ warning: invoiceCurrencyWarning });
  });
});
