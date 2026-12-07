import { describe, expect, it } from "vitest";
import { invoiceAllocationWarning, invoiceReversalWarning, quickBooksCashEvidence, quickBooksInvoicePaymentLinks } from "./quickbooks-payment-evidence";

const applied = (id: string, date: string, reference: string, amount: number) => ({
  Id: id,
  TxnDate: date,
  PaymentRefNum: reference,
  TotalAmt: amount,
  UnappliedAmt: 0,
  Line: [{ Amount: amount, LinkedTxn: [{ TxnId: "146", TxnType: "Invoice" }] }],
});

describe("QuickBooks payment evidence", () => {
  it("selects the latest verified payment day and reference for reconciled cash", () => {
    const first = applied("149", "2026-12-01", "TEST-PARTIAL", 100);
    const final = applied("152", "2026-12-04", "TEST-FINAL", 582.31);
    expect(quickBooksCashEvidence("146", 68231, new Map([["152", final], ["149", first]]))).toEqual({
      paidAt: "2026-12-04", paymentReference: "TEST-FINAL", payments: [
        { id: "149", date: "2026-12-01", reference: "TEST-PARTIAL", amountCents: 10000 },
        { id: "152", date: "2026-12-04", reference: "TEST-FINAL", amountCents: 58231 },
      ],
    });
  });

  it("counts only the proven target invoice allocation from a multi-invoice payment", () => {
    const payment = applied("149", "2026-12-01", "TEST-PARTIAL", 15);
    payment.TotalAmt = 100;
    payment.UnappliedAmt = 30;
    payment.Line.push({ Amount: 55, LinkedTxn: [{ TxnId: "880", TxnType: "Invoice" }] });
    expect(quickBooksCashEvidence("146", 1500, new Map([["149", payment]]))).toMatchObject({ paidAt: "2026-12-01", paymentReference: "TEST-PARTIAL" });
    expect(quickBooksCashEvidence("880", 7000, new Map([["149", payment]]))).toEqual({ warning: invoiceAllocationWarning });
  });

  it("never treats a linked credit as cash, even on a separate payment line", () => {
    const payment = applied("149", "2026-12-01", "TEST-CREDIT", 20);
    payment.Line.push({ Amount: 20, LinkedTxn: [{ TxnId: "25", TxnType: "CreditMemo" }] });
    expect(quickBooksCashEvidence("146", 2000, new Map([["149", payment]]))).toEqual({ warning: invoiceReversalWarning });
    expect(quickBooksInvoicePaymentLinks([{ TxnType: "RefundReceipt", TxnId: "4" }])).toEqual({ ids: new Set(), reversal: true });
  });

  it("rejects other invoice identities, wrong payment IDs and fractional cents", () => {
    const payment = applied("149", "2026-12-01", "TEST-OUTSIDE", 100);
    expect(quickBooksCashEvidence("241", 10000, new Map([["149", payment]]))).toEqual({ warning: invoiceAllocationWarning });
    expect(quickBooksCashEvidence("146", 10000, new Map([["150", payment]]))).toEqual({ warning: invoiceAllocationWarning });
    payment.Line[0].Amount = 99.995;
    expect(quickBooksCashEvidence("146", 10000, new Map([["149", payment]]))).toEqual({ warning: invoiceAllocationWarning });
  });

  it("leaves the source date unavailable when a provider date is missing or invalid", () => {
    const fixture = applied("149", "2026-02-30", "SAMPLE-149", 100);
    expect(quickBooksCashEvidence("146", 10000, new Map([["149", fixture]]))).toMatchObject({ paidAt: null, paymentReference: "SAMPLE-149" });
  });
});
