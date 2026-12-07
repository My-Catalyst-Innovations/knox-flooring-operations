import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
const fixture = vi.hoisted(() => ({ role: "owner", fetch: vi.fn() }));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: { id: "tester", role: fixture.role } }) }));
vi.mock("@workspace/api-client-react", () => ({ customFetch: fixture.fetch }));
vi.mock("wouter", () => ({ useLocation: () => ["/ai-operations", vi.fn()] }));
import AIOperations from "./ai-operations";
afterEach(cleanup);
describe("role-safe briefing cards", () => {
  it("renders omitted financial metrics without treating them as zero, and removes cached owner results on preview", async () => {
    fixture.role = "owner";
    fixture.fetch.mockResolvedValue({ executiveSummary: "Private owner readout", priorities: [], handoffs: [], opportunities: [], risks: [], confidence: "high", mode: "fallback", generatedAt: "2026-12-07T12:00:00Z", metrics: { activeJobs: 2, materialExceptions: 0, openInvoiceBalance: 4321, overdueInvoices: 1 } });
    const { rerender } = render(<AIOperations />);
    fireEvent.click(screen.getByRole("button", { name: "Build today’s briefing" }));
    expect(await screen.findByText("$4,321")).toBeInTheDocument();
    fixture.role = "operations"; rerender(<AIOperations />);
    expect(screen.queryByText("Private owner readout")).not.toBeInTheDocument();
    expect(screen.queryByText("$4,321")).not.toBeInTheDocument();
    fixture.fetch.mockResolvedValue({ executiveSummary: "Operational readout", priorities: [], handoffs: [], opportunities: [], risks: [], confidence: "high", mode: "fallback", generatedAt: "2026-12-07T12:00:00Z", metrics: { activeJobs: 2, materialExceptions: 0 } });
    fireEvent.click(screen.getByRole("button", { name: "Build today’s briefing" }));
    expect(await screen.findByText("Operational readout")).toBeInTheDocument();
    expect(screen.queryByText("Open balance")).not.toBeInTheDocument();
    expect(screen.queryByText("Overdue invoices")).not.toBeInTheDocument();
    expect(screen.getByText("Active jobs")).toBeInTheDocument();
  });
});
