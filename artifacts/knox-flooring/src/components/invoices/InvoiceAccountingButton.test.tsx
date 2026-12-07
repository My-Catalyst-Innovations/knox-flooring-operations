import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { InvoiceAccountingButton } from "./InvoiceAccountingButton";
const state = vi.hoisted(() => ({ user: { role: "owner", previewRole: null as string | null }, data: null as any, refetch: vi.fn(), review: vi.fn() }));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: state.user }) }));
vi.mock("@/lib/operations", () => ({ useOperation: () => ({ data: state.data, refetch: state.refetch }) }));
vi.mock("@/components/settings/QuickBooksInvoiceReview", () => ({ QuickBooksInvoiceReview: (props: any) => { state.review(props); return <button>Review invoice accounting</button>; } }));
beforeEach(() => {
  state.user = { role: "owner", previewRole: null };
  state.data = { invoiceNumber: "PLAIN-6", customerName: "Fictional customer", company: "Fictional books", environment: "sandbox", realmId: "123", connected: true, enabled: true, providerUrl: null, lastSyncedAt: null, queue: [{ id: "pending", status: "pending_approval", action: "create", lastError: null, warnings: [] }] };
});
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.useRealTimers(); });
const open = () => { render(<InvoiceAccountingButton invoiceId="invoice" invoiceNumber="PLAIN-6" />); fireEvent.click(screen.getByRole("button", { name: "QuickBooks accounting for PLAIN-6" })); };
it("opens a plain invoice's review from Finance without exporting and labels the sandbox", () => {
  open(); expect(screen.getByText("PLAIN-6 · Fictional customer")).toBeVisible();
  expect(screen.getByText(/Intuit sandbox — test accounting/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Review invoice accounting" })).toBeVisible();
  expect(state.review).toHaveBeenCalledWith(expect.objectContaining({ jobId: "pending" }));
  expect(state.refetch).not.toHaveBeenCalled();
});
it("shows saved failure details and provider link without claiming approval completed", () => {
  state.data.queue[0].status = "failed"; state.data.queue[0].lastError = "Customer mapping needs correction";
  state.data.providerUrl = "https://sandbox.qbo.intuit.com/app/invoice?txnId=42";
  open(); expect(screen.getByRole("alert")).toHaveTextContent("Customer mapping needs correction");
  expect(screen.getByRole("link", { name: "Open invoice in QuickBooks sandbox" })).toHaveAttribute("href", state.data.providerUrl);
  expect(screen.getByText("create invoice · failed")).toBeVisible();
});
it("shows recorded payment date and reference and flags unresolved provider outcomes", () => {
  state.data.paymentReview = "QuickBooks reports a credit requiring review.";
  state.data.payment = { paidAmount: 100, balanceAmount: 582.31, paidAt: "2026-12-01", reference: "RUN-PARTIAL" };
  open();
  expect(screen.getByRole("alert")).toHaveTextContent(state.data.paymentReview);
  for (const value of ["$100.00", "$582.31", "2026-12-01", "RUN-PARTIAL"]) {
    expect(screen.getByText(value, { exact: true })).toBeVisible();
  }
});
it("refreshes a processing request without offering duplicate approval", () => {
  vi.useFakeTimers(); state.data.queue[0].status = "processing"; open();
  expect(screen.getByRole("status")).toHaveTextContent("awaiting processing");
  expect(screen.queryByRole("button", { name: "Review invoice accounting" })).toBeNull();
  vi.advanceTimersByTime(5000); expect(state.refetch).toHaveBeenCalledOnce();
});
it("keeps unavailable-company review blocked and hides owner controls during role preview", () => {
  state.data.enabled = false; open(); expect(screen.queryByRole("button", { name: "Review invoice accounting" })).toBeNull();
  expect(screen.getByText(/must be enabled for the connected company/)).toBeVisible(); cleanup();
  state.user.previewRole = "sales"; render(<InvoiceAccountingButton invoiceId="invoice" invoiceNumber="PLAIN-6" />);
  expect(screen.queryByRole("button")).toBeNull();
});
