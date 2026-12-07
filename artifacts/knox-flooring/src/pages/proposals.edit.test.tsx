import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Proposals from "./proposals";
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: { role: "owner" } }) }));

const mocks = vi.hoisted(() => ({ save: vi.fn(), print: vi.fn(), confirm: vi.fn(), refetch: vi.fn(), records: [] as any[] }));
vi.mock("@/components/proposals/proposal-print", () => ({ openProposalPrint: mocks.print }));
vi.mock("@/hooks/use-store", () => ({ useStore: () => ({
  proposals: mocks.records, jobs: [], products: [{ id: "product-2", name: "Fictional trim", category: "Trim", sku: "TEST-TRIM", unit: "each", price: 50, active: true }], salespeople: [], settings: { companyName: "Fixture" },
  queryState: { proposals: { isLoading: false, isError: false, data: mocks.records, refetch: mocks.refetch } },
  updateProposal: mocks.save, convertProposal: vi.fn(),
}), useCommunications: () => ({ communications: [] }) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/components/layout/Brand", () => ({ CompanyBrand: () => <span>Fixture brand</span> }));
vi.mock("@/components/communications", () => ({ CommunicationsHistory: () => null, EmailComposeDialog: () => null, SmsComposeDialog: () => null }));
vi.mock("wouter", () => ({ Link: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a>, useLocation: () => ["/proposals", vi.fn()] }));
vi.mock("@/hooks/use-url-state", async () => {
  const { useState } = await import("react");
  return { useUrlState: (_key: string, fallback: string) => useState(fallback), useQueryControls: () => ({ params: new URLSearchParams(), update: vi.fn() }) };
});
beforeEach(() => {
  vi.clearAllMocks();
  mocks.records = [{ id: "proposal-1", customerName: "Fictional customer", projectLocation: "Knoxville", flooringType: "Tile", status: "Draft", depositType: "none", depositValue: 0,
    estimatedPrice: 800, revision: 4, lineItems: [{ id: "line-1", productId: "product-1", name: "Fictional tile", unit: "box", quantity: 1, unitPrice: 80 }],
    roomList: [], totalSqFt: 100, paymentTerms: "Custom reviewed terms", createdAt: "2026-12-07T12:00:00Z" }];
  mocks.save.mockReset().mockImplementation(async (id, patch) => {
    const saved = { ...mocks.records.find(row => row.id === id), ...patch, revision: patch.revision + 1 };
    mocks.records = [saved]; return saved;
  });
  mocks.refetch.mockReset().mockImplementation(async () => ({ data: mocks.records }));
  mocks.confirm.mockReturnValue(false); vi.stubGlobal("confirm", mocks.confirm);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
function open() { const view = render(<Proposals />); fireEvent.click(screen.getByRole("button", { name: "Open proposal" })); return view; }

it.each(["0", "-1", ""])("keeps invalid quantity '%s' visible without submitting it", async value => {
  open(); const input = screen.getByLabelText("Quantity for Fictional tile");
  fireEvent.change(input, { target: { value } }); fireEvent.blur(input);
  expect(await screen.findByRole("alert")).toHaveTextContent("quantity greater than zero");
  expect(input).toHaveAttribute("aria-invalid", "true"); expect(mocks.save).not.toHaveBeenCalled();
  expect(input).toHaveValue(value ? Number(value) : null);
});
it("saves a valid quantity with the opened revision and prevents duplicate pending submits", async () => {
  let finish!: (value: any) => void; mocks.save.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  open(); const input = screen.getByLabelText("Quantity for Fictional tile");
  fireEvent.change(input, { target: { value: "2" } }); fireEvent.blur(input);
  expect(input).toBeDisabled(); expect(screen.getByRole("button", { name: "Close" })).toBeDisabled();
  expect(mocks.save).toHaveBeenCalledWith("proposal-1", { revision: 4, lineItems: [expect.objectContaining({ quantity: 2 })] });
  await act(async () => { finish({ ...mocks.records[0], revision: 5, lineItems: [{ ...mocks.records[0].lineItems[0], quantity: 2 }] }); });
  await waitFor(() => expect(input).toBeEnabled()); expect(input).toHaveValue(2);
  fireEvent.blur(input); expect(mocks.save).toHaveBeenCalledOnce();
});
it("does not bless a dirty line with a newer refetched revision and requires confirmed reload", async () => {
  const view = open(); const input = screen.getByLabelText("Quantity for Fictional tile");
  fireEvent.change(input, { target: { value: "3" } });
  mocks.records = [{ ...mocks.records[0], revision: 5, lineItems: [{ ...mocks.records[0].lineItems[0], quantity: 2 }] }];
  view.rerender(<Proposals />);
  expect(screen.getByRole("alert")).toHaveTextContent("changed elsewhere"); expect(input).toHaveValue(3);
  mocks.save.mockRejectedValue(new Error("This record changed. Refresh before saving."));
  fireEvent.blur(input);
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("This record changed"));
  expect(mocks.save).toHaveBeenCalledWith("proposal-1", { revision: 4, lineItems: [expect.objectContaining({ quantity: 3 })] });
  expect(input).toHaveValue(3);
  fireEvent.click(screen.getByRole("button", { name: "Reload proposal" })); expect(mocks.refetch).not.toHaveBeenCalled(); expect(input).toHaveValue(3);
  mocks.confirm.mockReturnValue(true); fireEvent.click(screen.getByRole("button", { name: "Reload proposal" }));
  await waitFor(() => expect(input).toHaveValue(2)); expect(mocks.refetch).toHaveBeenCalledOnce();
});
it("retains custom terms until explicit save and keeps the original revision after refetch", async () => {
  const view = open(); const input = screen.getByPlaceholderText("Custom payment terms");
  fireEvent.change(input, { target: { value: "My unsaved terms" } }); expect(mocks.save).not.toHaveBeenCalled();
  mocks.records = [{ ...mocks.records[0], revision: 5, paymentTerms: "Other owner's terms" }]; view.rerender(<Proposals />);
  mocks.save.mockRejectedValue(new Error("This record changed. Refresh before saving."));
  fireEvent.click(screen.getByRole("button", { name: "Save payment terms" }));
  await waitFor(() => expect(mocks.save).toHaveBeenCalledWith("proposal-1", { revision: 4, paymentTerms: "My unsaved terms" }));
  await waitFor(() => expect(input).toBeEnabled()); expect(input).toHaveValue("My unsaved terms");
});
it("status-only changes carry the displayed proposal revision", async () => {
  open(); fireEvent.click(screen.getByRole("button", { name: "Enable customer link" }));
  await waitFor(() => expect(mocks.save).toHaveBeenCalledWith("proposal-1", { revision: 4, status: "Sent" }));
});
it.each(["Accepted", "Declined", "snapshot"])("keeps %s quantity controls read-only", state => {
  if (state === "snapshot") mocks.records[0].estimateSnapshot = { version: 1 }; else mocks.records[0].status = state;
  open(); expect(screen.queryByLabelText("Quantity for Fictional tile")).not.toBeInTheDocument();
  expect(screen.queryByRole("combobox", { name: "Add from catalog" })).not.toBeInTheDocument();
});
it("prints the selected saved Draft without enabling a public link or saving anything", () => {
  open(); fireEvent.click(screen.getByRole("button", { name: "Print / PDF" }));
  expect(mocks.print).toHaveBeenCalledWith(mocks.records[0], { companyName: "Fixture" }); expect(mocks.save).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText("Quantity for Fictional tile"), { target: { value: "3" } });
  expect(screen.getByRole("button", { name: "Print / PDF" })).toBeDisabled();
});
