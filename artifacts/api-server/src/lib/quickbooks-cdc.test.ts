import { describe, expect, it } from "vitest";
import { quickBooksCdcInvoiceChanges, quickBooksCdcInvoiceIds, quickBooksPaymentInvoiceIds } from "./quickbooks-cdc";

const payment = {
  Id: "88",
  Line: [
    { LinkedTxn: [{ TxnType: "Invoice", TxnId: "15" }, { TxnType: "CreditMemo", TxnId: "80" }] },
    { LinkedTxn: [{ TxnType: "Invoice", TxnId: "15" }, { TxnType: "Invoice", TxnId: "17" }] },
    { LinkedTxn: [{ TxnType: "Invoice", TxnId: "32/99" }] },
  ],
};

describe("QuickBooks payment change recovery", () => {
  it("reads affected invoice IDs from live payment lines once each", () => {
    expect(quickBooksPaymentInvoiceIds(payment)).toEqual(["15", "17"]);
    expect(quickBooksPaymentInvoiceIds({ Id: "88", status: "Deleted" })).toEqual([]);
  });

  it("collects invoice and payment changes without fetching any deleted Invoice IDs", () => {
    const changes = { CDCResponse: [{ QueryResponse: [
      { Payment: [payment, { Id: "90", status: "Deleted" }] },
      { Invoice: [{ Id: "15" }, { Id: "17", status: "Deleted" }, { Id: "21" }] },
    ] }] };
    expect([...quickBooksCdcInvoiceIds(changes)]).toEqual(["15", "21"]);
  });

  it("fails incomplete or capped responses so the worker keeps its previous checkpoint", () => {
    expect(() => quickBooksCdcInvoiceIds({})).toThrow();
    const capped = { CDCResponse: [{ QueryResponse: [{ Payment: Array.from({ length: 1000 }, () => payment) }] }] };
    expect(() => quickBooksCdcInvoiceIds(capped)).toThrow(/change limit/);
  });
  it("retains changed payment identities even after all invoice allocations are removed", () => {
    const changes = quickBooksCdcInvoiceChanges({ CDCResponse: [{ QueryResponse: [{ Payment: [{ Id: "88", TotalAmt: 100, UnappliedAmt: 100, Line: [] }] }] }] });
    expect([...changes.invoiceIds]).toEqual([]);
    expect([...changes.changedPaymentIds]).toEqual(["88"]);
  });
});

it("accepts documented blank and complete normal-metadata invoice/payment CDC", () => { expect([...quickBooksCdcInvoiceChanges({ CDCResponse: [{ QueryResponse: [{}] }], time: "2015-12-23T12:36:51.763-08:00" }).invoiceIds]).toEqual([]); expect([...quickBooksCdcInvoiceChanges({ CDCResponse: [{ size: 2, QueryResponse: [{ Invoice: [{ Id: "15", TotalAmt: 50 }], startPosition: 1, maxResults: 1 }, { Payment: [{ Id: "88", Line: [] }], startPosition: 1, maxResults: 1, totalCount: 2 }] }], time: "2026-12-15T12:00:00Z" }).invoiceIds]).toEqual(["15"]); });
it.each([
 { CDCResponse: [{ QueryResponse: [{}] }], Fault: { Error: [{ code: "100" }] } },
 { CDCResponse: [{ QueryResponse: [{}], Fault: { Error: [{ code: "100" }] } }] },
 { CDCResponse: [{ QueryResponse: [{ Fault: { Error: [{ code: "100" }] } }] }] },
 { CDCResponse: [{ QueryResponse: [{ Invoice: [{ Id: "15" }] }, { Fault: { Error: [{ code: "100" }] } }] }] },
 { CDCResponse: [{ QueryResponse: [{ RefundReceipt: [{ Id: "9001" }] }] }] },
 { CDCResponse: [{ QueryResponse: [{ Invoice: [{ Id: "15" }], startPosition: 2, maxResults: 1 }] }] },
 { CDCResponse: [{ QueryResponse: [{ Invoice: [{ Id: "15" }], totalCount: 2 }] }] },
 { CDCResponse: [{ QueryResponse: [{ Invoice: [{ Id: "15" }], maxResults: 2 }] }] },
 { CDCResponse: [{ QueryResponse: [{ Invoice: [{ Id: "15" }], nextPage: "unknown" }] }] },
 { CDCResponse: [] }, { CDCResponse: [{ QueryResponse: [] }] },
 { CDCResponse: [{ QueryResponse: [{ Payment: [{ Line: [] }] }] }] },
])("holds faulted/partial invoice-payment windows before updating their checkpoint: %j", value => expect(() => quickBooksCdcInvoiceChanges(value)).toThrow());
