import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InvoiceDialog } from "./InvoiceDialog";
import type { Invoice } from "@/lib/types";

const mocks = vi.hoisted(() => ({ addInvoice: vi.fn(), updateInvoice: vi.fn(), close: vi.fn(), user: { id: "owner-one", role: "owner", actualRole: "owner", workspaceScope: "company-one" } }));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: mocks.user }) }));
vi.mock("@/hooks/use-store", () => ({ useStore: () => ({ jobs: [{ id: "job-1", jobNumber: "J-100", customerName: "Customer", flooringType: "Carpet", estRevenue: 1234.56, laborEstimate: 300, materialEstimate: 400 }], addInvoice: mocks.addInvoice, updateInvoice: mocks.updateInvoice }) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
beforeEach(() => { sessionStorage.clear(); mocks.user = { id: "owner-one", role: "owner", actualRole: "owner", workspaceScope: "company-one" }; vi.clearAllMocks(); mocks.addInvoice.mockReset(); mocks.updateInvoice.mockReset(); vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("invoice editor", () => {
  it("retains an in-flight request before the first response, including remount during the request", async () => {
    mocks.addInvoice.mockImplementationOnce(() => new Promise(() => {})).mockResolvedValueOnce({ id: "saved" });
    const first = render(<InvoiceDialog open presetJobId="job-1" onOpenChange={mocks.close} />);
    fireEvent.click(await screen.findByRole("button", { name: "Create Invoice" }));
    await waitFor(() => expect(mocks.addInvoice).toHaveBeenCalledTimes(1));
    const sent = structuredClone(mocks.addInvoice.mock.calls[0][0]);
    first.unmount();
    render(<InvoiceDialog open presetJobId="job-1" onOpenChange={mocks.close} />);
    fireEvent.click(await screen.findByRole("button", { name: "Retry exact invoice request" }));
    await waitFor(() => expect(mocks.addInvoice).toHaveBeenCalledTimes(2));
    expect(mocks.addInvoice.mock.calls[1][0]).toEqual(sent);
  });
  it("does not send when session storage cannot retain the request", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Quota exceeded"); });
    render(<InvoiceDialog open presetJobId="job-1" onOpenChange={mocks.close} />);
    fireEvent.click(await screen.findByRole("button", { name: "Create Invoice" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("invoice was not sent");
    expect(mocks.addInvoice).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Notes")).toBeEnabled();
  });
  it("isolates retained details when switching actors and restores them only for the original actor", async () => {
    mocks.addInvoice.mockRejectedValue(new Error("Lost response"));
    const view = render(<InvoiceDialog open presetJobId="job-1" onOpenChange={mocks.close} />);
    fireEvent.change(await screen.findByLabelText("Notes"), { target: { value: "Owner one's private invoice" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Invoice" }));
    await screen.findByRole("button", { name: "Retry exact invoice request" });
    mocks.user = { ...mocks.user, id: "owner-two" };
    view.rerender(<InvoiceDialog open presetJobId="job-1" onOpenChange={mocks.close} />);
    expect(await screen.findByLabelText("Notes")).toHaveValue("");
    expect(screen.queryByRole("button", { name: "Retry exact invoice request" })).not.toBeInTheDocument();
    mocks.user = { ...mocks.user, id: "owner-one" };
    view.rerender(<InvoiceDialog open presetJobId="job-1" onOpenChange={mocks.close} />);
    expect(await screen.findByRole("button", { name: "Retry exact invoice request" })).toBeEnabled();
    expect(screen.getByLabelText("Notes")).toHaveValue("Owner one's private invoice");
  });
  it.each([400, 401, 409])("retains an ambiguous reloaded request even when its replay receives HTTP %s", async (status) => {
    mocks.addInvoice.mockRejectedValueOnce(new Error("Lost response")).mockRejectedValueOnce(Object.assign(new Error("Job no longer accepts edits"), { name: "ApiError", status }));
    const first = render(<InvoiceDialog open presetJobId="job-1" onOpenChange={mocks.close} />);
    fireEvent.click(await screen.findByRole("button", { name: "Create Invoice" }));
    await screen.findByRole("button", { name: "Retry exact invoice request" });first.unmount();
    const next = render(<InvoiceDialog open presetJobId="job-1" onOpenChange={mocks.close} />);
    fireEvent.click(await screen.findByRole("button", { name: "Retry exact invoice request" }));
    await screen.findByText("Job no longer accepts edits");next.unmount();
    render(<InvoiceDialog open presetJobId="job-1" onOpenChange={mocks.close} />);
    expect(await screen.findByRole("button", { name: "Retry exact invoice request" })).toBeEnabled();
    expect(screen.getByLabelText("Notes")).toBeDisabled();
  });
  it("restores an unresolved create after a full component remount and retries the exact durable intent", async () => {
    mocks.addInvoice.mockRejectedValueOnce(new Error("Response lost after commit")).mockResolvedValueOnce({ id: "saved-invoice" });
    const first = render(<InvoiceDialog open presetJobId="job-1" onOpenChange={mocks.close} />);
    fireEvent.change(await screen.findByLabelText("Notes"), { target: { value: "Retain my exact invoice" } });
    fireEvent.change(screen.getByLabelText("Unit price"), { target: { value: "37.25" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Invoice" }));
    await screen.findByRole("button", { name: "Retry exact invoice request" });
    const sent = structuredClone(mocks.addInvoice.mock.calls[0][0]);
    first.unmount();
    render(<InvoiceDialog open presetJobId="job-1" onOpenChange={mocks.close} />);
    const retry = await screen.findByRole("button", { name: "Retry exact invoice request" });
    expect(screen.getByLabelText("Notes")).toHaveValue("Retain my exact invoice");
    expect(screen.getByLabelText("Notes")).toBeDisabled();
    expect(screen.getByLabelText("Unit price")).toHaveValue(37.25);
    fireEvent.click(retry);
    await waitFor(() => expect(mocks.addInvoice).toHaveBeenCalledTimes(2));
    expect(mocks.addInvoice.mock.calls[1][0]).toEqual(sent);
    await waitFor(() => expect(mocks.close).toHaveBeenCalledWith(false));
  });
  it("keeps the opened version across refetch and retains the draft on a stale-edit conflict", async () => {
    const old = { id: "invoice-1", jobId: "job-1", status: "Draft", updatedAt: "2026-11-30T10:00:00.000Z", lineItems: [{ id: "line-1", description: "Installation", category: "Labor", quantity: 1, unitPrice: 80 }], taxAmount: 0, discountAmount: 0, depositAmount: 0, paidAmount: 0, notes: "Original note", issueDate: "2026-11-01", dueDate: "2026-12-01" } as Invoice;
    const { rerender } = render(<InvoiceDialog open invoice={old} onOpenChange={mocks.close} />);
    fireEvent.change(await screen.findByLabelText("Unit price"), { target: { value: "81" } });
    rerender(<InvoiceDialog open invoice={{ ...old, notes: "Newer note from other editor", updatedAt: "2026-11-30T10:01:00.000Z" }} onOpenChange={mocks.close} />);
    mocks.updateInvoice.mockRejectedValueOnce(new Error("This invoice changed. Reload and review the newer invoice before trying again."));
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Reload and review");
    expect(mocks.updateInvoice).toHaveBeenCalledWith("invoice-1", expect.objectContaining({ expectedUpdatedAt: old.updatedAt, notes: "Original note", lineItems: [expect.objectContaining({ unitPrice: 81 })] }));
    expect(screen.getByLabelText("Unit price")).toHaveValue(81);
    expect(screen.getByLabelText("Notes")).toHaveValue("Original note");
    expect(mocks.close).not.toHaveBeenCalled();
  });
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
    const invoice = { id: "invoice-1", jobId: "job-1", status: "Partial", lineItems: [{ id: "line-1", description: "Installation", category: "Labor", quantity: 1, unitPrice: 1234.56 }], taxAmount: 50, discountAmount: 20, depositAmount: 100, paidAmount: 300, notes: "", issueDate: "2026-10-01", dueDate: "2026-11-01" } as Invoice;
    render(<InvoiceDialog open invoice={invoice} onOpenChange={mocks.close} />);
    expect(await screen.findByText("$1,264.56")).toBeInTheDocument();
    expect(screen.getByText("$864.56")).toBeInTheDocument();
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
  it("freezes an uncertain ordinary create with exact details and prevents accidental discard", async () => {
    mocks.addInvoice.mockRejectedValue(new Error("Connection interrupted"));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<InvoiceDialog open presetJobId="job-1" onOpenChange={mocks.close} />);
    fireEvent.change(await screen.findByLabelText("Notes"), { target: { value: "Keep these terms" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Invoice" }));
    expect(await screen.findByText("Connection interrupted")).toHaveAttribute("role", "alert");
    expect(screen.getByLabelText("Notes")).toHaveValue("Keep these terms");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByLabelText("Notes")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(confirm).not.toHaveBeenCalled();
    expect(mocks.close).not.toHaveBeenCalled();
  });
  it("retries an ordinary invoice with the identical UUID and payload after a lost response", async () => {
    mocks.addInvoice.mockRejectedValueOnce(new Error("Response lost after acceptance")).mockResolvedValueOnce({ id: "invoice-one" });
    render(<InvoiceDialog open presetJobId="job-1" onOpenChange={mocks.close} />);
    fireEvent.change(await screen.findByLabelText("Unit price"), { target: { value: "37.25" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Invoice" }));
    const retry = await screen.findByRole("button", { name: "Retry exact invoice request" });
    const original = structuredClone(mocks.addInvoice.mock.calls[0][0]);
    expect(original.requestKey).toMatch(/^[a-f0-9-]{36}$/);
    expect(original).not.toHaveProperty("expectedCutoverRevision");
    expect(screen.getByLabelText("Unit price")).toBeDisabled();
    fireEvent.click(retry);
    await waitFor(() => expect(mocks.addInvoice).toHaveBeenCalledTimes(2));
    expect(mocks.addInvoice.mock.calls[1][0]).toEqual(original);
    expect(mocks.close).toHaveBeenCalledWith(false);
  });
  it("does not release an uncertain ordinary save after a later authorization rejection", async () => {
    mocks.addInvoice.mockRejectedValueOnce(new Error("Lost response"))
      .mockRejectedValueOnce(Object.assign(new Error("Session expired"), { name: "ApiError", status: 401 }))
      .mockResolvedValueOnce({ id: "invoice-one" });
    render(<InvoiceDialog open presetJobId="job-1" onOpenChange={mocks.close} />);
    fireEvent.click(await screen.findByRole("button", { name: "Create Invoice" }));
    fireEvent.click(await screen.findByRole("button", { name: "Retry exact invoice request" }));
    expect(await screen.findByText("Session expired")).toHaveAttribute("role", "alert");
    expect(screen.getByLabelText("Notes")).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Retry exact invoice request" }));
    await waitFor(() => expect(mocks.addInvoice).toHaveBeenCalledTimes(3));
    expect(mocks.addInvoice.mock.calls[1][0]).toEqual(mocks.addInvoice.mock.calls[0][0]);
    expect(mocks.addInvoice.mock.calls[2][0]).toEqual(mocks.addInvoice.mock.calls[0][0]);
  });
  it("allows correction after a first definitive ordinary validation rejection and gives the corrected attempt a new key", async () => {
    mocks.addInvoice.mockRejectedValueOnce(Object.assign(new Error("Correct the due date"), { name: "ApiError", status: 400 })).mockResolvedValueOnce({ id: "invoice-two" });
    render(<InvoiceDialog open presetJobId="job-1" onOpenChange={mocks.close} />);
    fireEvent.click(await screen.findByRole("button", { name: "Create Invoice" }));
    await screen.findByText(/no new invoice was saved by this attempt/);
    expect(screen.getByLabelText("Notes")).toBeEnabled();
    fireEvent.change(screen.getByLabelText("Notes"), { target: { value: "Corrected review" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Invoice" }));
    await waitFor(() => expect(mocks.addInvoice).toHaveBeenCalledTimes(2));
    expect(mocks.addInvoice.mock.calls[1][0].requestKey).not.toBe(mocks.addInvoice.mock.calls[0][0].requestKey);
    expect(mocks.addInvoice.mock.calls[1][0].notes).toBe("Corrected review");
  });
  it("starts a distinct key for an intentional second invoice with the same information", async () => {
    mocks.addInvoice.mockResolvedValue({ id: "invoice-one" });
    const props = { open: true, presetJobId: "job-1", onOpenChange: mocks.close };
    const { rerender } = render(<InvoiceDialog {...props} />);
    fireEvent.click(await screen.findByRole("button", { name: "Create Invoice" }));
    await waitFor(() => expect(mocks.close).toHaveBeenCalledWith(false));
    rerender(<InvoiceDialog {...props} open={false} />);
    rerender(<InvoiceDialog {...props} />);
    fireEvent.click(await screen.findByRole("button", { name: "Create Invoice" }));
    await waitFor(() => expect(mocks.addInvoice).toHaveBeenCalledTimes(2));
    expect(mocks.addInvoice.mock.calls[1][0].requestKey).not.toBe(mocks.addInvoice.mock.calls[0][0].requestKey);
  });
});
