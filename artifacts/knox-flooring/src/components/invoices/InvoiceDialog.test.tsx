import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InvoiceDialog } from "./InvoiceDialog";
import type { Invoice } from "@/lib/types";

const mocks = vi.hoisted(() => ({ addInvoice: vi.fn(), updateInvoice: vi.fn(), close: vi.fn(), refetchInvoices: vi.fn() }));
vi.mock("@/hooks/use-store", () => ({ useStore: () => ({ jobs: [{ id: "job-1", jobNumber: "J-100", customerName: "Customer", flooringType: "Carpet", estRevenue: 1234.56, laborEstimate: 300, materialEstimate: 400 }], queryState: { jobs: { isLoading: false }, invoices: { refetch: mocks.refetchInvoices } }, addInvoice: mocks.addInvoice, updateInvoice: mocks.updateInvoice }) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
beforeEach(() => { vi.resetAllMocks(); mocks.addInvoice.mockResolvedValue(undefined); mocks.updateInvoice.mockResolvedValue(undefined); vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("invoice editor", () => {
  it("preselects a customer's only job and preserves typed terms during context refetch", async () => {
    const { rerender } = render(<InvoiceDialog open customerJobIds={["job-1"]} contextKey="customer-1" contextLabel="Customer" onOpenChange={mocks.close} />);
    expect(await screen.findByLabelText("Unit price")).toHaveValue(1234.56);
    fireEvent.change(screen.getByLabelText("Notes"), { target: { value: "Keep my terms" } });
    rerender(<InvoiceDialog open customerJobIds={["job-1"]} contextKey="customer-1" contextLabel="Customer" onOpenChange={mocks.close} />);
    expect(screen.getByLabelText("Notes")).toHaveValue("Keep my terms");
  });
  it("waits for context before accepting edits and does not guess another customer's job", async () => {
    const { rerender } = render(<InvoiceDialog open customerJobIds={[]} contextKey="customer-2" contextLoading onOpenChange={mocks.close} />);
    expect(screen.queryByLabelText("Notes")).not.toBeInTheDocument();
    rerender(<InvoiceDialog open customerJobIds={[]} contextKey="customer-2" contextLabel="Other customer" onOpenChange={mocks.close} />);
    expect(await screen.findByText(/Create a job for this customer/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Unit price")).not.toBeInTheDocument();
  });
  it("includes existing tax, discount and payments without overwriting those financial fields", async () => {
    const invoice = { id: "invoice-1", editVersion: "a".repeat(64), jobId: "job-1", status: "Partial", lineItems: [{ id: "line-1", description: "Installation", category: "Labor", quantity: 1, unitPrice: 1234.56 }], taxAmount: 50, discountAmount: 20, depositAmount: 100, paidAmount: 300, notes: "", issueDate: "2026-10-01", dueDate: "2026-11-01" } as Invoice;
    render(<InvoiceDialog open invoice={invoice} onOpenChange={mocks.close} />);
    expect(await screen.findByText("$1,264.56")).toBeInTheDocument();
    expect(screen.getByText("$864.56")).toBeInTheDocument();
    expect(screen.getByLabelText("Unit price")).toBeEnabled();
    fireEvent.change(screen.getByLabelText("Unit price"), { target: { value: "1334.56" } });
    expect(screen.getByText("Balance Due").parentElement).toHaveTextContent("$964.56");
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(mocks.updateInvoice).toHaveBeenCalled());
    const changes = mocks.updateInvoice.mock.calls[0][1];
    expect(changes).not.toHaveProperty("paidAmount"); expect(changes).not.toHaveProperty("taxAmount"); expect(changes).not.toHaveProperty("discountAmount");
  });
  it("starts from the selling amount rather than cost estimates and displays cents", async () => {
    render(<InvoiceDialog open presetJobId="job-1" onOpenChange={mocks.close} />);
    expect(await screen.findByLabelText("Unit price")).toHaveValue(1234.56);
    expect(screen.getAllByText("$1,234.56")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Create Invoice" }));
    await waitFor(() => expect(mocks.addInvoice).toHaveBeenCalledWith(expect.objectContaining({ lineItems: [expect.objectContaining({ unitPrice: 1234.56, quantity: 1 })] })));
  });
  it("retains failed edits and allows cancelling an accidental close", async () => {
    mocks.addInvoice.mockRejectedValue(new Error("Connection interrupted"));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<InvoiceDialog open presetJobId="job-1" onOpenChange={mocks.close} />);
    fireEvent.change(await screen.findByLabelText("Notes"), { target: { value: "Keep these terms" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Invoice" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Connection interrupted");
    expect(screen.getByLabelText("Notes")).toHaveValue("Keep these terms");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(confirm).toHaveBeenCalled();
    expect(mocks.close).not.toHaveBeenCalled();
  });
});

it("keeps a voided invoice at zero due while preserving its original terms on a notes-only save", async () => {
  const invoice = { id: "voided-1", editVersion: "a".repeat(64), jobId: "job-1", status: "Voided", lineItems: [{ id: "original-line", description: "Original installation", category: "Labor", quantity: 2, unitPrice: 200 }], total: 425, taxAmount: 50, discountAmount: 25, depositAmount: 0, paidAmount: 0, creditedAmount: 0, refundedAmount: 0, balanceAmount: 0, notes: "Original terms", issueDate: "2026-10-01", dueDate: "2026-11-01" } as Invoice;
  render(<InvoiceDialog open invoice={invoice} onOpenChange={mocks.close} />);
  expect(await screen.findByLabelText("Unit price")).toHaveValue(200);
  expect(screen.getByText("Balance Due").parentElement).toHaveTextContent("$0.00");
  expect(screen.getByText("Total").parentElement).toHaveTextContent("$425.00");
  fireEvent.change(screen.getByLabelText("Notes"), { target: { value: "Preserve the void history" } });
  fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
  await waitFor(() => expect(mocks.updateInvoice).toHaveBeenCalledWith("voided-1", { expectedEditVersion: "a".repeat(64), notes: "Preserve the void history" }));
  expect(invoice.lineItems[0]).toMatchObject({ quantity: 2, unitPrice: 200 });
});

it("shows customer credits separately from cash and refunds without reopening the retained balance", async () => {
  const invoice = { id: "credit-1", editVersion: "a".repeat(64), jobId: "job-1", status: "Partial", lineItems: [{ id: "line-1", description: "Installation", category: "Labor", quantity: 1, unitPrice: 500 }], total: 500, taxAmount: 0, discountAmount: 0, depositAmount: 25, paidAmount: 100, creditedAmount: 150, refundedAmount: 40, balanceAmount: 225, notes: "", issueDate: "2026-10-01", dueDate: "2026-11-01" } as Invoice;
  render(<InvoiceDialog open invoice={invoice} onOpenChange={mocks.close} />);
  expect(await screen.findByText("Recorded customer credits")).toBeInTheDocument();
  expect(screen.getByText("Recorded customer credits").parentElement).toHaveTextContent("$150.00");
  expect(screen.getByText("Recorded cash payments").parentElement).toHaveTextContent("$100.00");
  expect(screen.getByText("Recorded cash refunds").parentElement).toHaveTextContent("$40.00");
  expect(screen.getByText("Balance Due").parentElement).toHaveTextContent("$225.00");
  for (const field of ["Line description", "Line category", "Quantity", "Unit price", "Deposit ($)", "Status", "Issue Date", "Due Date"]) expect(screen.getByLabelText(field)).toBeDisabled();
  expect(screen.getByText(/Invoice terms are read-only/)).toBeInTheDocument();
  expect(screen.getByLabelText("Notes")).toBeEnabled();
  fireEvent.change(screen.getByLabelText("Notes"), { target: { value: "Explain the retained credit" } });
  fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
  await waitFor(() => expect(mocks.updateInvoice).toHaveBeenCalledWith("credit-1", { expectedEditVersion: "a".repeat(64), notes: "Explain the retained credit" }));
});

it("restores keyboard focus to the button that opened this programmatic dialog", async () => {
  function Launcher() {
    const [open, setOpen] = useState(false);
    return <><button onClick={() => setOpen(true)}>Open invoice editor</button><InvoiceDialog open={open} presetJobId="job-1" onOpenChange={setOpen} /></>;
  }
  render(<Launcher />);
  const opener = screen.getByRole("button", { name: "Open invoice editor" });
  opener.focus();
  fireEvent.click(opener);
  const dialog = await screen.findByRole("dialog");
  expect(dialog).toContainElement(document.activeElement as HTMLElement);
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  await waitFor(() => expect(opener).toHaveFocus());
});

const savedInvoice = (patch: Partial<Invoice> = {}): Invoice => ({ id: "saved-1", editVersion: "a".repeat(64), jobId: "job-1", status: "Sent", lineItems: [{ id: "saved-line", description: "Original work", category: "Labor", quantity: 1, unitPrice: 100 }], total: 100, taxAmount: 0, discountAmount: 0, depositAmount: 0, paidAmount: 0, creditedAmount: 0, refundedAmount: 0, balanceAmount: 100, notes: "Original notes", issueDate: "2026-10-01", dueDate: "2026-11-01", ...patch } as Invoice);
it("saves notes alone on a settled legacy invoice with an unset due date and retained total", async () => {
  render(<InvoiceDialog open invoice={savedInvoice({ status: "Credited", dueDate: "", subtotal: 99.99, taxAmount: 10, discountAmount: 10, total: 99.99, creditedAmount: 99.99, balanceAmount: 0 })} onOpenChange={mocks.close} />);
  expect(await screen.findByLabelText("Due Date")).toHaveValue("");
  expect(screen.getByText("Subtotal").parentElement).toHaveTextContent("$99.99");
  expect(screen.getByText("Total").parentElement).toHaveTextContent("$99.99");
  expect(screen.getByText("Balance Due").parentElement).toHaveTextContent("$0.00");
  fireEvent.change(screen.getByLabelText("Notes"), { target: { value: "Retained historical note" } });
  fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
  await waitFor(() => expect(mocks.updateInvoice).toHaveBeenCalledWith("saved-1", { expectedEditVersion: "a".repeat(64), notes: "Retained historical note" }));
});

it("shows a retained safe accounting warning without replacing confirmed financial values", async () => {
  render(<InvoiceDialog open invoice={savedInvoice({ accountingReviewWarning: "The confirmed cash and credit amounts were retained for accounting review.", paidAmount: 20, balanceAmount: 80, paidAt: "2026-12-10", paymentReference: "FIN03-CREDIT-CASH500" })} onOpenChange={mocks.close} />);
  expect(await screen.findByRole("alert")).toHaveTextContent(/retained for accounting review/);
  expect(screen.getByText("Balance Due").parentElement).toHaveTextContent("$80.00");
  expect(screen.getByText("2026-12-10")).toBeInTheDocument();
  expect(screen.getByText("FIN03-CREDIT-CASH500")).toBeInTheDocument();
});

it("blocks an existing invoice without a saved version and explains how to recover", async () => {
  render(<InvoiceDialog open invoice={savedInvoice({ editVersion: undefined })} onOpenChange={mocks.close} />);
  expect(await screen.findByLabelText("Notes")).toHaveValue("Original notes");
  expect(screen.getByRole("button", { name: "Save Changes" })).toBeDisabled();
  expect(screen.getByText(/Refresh the saved invoice before saving/)).toBeInTheDocument();
  expect(mocks.updateInvoice).not.toHaveBeenCalled();
});

it("keeps the opened version and unsaved draft when another client refreshes the saved invoice", async () => {
  const original = savedInvoice();
  const newer = savedInvoice({ editVersion: "b".repeat(64), notes: "Other owner's notes", paidAmount: 50, balanceAmount: 50 });
  mocks.updateInvoice.mockRejectedValueOnce(Object.assign(new Error("The invoice changed after you opened it."), { status: 409 }));
  const { rerender } = render(<InvoiceDialog open invoice={original} onOpenChange={mocks.close} />);
  fireEvent.change(await screen.findByLabelText("Notes"), { target: { value: "My unsaved review" } });
  rerender(<InvoiceDialog open invoice={newer} onOpenChange={mocks.close} />);
  expect(screen.getByLabelText("Notes")).toHaveValue("My unsaved review");
  expect(screen.getByText("Balance Due").parentElement).toHaveTextContent("$100.00");
  fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
  await waitFor(() => expect(mocks.updateInvoice).toHaveBeenCalledWith("saved-1", { expectedEditVersion: "a".repeat(64), notes: "My unsaved review" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(/draft.*kept/i);
  expect(screen.getByRole("alert")).toHaveTextContent(/Refresh.*review/i);
  expect(screen.getByLabelText("Notes")).toHaveValue("My unsaved review");
  expect(mocks.refetchInvoices).not.toHaveBeenCalled();
});

it("adopts a new saved version only after explicit refresh and discard confirmation", async () => {
  const original = savedInvoice();
  const newer = savedInvoice({ editVersion: "b".repeat(64), notes: "Other owner's notes", paidAmount: 50, balanceAmount: 50 });
  mocks.refetchInvoices.mockResolvedValue({ data: [newer] });
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  render(<InvoiceDialog open invoice={original} onOpenChange={mocks.close} />);
  fireEvent.change(await screen.findByLabelText("Notes"), { target: { value: "My unsaved review" } });
  fireEvent.click(screen.getByRole("button", { name: "Refresh saved invoice" }));
  expect(confirm).toHaveBeenCalled();
  expect(mocks.refetchInvoices).not.toHaveBeenCalled();
  expect(screen.getByLabelText("Notes")).toHaveValue("My unsaved review");
  confirm.mockReturnValue(true);
  fireEvent.click(screen.getByRole("button", { name: "Refresh saved invoice" }));
  await waitFor(() => expect(screen.getByLabelText("Notes")).toHaveValue("Other owner's notes"));
  expect(screen.getByText("Balance Due").parentElement).toHaveTextContent("$50.00");
  fireEvent.change(screen.getByLabelText("Notes"), { target: { value: "Reviewed current version" } });
  fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
  await waitFor(() => expect(mocks.updateInvoice).toHaveBeenCalledWith("saved-1", { expectedEditVersion: "b".repeat(64), notes: "Reviewed current version" }));
});

it("keeps the draft and opened version when a failed refresh returns cached invoice data", async () => {
  mocks.refetchInvoices.mockResolvedValue({ isError: true, data: [savedInvoice({ editVersion: "b".repeat(64), notes: "Cached different version" })] });
  vi.spyOn(window, "confirm").mockReturnValue(true);
  render(<InvoiceDialog open invoice={savedInvoice()} onOpenChange={mocks.close} />);
  fireEvent.change(await screen.findByLabelText("Notes"), { target: { value: "Keep this draft" } });
  fireEvent.click(screen.getByRole("button", { name: "Refresh saved invoice" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(/could not.*refresh|refresh.*failed/i);
  expect(screen.getByLabelText("Notes")).toHaveValue("Keep this draft");
  fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
  await waitFor(() => expect(mocks.updateInvoice).toHaveBeenCalledWith("saved-1", { expectedEditVersion: "a".repeat(64), notes: "Keep this draft" }));
});
