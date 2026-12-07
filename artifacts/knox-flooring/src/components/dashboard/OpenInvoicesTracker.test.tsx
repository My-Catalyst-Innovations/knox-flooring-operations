import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenInvoicesTracker } from "./OpenInvoicesTracker";

vi.mock("@/hooks/use-store", () => ({ useStore: () => ({
  invoices: [
    { id: "invoice-1", invoiceNumber: "INV-100", customerName: "Customer", jobId: "job-1", jobNumber: "JOB-100", status: "Partial", issueDate: "2026-10-01", total: 1000, balanceAmount: 600, depositAmount: 200, paidAmount: 200 },
    { id: "invoice-2", invoiceNumber: "INV-101", customerName: "Second customer", jobId: "job-2", jobNumber: "JOB-101", status: "Sent", issueDate: "2026-09-30", total: 17.37, balanceAmount: 17.37 },
    { id: "invoice-3", invoiceNumber: "INV-102", customerName: "Settled customer", jobId: "job-3", jobNumber: "JOB-102", status: "Sent", issueDate: "2026-09-29", total: 44, balanceAmount: 0 },
    { id: "invoice-4", invoiceNumber: "INV-103", customerName: "Draft customer", jobId: "job-4", jobNumber: "JOB-103", status: "Draft", issueDate: "2026-09-28", total: 55, balanceAmount: 55 },
  ],
  jobs: [{ id: "job-2", salespersonId: "rep-2" }],
  salespeople: [{ id: "rep-2", name: "Fictional Casey" }],
}) }));
afterEach(cleanup);
describe("open invoice register", () => {
  it("shows total and remaining balance under the correct headers and opens the exact invoice", () => {
    render(<OpenInvoicesTracker />);
    const rows = screen.getAllByRole("row");
    const headers = within(rows[0]).getAllByRole("columnheader");
    const cells = within(rows[1]).getAllByRole("cell");
    expect(headers[5]).toHaveTextContent("Total");
    expect(cells[5]).toHaveTextContent("$1,000");
    expect(headers[6]).toHaveTextContent("Balance");
    expect(cells[6]).toHaveTextContent("$600");
    expect(cells[3]).toHaveTextContent("Oct 1, 2026");
    expect(screen.getByRole("link", { name: "INV-100" })).toHaveAttribute("href", "/invoices?invoice=invoice-1");
  });

  it("shows only open receivables and reconciles the filtered balance to cents", () => {
    render(<OpenInvoicesTracker />);
    expect(screen.getByText("2 invoices · $617.37 open balance")).toBeVisible();
    expect(screen.queryByRole("link", { name: "INV-102" })).toBeNull();
    expect(screen.queryByRole("link", { name: "INV-103" })).toBeNull();
    const search = screen.getByRole("textbox", { name: "Search open invoices" });
    for (const query of ["INV-101", "Second customer", "JOB-101", "Fictional Casey"]) {
      fireEvent.change(search, { target: { value: query } });
      expect(screen.getByText("1 invoice · $17.37 open balance")).toBeVisible();
      expect(screen.getByRole("link", { name: "INV-101" })).toHaveAttribute("href", "/invoices?invoice=invoice-2");
    }
    fireEvent.change(search, { target: { value: "does not exist" } });
    expect(screen.getByText("No open invoices match your search.")).toBeVisible();
  });
});
