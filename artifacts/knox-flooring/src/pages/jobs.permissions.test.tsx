import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Jobs from "./jobs";

const state = vi.hoisted(() => ({ user: { role: "sales", email: "alpha@example.invalid" }, jobs: [] as any[], save: vi.fn(), add: vi.fn() }));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: state.user }) }));
vi.mock("@/hooks/use-store", () => ({ useStore: () => ({
  jobs: state.jobs, salespeople: [{ id: "alpha", name: "Alpha", email: "alpha@example.invalid", active: true }, { id: "beta", name: "Beta", email: "beta@example.invalid", active: true }],
  queryState: { jobs: { data: state.jobs, isLoading: false, isError: false, refetch: vi.fn() } }, updateJob: state.save, addJob: state.add, deleteJob: vi.fn(),
}) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/lib/operations", () => ({ useOperation: () => ({ data: [] }) }));
vi.mock("@/hooks/use-create-context", () => ({ useCreateContext: () => ({ loading: false, key: "", found: false }) }));
vi.mock("@/hooks/use-unsaved-changes", () => ({ useUnsavedForm: () => ({ reset: vi.fn(), confirmDiscard: () => true }) }));
vi.mock("@/hooks/use-url-state", async () => {
  const { useState } = await import("react");
  return { useUrlState: (_key: string, fallback: string) => useState(fallback), useQueryControls: () => ({ params: new URLSearchParams(), update: vi.fn() }) };
});
vi.mock("wouter", () => ({ Link: ({ href, children }: any) => <a href={href}>{children}</a> }));
beforeEach(() => {
  vi.clearAllMocks(); state.save.mockResolvedValue(undefined);
  state.user = { role: "sales", email: "alpha@example.invalid" };
  state.jobs = [{ id: "job", revision: 3, jobNumber: "J-1", customerName: "Fictional customer", phone: "", email: "", address: "", city: "Knoxville", flooringType: "Carpet", crewAssigned: "Unassigned", salespersonId: "beta", squareFootage: 100, estRevenue: 2000, laborEstimate: null, materialEstimate: null, estGrossProfit: null, grossMarginPct: null, status: "Approved", priorityLevel: "Low", riskLevel: "Low", notes: "Original note", financialAccess: "restricted" }];
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it.each(["sales", "operations"])("%s can save operational details without replacing restricted finances with zero", async role => {
  state.user.role = role; render(<Jobs />);
  expect(screen.getByText(/\$2,000/)).toBeInTheDocument();
  fireEvent.click(screen.getAllByRole("button", { name: "Edit J-1" })[0]);
  expect(screen.getByRole("note")).toHaveTextContent("Internal costs and margins are restricted");
  expect(screen.queryByLabelText("Estimated labor ($)")).toBeNull();
  expect(screen.getByRole("combobox", { name: "Salesperson" })).toBeDisabled();
  fireEvent.change(screen.getByLabelText("Notes"), { target: { value: "Operational correction" } });
  fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
  await waitFor(() => expect(state.save).toHaveBeenCalledOnce());
  const payload = state.save.mock.calls[0][1];
  expect(payload).toMatchObject({ notes: "Operational correction", estRevenue: 2000, revision: 3 });
  for (const key of ["laborEstimate", "materialEstimate", "estGrossProfit", "grossMarginPct", "salespersonId"]) expect(payload).not.toHaveProperty(key);
});
it.each(["owner", "sales"])("%s retains approved assigned cost editing and source arithmetic", async role => {
  state.user.role = role;
  state.jobs[0] = { ...state.jobs[0], salespersonId: "alpha", financialAccess: "full", laborEstimate: 400, materialEstimate: 500 };
  render(<Jobs />); fireEvent.click(screen.getAllByRole("button", { name: "Edit J-1" })[0]);
  fireEvent.change(screen.getByLabelText("Estimated materials ($)"), { target: { value: "600" } });
  fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
  await waitFor(() => expect(state.save).toHaveBeenCalledOnce());
  expect(state.save.mock.calls[0][1]).toMatchObject({ laborEstimate: 400, materialEstimate: 600, estGrossProfit: 1000, grossMarginPct: 50 });
  if (role === "sales") expect(state.save.mock.calls[0][1]).not.toHaveProperty("salespersonId");
});
