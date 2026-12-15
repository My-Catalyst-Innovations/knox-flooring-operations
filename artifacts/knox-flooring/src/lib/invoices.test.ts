import { describe, expect, it } from "vitest";
import { invoiceBalance } from "./invoices";

describe("invoice balance presentation", () => {
  it("keeps a voided invoice at zero even with its retained original total", () => {
    expect(invoiceBalance({ status: "Voided", total: 500, balanceAmount: 500 })).toBe(0);
    expect(invoiceBalance({ status: "Voided", total: 500 })).toBe(0);
  });
  it("preserves an authoritative balance and never treats cash refunds as new invoice debt", () => {
    expect(invoiceBalance({ total: 500, depositAmount: 25, paidAmount: 100, creditedAmount: 150, balanceAmount: 225 })).toBe(225);
  });
  it("subtracts customer credits separately from cash in the legacy fallback", () => {
    expect(invoiceBalance({ total: 500, depositAmount: 25, paidAmount: 100, creditedAmount: 150 })).toBe(225);
    expect(invoiceBalance({ total: 500, paidAmount: 100 })).toBe(400);
    expect(invoiceBalance({ total: 500, creditedAmount: 600 })).toBe(0);
  });
});
