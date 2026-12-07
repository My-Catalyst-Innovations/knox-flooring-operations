import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EstimateInput } from "@workspace/domain";
import { operation } from "@/lib/operations";
import Estimator from "./estimator";

const state = vi.hoisted(() => ({ inputs: null as EstimateInput | null, persist: vi.fn(), discard: vi.fn(), converted: false, initializationError: "", retryInitialization: vi.fn(), search: "draft=estimate-1" }));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: { id: "owner", role: "owner" } }) }));
vi.mock("wouter", async importOriginal => ({ ...await importOriginal<typeof import("wouter")>(), useLocation: () => ["/estimator", vi.fn()], useSearch: () => state.search }));
vi.mock("@/hooks/use-create-context", () => ({ useCreateContext: () => ({ key: "", loading: false }) }));
vi.mock("@/hooks/use-unsaved-changes", () => ({ useUnsavedChanges: vi.fn() }));
vi.mock("@/hooks/use-store", () => ({ useStore: () => ({
  settings: { defaultWasteFactor: 10, estimatePolicy: { version: 2, targetMarginPercent: 35, reviewed: true, laborRates: { Hardwood: 2 } } },
  products: [{ id: "oak", name: "Oak", sku: "OAK-1", unit: "box", cost: 50, price: 70, coveragePerUnit: 20, orderMultiple: 1, minimumOrderQty: 0, active: true }],
  queryState: { settings: { isSuccess: true }, products: {} },
}) }));
vi.mock("@/lib/operations", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/operations")>(),
  useOperation: () => ({ data: [] }), useRefreshOperations: () => vi.fn(), operation: vi.fn(),
}));
vi.mock("@/hooks/use-estimate-draft", async () => {
  const { useState } = await import("react");
  return { useEstimateDraft: () => {
    const [inputs, update] = useState(state.inputs!);
    return { inputs, update, status: "Saved", draft: { id: "estimate-1", state: state.converted ? "Converted" : "Draft" }, persist: state.persist, discard: state.discard, discarding: false, loading: false, initializationError: state.initializationError, retryInitialization: state.retryInitialization };
  } };
});
beforeEach(() => {
  vi.mocked(operation).mockReset();
  state.converted = false;
  state.initializationError = ""; state.search = "draft=estimate-1"; state.retryInitialization.mockReset();
  state.persist.mockReset();
  state.discard.mockReset().mockResolvedValue(true);
  state.inputs = {
    customerName: "Fictional review", city: "Knoxville", flooringType: "Hardwood",
    rooms: [{ id: "r1", name: "Living room", length: 10, width: 30 }],
    wastePercent: 10, laborRate: 2, targetMarginPercent: 40,
    lines: [{ productId: "oak", name: "Oak", sku: "OAK-1", unit: "box", cost: 48, price: 70, coveragePerUnit: 20, orderMultiple: 1, minimumOrderQty: 0 }],
    allowances: [{ id: "prep", name: "Preparation", cost: 84 }], notes: "", policyVersion: 1,
  };
});

const fallbackGuidance = (fallbackReason: string) => ({ mode: "fallback", fallbackReason, scopeOfWork: "Reviewed fixture scope", wasteFactor: 17, risks: [], missingInformation: [], internalNotes: "Only apply after review", labor: { hours: 6, crewSize: 2, durationDays: 1 } });

it.each([
  "OpenAI is not configured for this workspace. Review the rule-based guidance or continue estimating manually.",
  "Provider timeout",
  "AI returned an incomplete or invalid recommendation. Review the rule-based guidance instead.",
  "Daily OpenAI request limit reached (10)",
])("shows the returned fallback reason without changing the saved estimate: %s", async reason => {
  vi.mocked(operation).mockResolvedValue(fallbackGuidance(reason));
  render(<Estimator />);
  const before = structuredClone(state.inputs);
  fireEvent.click(screen.getByRole("button", { name: "Review with AI" }));
  expect(await screen.findByText(`Fallback reason: ${reason}`)).toBeVisible();
  expect(screen.getByText("Rule-based fallback")).toBeVisible();
  expect(screen.queryByText("AI-assisted review")).not.toBeInTheDocument();
  expect(screen.getByText("$2,500.00")).toBeVisible();
  expect(screen.getByLabelText("Waste allowance (%)")).toHaveValue(10);
  expect(screen.getByLabelText("Target margin (%)")).toHaveValue(40);
  expect(screen.getByLabelText("Length (ft)")).toHaveValue(10);
  expect(screen.getByLabelText("Width (ft)")).toHaveValue(30);
  expect(state.inputs).toEqual(before);
  expect(state.persist).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Review with AI" })).toBeEnabled();
  fireEvent.change(screen.getByLabelText("Target margin (%)"), { target: { value: "41" } });
  expect(screen.getByLabelText("Target margin (%)")).toHaveValue(41);
  state.persist.mockResolvedValue({});
  fireEvent.click(screen.getByRole("button", { name: "Save now" }));
  await waitFor(() => expect(state.persist).toHaveBeenCalledOnce());
});

