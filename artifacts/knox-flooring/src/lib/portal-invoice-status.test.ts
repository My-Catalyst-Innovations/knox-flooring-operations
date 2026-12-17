import { describe, expect, it } from "vitest";
import { portalInvoiceStatus, type PortalInvoiceStatusInput } from "./portal-invoice-status";

const paid = { status: "Paid", total: 100, balanceAmount: 0, paidAmount: 100, depositAmount: 0, creditedAmount: 0, refundedAmount: 0 };
const summary = (input: Partial<PortalInvoiceStatusInput> = {}) => portalInvoiceStatus({invoices: [paid], outstanding: 0, ...input});

describe("portal invoice status evidence", () => {
  it("does not describe the original draft-only job as paid", () => {
    expect(summary({invoices: [{...paid, status: "Draft", total: 223.08, paidAmount: 0, balanceAmount: 223.08}]})).toEqual({kind: "draft", label: "Not yet invoiced", active: false, highlight: false});
  });
  it("keeps imported historical finances unreconciled even when its only new draft is excluded from outstanding", () => {
    expect(summary({historyUnreconciled: true, invoices: [{...paid, status: "Draft", total: 600, paidAmount: 0}]}).label).toBe("Unreconciled");
  });
  it("does not turn a reviewed forecast into a reconciled historical balance", () => {
    expect(summary({historyUnreconciled: true}).kind).toBe("unreconciled");
  });
  it("distinguishes no invoices from void-only history", () => {
    expect(summary({invoices: []}).label).toBe("No invoices yet");
    expect(summary({invoices: [{...paid, status: "Voided"}]})).toEqual({kind: "void", label: "No active invoices", active: false, highlight: false});
  });
  it.each([undefined, null, Number.NaN, Number.POSITIVE_INFINITY, -1])("never interprets unavailable or invalid aggregate %s as paid", outstanding => {
    expect(summary({outstanding}).kind).toBe("unreconciled");
  });
  it("retains an actual positive outstanding balance without replacing its numeric value", () => {
    const input={invoices: [{...paid, status: "Partial", paidAmount: 40, balanceAmount: 60}], outstanding: 60};
    expect(summary(input)).toEqual({kind: "outstanding", label: "Outstanding", active: true, highlight: true});
    expect(input.outstanding).toBe(60);
  });
  it("requires recorded settlement evidence rather than zero aggregate or Paid status alone", () => {
    expect(summary({invoices: [{...paid, status: "Sent", paidAmount: 0}]}).kind).toBe("settled");
    expect(summary({invoices: [{...paid, paidAmount: 0}]}).kind).toBe("settled");
    expect(summary({invoices: [{...paid, balanceAmount: undefined}]}).kind).toBe("settled");
  });
  it("credits actual positive issued invoices paid by cash and a recorded deposit", () => {
    expect(summary().kind).toBe("paid");
    expect(summary({invoices: [{...paid, paidAmount: 80, depositAmount: 20}]}).label).toBe("Paid in full");
  });
  it("never describes credit settlement, a refund or a zero-value invoice as cash paid", () => {
    expect(summary({invoices: [{...paid, status: "Credited", paidAmount: 50, creditedAmount: 50}]}).kind).toBe("settled");
    expect(summary({invoices: [{...paid, refundedAmount: 20}]}).kind).toBe("settled");
    expect(summary({invoices: [{...paid, total: 0, paidAmount: 0}]}).kind).toBe("settled");
  });
  it("does not label a settled invoice cash-paid if credit information is absent", () => {
    expect(summary({invoices: [{...paid, creditedAmount: undefined}]}).label).toBe("No balance due on issued invoices");
  });
  it("keeps pending draft work distinct from paid issued invoices", () => {
    expect(summary({invoices: [paid, {...paid, status: "Draft", paidAmount: 0}]}).kind).toBe("settled");
  });
  it("limits the public DTO to its issued-invoice evidence without asserting unknown historical payment", () => {
    expect(summary({allowFullPaymentLabel: false})).toEqual({kind: "settled", label: "No balance due on issued invoices", active: true, highlight: false});
  });
  it("does not mutate source invoice, cash, credit or balance facts", () => {
    const invoice=Object.freeze({...paid, status: "Credited", paidAmount: 50, creditedAmount: 50});
    const invoices=Object.freeze([invoice]);
    summary({invoices});
    expect(invoice).toEqual({...paid, status: "Credited", paidAmount: 50, creditedAmount: 50});
  });
});
