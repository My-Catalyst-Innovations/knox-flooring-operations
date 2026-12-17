import { describe, expect, it } from "vitest";
import { assertInvoiceEditVersion, assertInvoiceSourceFieldsReadOnly, assertSettledInvoiceTerms, invoiceEditVersion } from "./invoice-edit-version";
const saved = { id: "invoice", notes: "Reviewed note", lineItems: [{ id: "line", description: "Materials", quantity: 1, unitPrice: 80 }], total: 80, paidAmount: 0, creditedAmount: 0, depositAmount: 0, balanceAmount: 80, updatedAt: "2026-12-15T10:00:00.000Z" };
describe("saved invoice edit versions", () => {
  it("uses canonical complete persisted data without relying on millisecond clocks", () => {
    expect(invoiceEditVersion(saved)).toBe(invoiceEditVersion(Object.fromEntries(Object.entries(saved).reverse())));
    expect(() => assertInvoiceEditVersion(invoiceEditVersion(saved), structuredClone(saved))).not.toThrow();
  });
  it("rejects a stale line edit after another client saves a note at the same timestamp", () => {
    const clientB = invoiceEditVersion(saved), current = { ...saved, notes: "Owner A newer note" };
    expect(() => assertInvoiceEditVersion(clientB, current)).toThrow(/changed since/);
    expect(current.notes).toBe("Owner A newer note");
  });
  it.each(["paidAmount", "creditedAmount", "refundedAmount", "balanceAmount", "taxAmount", "depositAmount", "customerId", "status"])("invalidates an open edit when a provider/source writer changes%s", key => {
    expect(() => assertInvoiceEditVersion(invoiceEditVersion(saved), { ...saved, [key]: key === "status" ? "Voided" : 1 })).toThrow(/changed since/);
  });
  it("allows existing clients without a version and validates every supplied version", () => {
    expect(() => assertInvoiceEditVersion(undefined, saved)).not.toThrow();
    for (const value of [null, "", "newer", {}, invoiceEditVersion({ ...saved, notes: "other" })]) expect(() => assertInvoiceEditVersion(value, saved)).toThrow(/Refresh and review/);
    const fresh = { ...saved, notes: "Owner A newer note" };
    expect(() => assertInvoiceEditVersion(invoiceEditVersion(fresh), fresh)).not.toThrow();
  });
  it("rejects submitted source financial values instead of accepting an invented cash or credit balance", () => {
    for (const field of ["paidAmount", "creditedAmount", "refundedAmount", "balanceAmount", "total", "paymentReference", "editVersion", "accountingReviewWarning"])
      expect(() => assertInvoiceSourceFieldsReadOnly({ [field]: 0, expectedEditVersion: invoiceEditVersion(saved) })).toThrow(/read-only/);
    expect(() => assertInvoiceSourceFieldsReadOnly({ notes: "Only my note", expectedEditVersion: invoiceEditVersion(saved) })).not.toThrow();
  });
  it("retains credited/refunded source terms while allowing notes-only edits", () => {
    for (const current of [{ creditedAmount: 100 }, { refundedAmount: 50 }]) {
      expect(() => assertSettledInvoiceTerms(current, { notes: "Reviewed", expectedEditVersion: "version" })).not.toThrow();
      for (const change of [{ lineItems: [] }, { status: "Voided" }, { depositAmount: 0 }, { taxAmount: 0 }]) expect(() => assertSettledInvoiceTerms(current, change)).toThrow(/retained/);
    }
  });
});
