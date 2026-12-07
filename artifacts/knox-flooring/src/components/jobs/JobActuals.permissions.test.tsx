import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { JobActuals } from "./JobActuals";

const state = vi.hoisted(() => ({ role: "sales", usage: [] as any[], save: vi.fn(), request: vi.fn() }));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: { role: state.role } }) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("./JobAccounting", () => ({ JobAccounting: () => null }));
vi.mock("@/components/inventory/WarehouseBinSelect", () => ({ useWarehouseBins: () => ({ data: [] }), ProductBinSelect: () => null }));
vi.mock("@/lib/operations", () => ({
  operation: state.request, useRefreshOperations: () => vi.fn(), currency: (n: number) => `$${n.toFixed(2)}`, quantity: (n: number) => String(n),
  useOperation: (path: string) => ({ data: path.endsWith("/material-usage") ? state.usage : path.endsWith("/entry-context") ? { crews: [], callbacks: [], materials: [], bookings: [] } : [], isLoading: false, isPending: false }),
}));
const job = { id: "job", jobNumber: "J-1", revision: 3, financialAccess: "restricted", estLaborHours: 10, materialEstimate: null } as any;
beforeEach(() => {
  vi.clearAllMocks(); state.role = "sales"; state.save.mockResolvedValue(undefined);
  state.usage = [{ id: "usage", material: "Carpet", quantity: 5, cost: null, notes: "", financialAccess: "restricted" }];
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
it("shows restricted material costs without inventing zero and prevents an unrelated Sales usage edit", () => {
  render(<JobActuals job={job} updateJob={state.save} />);
  expect(screen.getByText(/Cost restricted/)).toBeInTheDocument();
  expect(screen.queryByText("$0.00")).toBeNull();
  expect(screen.getByRole("button", { name: "Log usage" })).toBeDisabled();
  expect(screen.queryByRole("button", { name: /Delete usage/ })).toBeNull();
});
it("preserves operational person-hour editing without sending restricted material estimates", async () => {
  render(<JobActuals job={job} updateJob={state.save} />);
  fireEvent.click(screen.getByRole("button", { name: "Edit estimates" }));
  expect(screen.queryByLabelText("Estimated material cost ($)")).toBeNull();
  fireEvent.change(screen.getByLabelText("Estimated person-hours"), { target: { value: "12" } });
  fireEvent.click(screen.getByRole("button", { name: "Save estimates" }));
  await waitFor(() => expect(state.save).toHaveBeenCalledWith("job", { estLaborHours: 12, revision: 3 }));
});
it("keeps Operations warehouse cost visibility while restricting internal job forecasts", () => {
  state.role = "operations"; state.usage[0].cost = 240;
  render(<JobActuals job={job} updateJob={state.save} />);
  expect(screen.getAllByText(/\$240\.00/).length).toBeGreaterThan(0);
  expect(screen.getByRole("button", { name: "Log usage" })).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "Edit estimates" }));
  expect(screen.queryByLabelText("Estimated material cost ($)")).toBeNull();
});
