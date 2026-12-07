import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const fixture = vi.hoisted(() => ({ role: "sales", report: {} as any, operation: vi.fn() }));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: { id: "tester", role: fixture.role } }) }));
vi.mock("@/lib/operations", () => ({ operation: fixture.operation, useRefreshOperations: () => vi.fn(), useOperation: () => ({ data: fixture.report, isLoading: false, isError: false, error: null, refetch: vi.fn() }) }));
vi.mock("@/hooks/use-url-state", () => ({ useUrlState: (_key: string, initial: unknown) => [initial, vi.fn()] }));
vi.mock("@/hooks/use-unsaved-changes", () => ({ useUnsavedForm: () => ({ reset: vi.fn(), confirmDiscard: () => true }) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
import SalesPerformance from "./sales-performance";
beforeEach(() => {
  fixture.role = "sales";
  fixture.report = { scope: "assigned", jobs: [], proposals: [], salespeople: [{ id: "mine", name: "Assigned Rep", email: "mine@example.invalid", active: true, commissionRate: 5 }], settings: { commissionBasis: "Gross Profit", defaultCommissionRate: 5 } };
});
afterEach(cleanup);
describe("assigned sales report presentation", () => {
  it("shows assigned performance without company claims or compensation editing controls", () => {
    render(<SalesPerformance />);
    expect(screen.getByText("Assigned sales performance")).toBeInTheDocument();
    expect(screen.queryByText("Team total")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add Rep" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit Assigned Rep" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove Assigned Rep" })).not.toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: "Actions" })).not.toBeInTheDocument();
  });
  it("explains a missing or ambiguous sales-account link", () => {
    fixture.report = { ...fixture.report, scope: "unlinked", salespeople: [] };
    render(<SalesPerformance />);
    expect(screen.getByRole("status")).toHaveTextContent("not linked to one unique salesperson");
    expect(screen.getByRole("status")).toHaveTextContent("match your sign-in email");
  });
  it("retains owner management and team-report labels", () => {
    fixture.role = "owner"; fixture.report.scope = "company";
    render(<SalesPerformance />);
    expect(screen.getByText("Leaderboard")).toBeInTheDocument();
    expect(screen.getByText("Team total")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add Rep" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit Assigned Rep" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove Assigned Rep" })).toBeInTheDocument();
  });
});
