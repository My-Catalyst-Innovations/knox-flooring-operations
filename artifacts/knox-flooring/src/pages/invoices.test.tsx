import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import Invoices from "./invoices";
import type { Invoice } from "@/lib/types";

const state = vi.hoisted(() => ({ invoices: [] as Invoice[] }));
vi.mock("@/hooks/use-store", () => ({ useStore: () => ({ invoices: state.invoices, queryState: { invoices: {} }, deleteInvoice: vi.fn() }) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/hooks/use-url-state", () => ({ useUrlState: (_key: string, initial: unknown) => [initial, vi.fn()], useQueryControls: () => ({ params: new URLSearchParams(), update: vi.fn() }) }));
vi.mock("@/hooks/use-create-context", () => ({ useCreateContext: () => ({}) }));
vi.mock("@/components/layout/DataBoundary", () => ({ DataBoundary: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("@/components/invoices/InvoiceDialog", () => ({ InvoiceDialog: () => null }));
afterEach(cleanup);

const invoice = (patch: Partial<Invoice>): Invoice => ({ id: "invoice-1", invoiceNumber: "INV-1", jobId: "job-1", jobNumber: "J-1", customerName: "Fictional customer", lineItems: [], total: 1000, depositAmount: 100, paidAmount: 200, creditedAmount: 250, refundedAmount: 40, balanceAmount: 450, status: "Partial", issueDate: "2026-12-01", dueDate: "2026-12-31", ...patch } as Invoice);
function card(title: string) { return within(screen.getByText(title).closest("[data-slot=card]") ?? screen.getByText(title).parentElement!.parentElement!); }

describe("invoice collection summaries", () => {
  it("reports cash and applied credits separately with correct outstanding debt", () => {
    state.invoices = [invoice({}), invoice({ id: "invoice-2", invoiceNumber: "INV-2", total: 150, depositAmount: 0, paidAmount: 0, creditedAmount: 150, refundedAmount: 0, balanceAmount: 0, status: "Credited" }), invoice({ id: "invoice-3", invoiceNumber: "INV-3", total: 800, depositAmount: 0, paidAmount: 0, creditedAmount: 0, refundedAmount: 0, balanceAmount: 0, status: "Voided" })];
    render(<Invoices />);
    expect(card("Cash collected").getByText("$260.00")).toBeInTheDocument();
    expect(card("Cash collected").getByText(/less \$40\.00 in cash refunds/)).toBeInTheDocument();
    expect(card("Credits applied").getByText("$400.00")).toBeInTheDocument();
    expect(card("Outstanding").getByText("$450.00")).toBeInTheDocument();
    expect(screen.getAllByText(/Customer credit.*250.00/)).toHaveLength(2);
  });
  it("defaults missing legacy credit fields to zero without counting them as cash", () => {
    state.invoices = [invoice({ total: 300, depositAmount: 0, paidAmount: 50, creditedAmount: undefined, refundedAmount: 0, balanceAmount: 250 })];
    render(<Invoices />);
    expect(card("Cash collected").getByText("$50.00")).toBeInTheDocument();
    expect(card("Credits applied").getByText("$0.00")).toBeInTheDocument();
  });
  it("counts past recorded refunds even when a legacy invoice omits its original cash", () => {
    state.invoices = [invoice({}), invoice({ id: "invoice-2", depositAmount: 0, paidAmount: 0, creditedAmount: 0, refundedAmount: 60, balanceAmount: 0, status: "Refunded" })];
    render(<Invoices />);
    expect(card("Cash collected").getByText("$200.00")).toBeInTheDocument();
    expect(card("Cash collected").getByText(/less \$100\.00 in cash refunds/)).toBeInTheDocument();
  });
});
