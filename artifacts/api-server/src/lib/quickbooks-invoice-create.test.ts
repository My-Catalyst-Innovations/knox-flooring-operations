import { describe, expect, it, vi } from "vitest";
import { prepareQuickBooksInvoiceCreate, QuickBooksInvoiceValidationError, reconcileQuickBooksInvoiceCreate,sameInvoice } from "./quickbooks-invoice-create";
import { QuickBooksRequestError } from "./quickbooks";

vi.mock("@workspace/db", () => ({ db: {}, quickbooksConnectionsTable: {} }));

const company = { environment: "production", realmId: "12345" };
const invoice = {
  DocNumber: "INV-1042",
  CustomerRef: { value: "88" },
  TxnDate: "2026-11-20",
  PrivateNote: "Delivery arranged",
  Line: [{
    Amount: 45,
    DetailType: "SalesItemLineDetail" as const,
    Description: "Material",
    SalesItemLineDetail: { ItemRef: { value: "91" }, Qty: 3, UnitPrice: 15 },
  }],
};
const attempt = prepareQuickBooksInvoiceCreate(company, "local-invoice", invoice);
const posted = {
  ...attempt.document, Id: "1122", SyncToken: "0", TotalAmt: 45,
  Line: [...attempt.document.Line, { Amount: 45, DetailType: "SubTotalLineDetail" }],
};
const empty = { QueryResponse: {} };
const found = { QueryResponse: { Invoice: [posted] } };

function mockProvider(query: (statement: string) => Promise<unknown>, post: (path: string, init?: RequestInit) => Promise<unknown>, customNumbers = true) {
  return { query, request: (path: string, init?: RequestInit) => path === "/preferences"
    ? Promise.resolve({ Preferences: { SalesFormsPrefs: { CustomTxnNumbers: customNumbers } } })
    : post(path, init) };
}

