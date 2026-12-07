import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ role: "owner", search: "", navigate: vi.fn(), measurements: [{ id: "m1", leadId: "l1", label: "Selected saved rooms", source: "Manual", syncStatus: "local", totalSqft: 120, total: 0, rooms: [{ name: "Room", lengthFt: 10, widthFt: 12, sqft: 120 }], products: [], notes: "", updatedAt: "2026-12-07T12:00:00.000Z" }] }));
vi.mock("wouter", () => ({ useLocation: () => ["/leads/l1", state.navigate], useSearch: () => state.search }));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: { role: state.role } }) }));
vi.mock("@/hooks/use-store", () => ({ useMeasurements: () => ({ measurements: state.measurements, allowed: state.role !== "installer", isLoading: false }), useMeasureSquareStatus: () => ({ allowed: false, status: null }) }));
vi.mock("@workspace/api-client-react", () => ({ useListProducts: () => ({ data: [] }), getListProductsQueryKey: () => ["products"] }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/hooks/use-unsaved-changes", () => ({ useUnsavedForm: () => ({ confirmDiscard: () => true, reset: vi.fn() }) }));
import { MeasurementsPanel } from "./measurements-panel";
beforeEach(() => { state.role = "owner"; state.search = ""; state.navigate.mockReset(); });
afterEach(cleanup);
it.each(["owner", "sales"])("offers exact source reuse to %s with an idempotent repeated navigation key", role => {
  state.role = role; render(<MeasurementsPanel scope={{ leadId: "l1" }} />);
  const button = screen.getByRole("button", { name: "Create estimate from this measurement: Selected saved rooms" });
  fireEvent.click(button); fireEvent.click(button);
  const first = state.navigate.mock.calls[0][0], second = state.navigate.mock.calls[1][0];
  expect(first).toBe(second);
  const params = new URL(first, "https://example.test").searchParams;
  expect(params.get("leadId")).toBe("l1"); expect(params.get("measurementId")).toBe("m1"); expect(params.get("new")).toMatch(/^[a-f0-9-]{36}$/);
});
it.each(["operations", "installer"])("does not offer estimate creation to %s", role => {
  state.role = role; render(<MeasurementsPanel scope={{ leadId: "l1" }} />);
  expect(screen.queryByRole("button", { name: /Create estimate from/ })).not.toBeInTheDocument();
});
it("does not add the lead-only workflow to job measurement panels", () => {
  render(<MeasurementsPanel scope={{ jobId: "j1" }} />);
  expect(screen.queryByRole("button", { name: /Create estimate from/ })).not.toBeInTheDocument();
});
it("reopens the precise saved measurement for correction, without reopening after cancel", async () => {
  state.search = "tab=project&detail=Measurements&editMeasurement=m1";
  const { rerender } = render(<MeasurementsPanel scope={{ leadId: "l1" }} />);
  await waitFor(() => expect(screen.getByRole("dialog")).toBeVisible());
  expect(screen.getByDisplayValue("Selected saved rooms")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  rerender(<MeasurementsPanel scope={{ leadId: "l1" }} />);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});
it("reports an unknown edit target instead of selecting another measurement", () => {
  state.search = "editMeasurement=deleted";
  render(<MeasurementsPanel scope={{ leadId: "l1" }} />);
  expect(screen.getByRole("alert")).toHaveTextContent("no longer available");
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});
