import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import Invoices from "./invoices";
vi.mock("@/components/invoices/InvoiceAccountingButton", () => ({ InvoiceAccountingButton: () => null }));
const fixture = vi.hoisted(() => ({ invoices: [] as unknown[] }));
vi.mock("@/hooks/use-store", () => ({ useStore: () => ({ invoices: fixture.invoices, deleteInvoice: vi.fn(), queryState: { invoices: { data: fixture.invoices, isLoading: false, isError: false } } }) }));
vi.mock("@/hooks/use-create-context", () => ({ useCreateContext: () => ({}) }));
vi.mock("@/components/invoices/InvoiceDialog", () => ({ InvoiceDialog: () => null }));
afterEach(() => { cleanup(); vi.useRealTimers(); });
it("renders $60 overdue including past-due Sent, excludes manual Draft credit from Paid and labels card scope", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-30T14:00:00Z"));
  const base = { invoiceNumber: "INV", customerName: "Fictional", jobNumber: "J1", jobId: "j1", issueDate: "2026-11-27", paidAmount: 0, refundedAmount: 0, depositAmount: 0 };
  fixture.invoices = [
    { ...base, id: "i1", status: "Overdue", dueDate: "2026-11-28", total: 25, balanceAmount: 25 },
    { ...base, id: "i2", status: "Sent", dueDate: "2026-11-29", total: 35, balanceAmount: 35 },
    { ...base, id: "i3", status: "Sent", dueDate: "2026-12-01", total: 4, balanceAmount: 4 },
    { ...base, id: "i4", status: "Draft", dueDate: "2026-11-28", total: 3000, balanceAmount: 2000, depositAmount: 1000 },
  ];
  const view = render(<Invoices />);
  expect(screen.getByText("$60.00")).toBeInTheDocument();
  expect(screen.getByText("$64.00")).toBeInTheDocument();
  expect(screen.getByText("$0.00")).toBeInTheDocument();
  expect(screen.getByText(/Summary totals cover all invoices/)).toBeInTheDocument();
  expect(screen.getByText(/excludes manual deposits\/credits/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Overdue (2)" })).toBeInTheDocument();
  fixture.invoices = fixture.invoices.map((invoice) => {
    const row = invoice as { id: string };
    return row.id === "i1" ? { ...row, dueDate: "2026-12-01" } : row;
  });
  view.rerender(<Invoices />);
  expect(screen.queryByText("$60.00")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Overdue (1)" })).toBeInTheDocument();
});