describe("first QuickBooks customer invoice creation", () => {
  it("preserves the approved true ProjectRef and refuses a posted invoice with a different or unexpected project",()=>{
    const approved=prepareQuickBooksInvoiceCreate(company,"project-invoice",{...invoice,ProjectRef:{value:"000-project-42"}});
    expect(approved.document.ProjectRef).toEqual({value:"000-project-42"});
    expect(sameInvoice(approved.document,{...posted,...approved.document})).toBe(true);
    expect(sameInvoice(approved.document,{...posted,...approved.document,ProjectRef:{value:"42"}})).toBe(false);
    expect(sameInvoice(approved.document,posted)).toBe(false);
    expect(sameInvoice(attempt.document,{...posted,ProjectRef:{value:"000-project-42"}})).toBe(false);
  });
  it("uses one valid request ID for each realm, environment, and local invoice", () => {
    expect(attempt.requestId).toHaveLength(50);
    expect(attempt.document.PrivateNote).toBe(`Delivery arranged\n\nCatalyst Works invoice ${attempt.requestId}`);
    expect(prepareQuickBooksInvoiceCreate(company, "local-invoice", { ...invoice, PrivateNote: "Updated" }).requestId).toBe(attempt.requestId);
    for (const [target, localId] of [
      [{ ...company, realmId: "67890" }, "local-invoice"],
      [{ ...company, environment: "sandbox" }, "local-invoice"],
      [company, "different-invoice"],
    ] as const) {
      expect(prepareQuickBooksInvoiceCreate(target, localId, invoice).requestId).not.toBe(attempt.requestId);
    }
  });

  it("recovers a posted invoice when the connection drops without a second POST", async () => {
    const query = vi.fn().mockResolvedValueOnce(empty).mockResolvedValueOnce(found);
    const request = vi.fn().mockRejectedValueOnce(new Error("network dropped after posting"));
    const provider = mockProvider(query, request);
    await expect(reconcileQuickBooksInvoiceCreate(attempt, provider)).rejects.toThrow("network dropped");
    await expect(reconcileQuickBooksInvoiceCreate(attempt, provider)).resolves.toEqual(posted);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenLastCalledWith("select * from Invoice where DocNumber = 'INV-1042'");
    expect(request).toHaveBeenCalledExactlyOnceWith(`/invoice?requestid=${attempt.requestId}`, {
      method: "POST", body: JSON.stringify(attempt.document),
    });
  });

  it("replays the same ID and serialized document when the first POST did not save", async () => {
    const request = vi.fn().mockRejectedValueOnce(new Error("network connection dropped"))
      .mockResolvedValueOnce({ Invoice: posted });
    const provider = mockProvider(vi.fn().mockResolvedValue(empty), request);
    await expect(reconcileQuickBooksInvoiceCreate(attempt, provider)).rejects.toThrow("network connection dropped");
    await expect(reconcileQuickBooksInvoiceCreate(attempt, provider)).resolves.toEqual(posted);
    expect(request.mock.calls[1]).toEqual(request.mock.calls[0]);
  });

  it("queries again when Intuit reports a duplicate request and reconciles only its own invoice", async () => {
    const query = vi.fn().mockResolvedValueOnce(empty).mockResolvedValueOnce(found);
    const request = vi.fn().mockRejectedValueOnce(new QuickBooksRequestError("Duplicate Request ID", 400, "ValidationFault", "600"));
    await expect(reconcileQuickBooksInvoiceCreate(attempt, mockProvider(query, request))).resolves.toEqual(posted);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("blocks an unrelated same-number invoice or a divergent accounting amount", async () => {
    const request = vi.fn();
    for (const changed of [{ ...posted, PrivateNote: invoice.PrivateNote }, { ...posted, TotalAmt: 60 }]) {
      const query = vi.fn().mockResolvedValue({ QueryResponse: { Invoice: [changed] } });
      await expect(reconcileQuickBooksInvoiceCreate(attempt, { query, request })).rejects.toThrow(/already has an invoice/);
    }
    expect(request).not.toHaveBeenCalled();
  });

  it("requires the connected QuickBooks company to permit Catalyst's invoice number before posting", async () => {
    const query = vi.fn().mockResolvedValue(empty);
    const post = vi.fn();
    await expect(reconcileQuickBooksInvoiceCreate(attempt, mockProvider(query, post, false))).rejects.toThrow(/custom transaction numbers/);
    expect(post).not.toHaveBeenCalled();
  });

  it("keeps an in-flight approval immutable after a local edit but can recover its existing link", async () => {
    const query = vi.fn().mockResolvedValueOnce(empty).mockResolvedValueOnce(found);
    const request = vi.fn();
    await expect(reconcileQuickBooksInvoiceCreate(attempt, { query, request }, false)).rejects.toThrow(/different approved invoice version/);
    await expect(reconcileQuickBooksInvoiceCreate(attempt, { query, request }, false)).resolves.toEqual(posted);
    expect(request).not.toHaveBeenCalled();
  });

  it("distinguishes a definitive Intuit validation rejection from a potentially executed request", async () => {
    const query = vi.fn().mockResolvedValue(empty);
    const request = vi.fn().mockRejectedValueOnce(new QuickBooksRequestError("Invalid amount", 400, "ValidationFault", "2140"));
    await expect(reconcileQuickBooksInvoiceCreate(attempt, mockProvider(query, request))).rejects.toBeInstanceOf(QuickBooksInvoiceValidationError);
  });

  it("reconciles a fixed sandbox discount and rejects a divergent posted amount", async () => {
    const discounted = prepareQuickBooksInvoiceCreate({ ...company, environment: "sandbox" }, "sandbox-invoice", {
      ...invoice,
      Line: [...invoice.Line, { Amount: 8.75, DetailType: "DiscountLineDetail", DiscountLineDetail: { PercentBased: false } }],
    });
    const saved = { ...discounted.document, Id: "1123", TotalAmt: 36.25 };
    const query = vi.fn().mockResolvedValue(empty);
    const post = vi.fn().mockResolvedValueOnce({ Invoice: saved }).mockResolvedValueOnce({
      Invoice: { ...saved, TotalAmt: 45 },
    });
    await expect(reconcileQuickBooksInvoiceCreate(discounted, mockProvider(query, post))).resolves.toEqual(saved);
    await expect(reconcileQuickBooksInvoiceCreate(discounted, mockProvider(query, post))).rejects.toThrow(/differs from the approved details/);
  });
});

describe("reviewed migrated invoice export", () => {
  const approved = prepareQuickBooksInvoiceCreate(
    { ...company, environment: "sandbox" },
    "fictional-cutover-invoice",
    {
      DocNumber: "CW-E2E04-NEW01",
      CustomerRef: { value: "88" },
      TxnDate: "2026-12-10",
      DueDate: "2027-01-09",
      PrivateNote: "Fictional remaining work for CW-UAT-CUTOVER-20261210",
      Line: [{
        Amount: 600,
        DetailType: "SalesItemLineDetail",
        Description: "Remaining flooring installation",
        SalesItemLineDetail: {
          ItemRef: { value: "7" },
          Qty: 1,
          UnitPrice: 600,
          TaxCodeRef: { value: "NON" },
        },
      }],
    },
  );
  const exactInvoice = {
    ...approved.document,
    Id: "1124",
    SyncToken: "0",
    TotalAmt: 600,
    Balance: 600,
    Deposit: 0,
    LinkedTxn: [],
  };
  const fullUnpaidBalanceCents = 60_000;

  it("accepts the exact unpaid $600 invoice from the first response and from later recovery", async () => {
    const query = vi.fn()
      .mockResolvedValueOnce(empty)
      .mockResolvedValueOnce({ QueryResponse: { Invoice: [exactInvoice] } });
    const post = vi.fn().mockResolvedValue({ Invoice: exactInvoice });
    const provider = mockProvider(query, post);

    await expect(
      reconcileQuickBooksInvoiceCreate(approved, provider, true, fullUnpaidBalanceCents),
    ).resolves.toEqual(exactInvoice);
    await expect(
      reconcileQuickBooksInvoiceCreate(approved, provider, false, fullUnpaidBalanceCents),
    ).resolves.toEqual(exactInvoice);

    expect(query).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenCalledExactlyOnceWith("/invoice?requestid=" + approved.requestId, {
      method: "POST",
      body: JSON.stringify(approved.document),
    });
  });

  it.each([
    ["unexpected tax", { TxnTaxDetail: { TotalTax: 48 } }],
    ["short open balance", { Balance: 599.99 }],
    ["unexpected deposit", { Deposit: 1 }],
    ["linked payment", { LinkedTxn: [{ TxnType: "Payment" }] }],
    ["missing balance", { Balance: undefined }],
  ])("rejects %s on both the first response and later readback without posting twice", async (_reason, changes) => {
    const mismatchedInvoice = { ...exactInvoice, ...changes };
    const query = vi.fn()
      .mockResolvedValueOnce(empty)
      .mockResolvedValueOnce({ QueryResponse: { Invoice: [mismatchedInvoice] } });
    const post = vi.fn().mockResolvedValue({ Invoice: mismatchedInvoice });
    const provider = mockProvider(query, post);

    await expect(
      reconcileQuickBooksInvoiceCreate(approved, provider, true, fullUnpaidBalanceCents),
    ).rejects.toThrow(/differs from the approved details/);
    await expect(
      reconcileQuickBooksInvoiceCreate(approved, provider, true, fullUnpaidBalanceCents),
    ).rejects.toThrow(/already has an invoice/);
    expect(query).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenCalledTimes(1);
  });
});
