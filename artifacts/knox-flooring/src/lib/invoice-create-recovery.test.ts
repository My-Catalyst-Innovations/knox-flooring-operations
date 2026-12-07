import { beforeEach, expect, it, vi } from "vitest";
import { clearInvoiceCreate, invoiceRecoveryScope, readInvoiceCreate, retainInvoiceCreate, type InvoiceCreatePayload } from "./invoice-create-recovery";
const user = { id: "owner-a", role: "owner", actualRole: "owner", workspaceScope: "company-a" };
const origin = "https://company-a.example.invalid";
const payload: InvoiceCreatePayload = { requestKey: "82e1f746-0602-4ce8-89a0-59d044619d50", jobId: "job-a", jobNumber: "J-1", customerName: "Fictional", lineItems: [{ id: "line-a", category: "Labor", description: "Work", quantity: 1, unitPrice: 37.25 }], depositAmount: 0, status: "Draft", issueDate: "2026-12-07", dueDate: "2026-12-30", notes: "Exact terms" };
const scope = invoiceRecoveryScope(user, origin)!;
beforeEach(() => { sessionStorage.clear(); vi.restoreAllMocks(); });
it("retains the exact payload only in session storage and protects a different unresolved intent", () => {
  retainInvoiceCreate(sessionStorage, scope, payload);
  expect(readInvoiceCreate(sessionStorage, scope)).toEqual(payload);
  expect(() => retainInvoiceCreate(sessionStorage, scope, { ...payload, notes: "Other terms" })).toThrow(/earlier invoice/);
  expect(readInvoiceCreate(sessionStorage, scope)).toEqual(payload);
  clearInvoiceCreate(sessionStorage, scope, "other-key");
  expect(readInvoiceCreate(sessionStorage, scope)).toEqual(payload);
  clearInvoiceCreate(sessionStorage, scope, payload.requestKey);
  expect(readInvoiceCreate(sessionStorage, scope)).toBeNull();
});
it("separates actors, effective roles, origins and practice workspace identities", () => {
  retainInvoiceCreate(sessionStorage, scope, payload);
  const keys = [invoiceRecoveryScope({ ...user, id: "owner-b" }, origin), invoiceRecoveryScope({ ...user, role: "sales", previewRole: "sales" }, origin), invoiceRecoveryScope({ ...user, workspaceScope: "practice" }, origin), invoiceRecoveryScope(user, "https://practice.example.invalid")];
  expect(new Set([scope, ...keys]).size).toBe(5);
  for (const key of keys) expect(readInvoiceCreate(sessionStorage, key!)).toBeNull();
  expect(invoiceRecoveryScope(null, origin)).toBeNull();
});
it.each(["not json", JSON.stringify({ version: 2, payload }), JSON.stringify({ version: 1, payload: { ...payload, requestKey: "bad" } })])("does not erase unreadable recovery evidence", value => {
  sessionStorage.setItem(scope, value);
  expect(() => readInvoiceCreate(sessionStorage, scope)).toThrow(/could not be read/);
  expect(sessionStorage.getItem(scope)).toBe(value);
});
it("requires a successful write and read-back before a caller can send", () => {
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {});
  expect(() => retainInvoiceCreate(sessionStorage, scope, payload)).toThrow(/could not retain/);
});
