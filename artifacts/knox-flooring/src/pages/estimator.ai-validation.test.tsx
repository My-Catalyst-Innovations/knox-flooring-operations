import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const fixture = vi.hoisted(() => ({ operation: vi.fn(), update: vi.fn(), persist: vi.fn(), inputs: {} as any }));
vi.mock("wouter", () => ({ useLocation: () => ["/estimator", vi.fn()], useSearch: () => "?draft=fixture" }));
vi.mock("@/hooks/use-store", () => ({ useStore: () => ({
  settings: { defaultWasteFactor: 10, defaultLaborRateTile: 3 },
  products: [{ id: "tile-one", name: "Fictional tile", sku: "TILE-ONE", active: true, category: "Tile", unit: "sqft", cost: 2, price: 4 }],
  queryState: { settings: { isSuccess: true }, products: { isSuccess: true } },
}) }));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: { id: "fixture-owner", role: "owner" } }) }));
vi.mock("@/hooks/use-estimate-draft", () => ({ useEstimateDraft: () => ({ inputs: fixture.inputs, loading: false, status: "Saved", draft: { id: "fixture", state: "Draft" }, update: fixture.update, persist: fixture.persist }) }));
vi.mock("@/hooks/use-create-context", () => ({ useCreateContext: () => ({ key: "fixture", loading: false }) }));
vi.mock("@/hooks/use-unsaved-changes", () => ({ useUnsavedChanges: () => {} }));
vi.mock("@/lib/operations", () => ({
  operation: fixture.operation, useOperation: () => ({ data: [] }), useRefreshOperations: () => vi.fn(),
  currency: (value: number) => `$${value.toFixed(2)}`, quantity: (value: number) => String(value),
}));
import Estimator from "./estimator";
const fallback = { mode: "fallback", fallbackReason: "OpenAI returned unusable advice. Review the rule-based guidance or try again.", scopeOfWork: "Prepare the two fictional rooms", wasteFactor: 15, risks: ["Confirm subfloor"], missingInformation: [], internalNotes: "Reviewed rule-based guidance", labor: { hours: 4, crewSize: 2, durationDays: 1 } };
beforeEach(() => {
  vi.clearAllMocks();
  fixture.inputs = {
    customerName: "Fictional customer", city: "Knoxville", flooringType: "Tile",
    rooms: [{ id: "one", name: "Fictional room", length: 10, width: 20 }],
    wastePercent: 10, laborRate: 3, targetMarginPercent: 25,
    lines: [{ productId: "tile-one", name: "Fictional tile", sku: "TILE-ONE", unit: "sqft", cost: 2, price: 4, coveragePerUnit: 1, orderMultiple: 1, minimumOrderQty: 0 }],
    allowances: [{ id: "prep", name: "Preparation", cost: 20 }], notes: "Original saved note", policyVersion: 1,
  };
});
afterEach(cleanup);

it("shows rejected advice as explained fallback, retains the quote and permits a successful retry", async () => {
  let resolve!: (value: unknown) => void;
  fixture.operation.mockReturnValueOnce(new Promise(accept => { resolve = accept; }));
  const baseline = JSON.stringify(fixture.inputs);
  render(<Estimator />);
  fireEvent.click(screen.getByRole("button", { name: "Review with AI" }));
  expect(screen.getByRole("button", { name: "Reviewing…" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Reviewing…" }));
  expect(fixture.operation).toHaveBeenCalledTimes(1);
  expect(fixture.update).not.toHaveBeenCalled();
  await act(async () => resolve(fallback));
  expect(screen.getByText("Rule-based fallback")).toBeInTheDocument();
  expect(screen.getByRole("status")).toHaveTextContent("unusable advice");
  expect(screen.getByRole("button", { name: "Review with AI" })).toBeEnabled();
  expect(fixture.update).not.toHaveBeenCalled(); expect(fixture.persist).not.toHaveBeenCalled();
  expect(JSON.stringify(fixture.inputs)).toBe(baseline);
  fixture.operation.mockResolvedValueOnce({ ...fallback, mode: "live", fallbackReason: undefined, scopeOfWork: "Grounded restored guidance" });
  fireEvent.click(screen.getByRole("button", { name: "Review with AI" }));
  expect(await screen.findByText("AI-assisted review")).toBeInTheDocument();
  expect(screen.queryByText(/unusable advice/)).not.toBeInTheDocument();
  expect(fixture.update).not.toHaveBeenCalled();
  expect(JSON.stringify(fixture.inputs)).toBe(baseline);
});

it("changes only explicitly reviewed guidance after the user chooses Apply", async () => {
  fixture.operation.mockResolvedValueOnce(fallback);
  render(<Estimator />);
  fireEvent.click(screen.getByRole("button", { name: "Review with AI" }));
  const apply = await screen.findByRole("button", { name: "Apply reviewed guidance" });
  expect(fixture.update).not.toHaveBeenCalled();
  fireEvent.click(apply);
  expect(fixture.update).toHaveBeenCalledTimes(1);
  const changed = fixture.update.mock.calls[0][0](structuredClone(fixture.inputs));
  expect(changed.wastePercent).toBe(15);
  expect(changed.notes).toContain(fallback.internalNotes);
  expect(changed.rooms).toEqual(fixture.inputs.rooms);
  expect(changed.lines).toEqual(fixture.inputs.lines);
  expect(changed.laborRate).toBe(3); expect(changed.targetMarginPercent).toBe(25);
  expect(fixture.persist).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.queryByRole("button", { name: "Apply reviewed guidance" })).not.toBeInTheDocument());
});