it("prevents a duplicate pending review and clears the fallback explanation after a successful retry", async () => {
  let complete!: (value: ReturnType<typeof fallbackGuidance>) => void;
  vi.mocked(operation).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  render(<Estimator />);
  fireEvent.click(screen.getByRole("button", { name: "Review with AI" }));
  const pending = screen.getByRole("button", { name: "Reviewing…" });
  expect(pending).toBeDisabled(); fireEvent.click(pending);
  expect(operation).toHaveBeenCalledTimes(1);
  complete(fallbackGuidance("Provider timeout"));
  expect(await screen.findByText("Fallback reason: Provider timeout")).toBeVisible();
  vi.mocked(operation).mockResolvedValueOnce({ ...fallbackGuidance("Old reason"), mode: "live", fallbackReason: undefined });
  fireEvent.click(screen.getByRole("button", { name: "Review with AI" }));
  expect(await screen.findByText("AI-assisted review")).toBeVisible();
  expect(screen.queryByText(/Fallback reason:/)).not.toBeInTheDocument();
  expect(screen.getByText("$2,500.00")).toBeVisible();
  expect(screen.getByRole("button", { name: "Review with AI" })).toBeEnabled();
});
afterEach(cleanup);
it("applies reviewed catalog costs while preserving the estimator's custom margin and quantities", () => {
  render(<Estimator />);
  expect(screen.getByLabelText("Target margin (%)")).toHaveValue(40);
  expect(screen.getByText("$2,500.00")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Review current catalog prices" }));
  expect(screen.getByText(/Your target margin stays at 40%/)).toBeVisible();
  expect(screen.getByText(/Oak: \$48.00 → \$50.00 per box/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Apply reviewed prices" }));
  expect(screen.getByLabelText("Target margin (%)")).toHaveValue(40);
  expect(screen.getByText("$2,556.67")).toBeVisible();
  expect(screen.getByText("$850.00")).toBeVisible();
  expect(screen.getByText("$1,022.67")).toBeVisible();
  expect(screen.queryByText("$2,360.00")).not.toBeInTheDocument();
});
it("previews and preserves a reviewed labor override during catalog refresh", () => {
  state.inputs!.laborRate = 3;
  state.inputs!.laborOverrideReason = "Complex removal reviewed on site";
  render(<Estimator />);
  fireEvent.click(screen.getByRole("button", { name: "Review current catalog prices" }));
  expect(screen.getByText(/Labor cost: \$3.00 → \$3.00 per sq ft/)).toHaveTextContent("Your override is preserved.");
  fireEvent.click(screen.getByRole("button", { name: "Apply reviewed prices" }));
  expect(screen.getByLabelText("Labor cost ($/sq ft)")).toHaveValue(3);
  expect(screen.getByLabelText("Target margin (%)")).toHaveValue(40);
});
it("keeps converted estimate pricing read-only", () => {
  state.converted = true;
  render(<Estimator />);
  expect(screen.getByRole("button", { name: "Review current catalog prices" })).toBeDisabled();
  expect(screen.getByText("$2,500.00")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Discard draft" })).not.toBeInTheDocument();
});
it("keeps the estimate when the user declines the explicit discard confirmation", () => {
  render(<Estimator />);
  fireEvent.click(screen.getByRole("button", { name: "Discard draft" }));
  expect(screen.getByRole("alertdialog")).toHaveTextContent("including autosaved measurements");
  fireEvent.click(screen.getByRole("button", { name: "Keep draft" }));
  expect(state.discard).not.toHaveBeenCalled(); expect(state.persist).not.toHaveBeenCalled();
  expect(screen.getByLabelText("Target margin (%)")).toHaveValue(40);
});
it("only discards after confirmation, without starting another autosave", async () => {
  render(<Estimator />);
  fireEvent.click(screen.getByRole("button", { name: "Discard draft" }));
  fireEvent.click(screen.getByRole("button", { name: "Discard estimate" }));
  await waitFor(() => expect(state.discard).toHaveBeenCalledOnce());
  expect(state.persist).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
});
it("identifies the saved measurement snapshot with an accessible exact-source link", () => {
  state.inputs!.measurementSource = { id: "measurement-one", leadId: "lead-one", label: "Main floor measured rooms", updatedAt: "2026-12-07T12:00:00.000Z" };
  render(<Estimator />);
  expect(screen.getByRole("region", { name: "Source measurement" })).toHaveTextContent("Main floor measured rooms");
  expect(screen.getByRole("link", { name: "Open source measurement on lead" })).toHaveAttribute("href", "/leads/lead-one?tab=project&detail=Measurements&editMeasurement=measurement-one");
  expect(screen.getByRole("region", { name: "Source measurement" })).toHaveTextContent("later measurement edits do not replace these rooms");
  expect(screen.getByLabelText("Customer name")).toBeDisabled();
});
it("offers Retry and the exact correction link without save controls when source geometry is incomplete", () => {
  state.search = "create=1&new=request-one&leadId=lead-one&measurementId=measurement-one";
  state.initializationError = "Bedroom: enter positive length and width in feet.";
  render(<Estimator />);
  expect(screen.getByRole("alert")).toHaveTextContent("Bedroom: enter positive length and width");
  expect(screen.queryByRole("button", { name: "Save now" })).not.toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Open and edit this measurement" })).toHaveAttribute("href", "/leads/lead-one?tab=project&detail=Measurements&editMeasurement=measurement-one");
  fireEvent.click(screen.getByRole("button", { name: "Retry measurement" }));
  expect(state.retryInitialization).toHaveBeenCalledOnce(); expect(state.persist).not.toHaveBeenCalled();
});
