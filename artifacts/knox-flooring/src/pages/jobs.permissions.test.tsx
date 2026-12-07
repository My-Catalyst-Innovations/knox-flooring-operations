import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Jobs from "./jobs";

const state = vi.hoisted(() => ({ user: { role: "sales", email: "alpha@example.invalid" }, jobs: [] as any[], crews: [] as any[], save: vi.fn(), add: vi.fn() }));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: state.user }) }));
vi.mock("@/hooks/use-store", () => ({ useStore: () => ({
  jobs: state.jobs, salespeople: [{ id: "alpha", name: "Alpha", email: "alpha@example.invalid", active: true }, { id: "beta", name: "Beta", email: "beta@example.invalid", active: true }],
  queryState: { jobs: { data: state.jobs, isLoading: false, isError: false, refetch: vi.fn() } }, updateJob: state.save, addJob: state.add, deleteJob: vi.fn(),
}) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/lib/operations", () => ({ useOperation: () => ({ data: state.crews }) }));
vi.mock("@/hooks/use-create-context", () => ({ useCreateContext: () => ({ loading: false, key: "", found: false }) }));
vi.mock("@/hooks/use-unsaved-changes", () => ({ useUnsavedForm: () => ({ reset: vi.fn(), confirmDiscard: () => true }) }));
vi.mock("@/hooks/use-url-state", async () => {
  const { useState } = await import("react");
  return { useUrlState: (_key: string, fallback: string) => useState(fallback), useQueryControls: () => ({ params: new URLSearchParams(), update: vi.fn() }) };
});
vi.mock("wouter", () => ({ Link: ({ href, children }: any) => <a href={href}>{children}</a> }));
beforeEach(() => {
  vi.clearAllMocks(); state.save.mockResolvedValue(undefined);
  state.crews = [];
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

it.each(["", "   ", undefined, null])("renders real job list and edit controls with unset imported crew %s without changing it", async crewAssigned => {
  state.user.role = "owner";
  state.jobs[0].crewAssigned = crewAssigned;
  state.crews = [{ name: "", active: true }, { name: "  ", active: true }, { name: null, active: true }, { name: "Fictional crew", active: true }];
  render(<Jobs />);
  expect(screen.getByRole("heading", { name: "Jobs" })).toBeInTheDocument();
  fireEvent.click(screen.getAllByRole("button", { name: "Edit J-1" })[0]);
  expect(screen.getByRole("dialog", { name: "Edit Job" })).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Notes"), { target: { value: "Preserve imported assignment" } });
  fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
  await waitFor(() => expect(state.save).toHaveBeenCalledOnce());
  expect(state.save.mock.calls[0][1].crewAssigned).toBe(crewAssigned);
  expect(state.jobs[0].crewAssigned).toBe(crewAssigned);
});

it("offers only usable crew/city options while retaining a nonstandard imported city", async () => {
  state.user.role = "owner";
  const baseline = state.jobs[0];
  state.jobs = [
    { ...baseline, crewAssigned: "", city: "Imported Test Township" },
    { ...baseline, id: "unset", jobNumber: "J-2", crewAssigned: "  ", city: null },
    { ...baseline, id: "legacy", jobNumber: "J-3", crewAssigned: "Legacy Fictional Crew", city: "  " },
  ];
  state.crews = [{ name: "", active: true }, { name: undefined, active: true }, { name: "Legacy Fictional Crew", active: true }];
  render(<Jobs />);
  fireEvent.keyDown(screen.getByRole("combobox", { name: "Filter by crew" }), { key: "ArrowDown" });
  const crewNames = screen.getAllByRole("option").map(option => option.textContent);
  expect(crewNames).toEqual(["All Crews", "Unassigned", "Legacy Fictional Crew"]);
  fireEvent.keyDown(screen.getByRole("option", { name: "All Crews" }), { key: "Escape" });
  fireEvent.keyDown(screen.getByRole("combobox", { name: "Filter by city" }), { key: "ArrowDown" });
  expect(screen.getByRole("option", { name: "Imported Test Township" })).toBeInTheDocument();
  expect(screen.getAllByRole("option").every(option => Boolean(option.textContent?.trim()))).toBe(true);
  fireEvent.keyDown(screen.getByRole("option", { name: "All Cities" }), { key: "Escape" });
  fireEvent.change(screen.getByRole("textbox", { name: "Search jobs" }), { target: { value: "unmatched city query" } });
  expect(screen.getAllByText("No matching jobs").length).toBeGreaterThan(0);
  expect(state.save).not.toHaveBeenCalled();
});
