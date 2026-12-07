import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Invoices from "./invoices";

const state = vi.hoisted(() => ({ confirm: vi.fn(), invoices: [] as any[], search: "" }));
vi.mock("@/hooks/use-store", () => ({ useStore: () => ({
  jobs: [{ id: "job", jobNumber: "J-1", customerName: "Fictional customer", flooringType: "Carpet", estRevenue: 100 }], invoices: state.invoices,
  queryState: { invoices: { data: state.invoices, isLoading: false, isError: false }, jobs: { isLoading: false } },
  addInvoice: vi.fn(), updateInvoice: vi.fn(), deleteInvoice: vi.fn(),
}) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/hooks/use-create-context", () => ({ useCreateContext: () => ({ refs: {}, loading: false }) }));
vi.mock("@/components/invoices/InvoiceAccountingButton", () => ({ InvoiceAccountingButton: () => null }));
vi.mock("@/hooks/use-url-state", async () => {
  const { useState } = await import("react");
  return { useUrlState: (_key: string, fallback: string) => useState(fallback), useQueryControls: () => ({ params: new URLSearchParams(state.search), update: vi.fn() }) };
});
vi.mock("wouter", () => ({ Link: ({ children, href }: any) => <a href={href}>{children}</a>, useSearch: () => state.search }));
beforeEach(() => {
  vi.clearAllMocks(); state.search = ""; state.confirm.mockReturnValue(false);
  state.invoices = [{ id: "invoice", invoiceNumber: "INV-1", jobId: "job", jobNumber: "J-1", customerName: "Fictional customer", status: "Draft", total: 100, depositAmount: 0, paidAmount: 0, refundedAmount: 0, balanceAmount: 100, lineItems: [{ id: "line", description: "Installation", category: "Labor", quantity: 1, unitPrice: 100 }], notes: "", issueDate: "2026-12-07", dueDate: "2026-12-14" }];
  vi.stubGlobal("confirm", state.confirm);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it.each(["Escape", "Cancel", "Close"])("restores the New Invoice opener after %s with the real invoice dialog", async action => {
  render(<Invoices />);
  const trigger = screen.getByRole("button", { name: "New Invoice" }); trigger.focus(); fireEvent.click(trigger);
  const dialog = await screen.findByRole("dialog", { name: "New Invoice" });
  await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
  if (action === "Escape") fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  else fireEvent.click(screen.getByRole("button", { name: action }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(trigger).toHaveFocus());
});
it("keeps a rejected discard inside the dialog and returns to the edit opener only after confirmation", async () => {
  render(<Invoices />);
  const trigger = screen.getByRole("button", { name: "INV-1" }); trigger.focus(); fireEvent.click(trigger);
  const notes = await screen.findByLabelText("Notes"); notes.focus(); fireEvent.change(notes, { target: { value: "Keep this draft" } });
  fireEvent.keyDown(notes, { key: "Escape" });
  expect(state.confirm).toHaveBeenCalledOnce(); expect(screen.getByRole("dialog")).toBeInTheDocument(); expect(notes).toHaveValue("Keep this draft");
  expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
  state.confirm.mockReturnValue(true); fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(trigger).toHaveFocus());
});
it("uses a stable page control when an invoice is opened directly by URL", async () => {
  state.search = "?create=1"; render(<Invoices />);
  await screen.findByRole("dialog", { name: "New Invoice" });
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "New Invoice" })).toHaveFocus());
});
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: { id: "focus-owner", role: "owner", actualRole: "owner", workspaceScope: "focus-company" } }) }));
