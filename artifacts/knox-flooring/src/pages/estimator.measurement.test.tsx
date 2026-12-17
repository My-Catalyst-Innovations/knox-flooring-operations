import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ search: "", role: "owner", navigate: vi.fn(), operation: vi.fn(), measurements: [] as any[] }));
vi.mock("wouter", () => ({ useLocation: () => ["/estimator", state.navigate], useSearch: () => state.search, Link: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a> }));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: { id: "fictional-owner", role: state.role } }) }));
vi.mock("@/hooks/use-store", () => ({
  useStore: () => ({ settings: { defaultWasteFactor: 10 }, products: [], queryState: { settings: { isSuccess: true }, products: { isSuccess: true } } }),
  useMeasurements: () => ({ measurements: state.measurements, allowed: state.role !== "installer", isLoading: false, refetch: vi.fn() }),
  useMeasureSquareStatus: () => ({ status: { configured: false }, isLoading: false }),
}));
vi.mock("@workspace/api-client-react", () => ({ useListProducts: () => ({ data: [] }), getListProductsQueryKey: () => ["products"] }));
vi.mock("@/hooks/use-create-context", () => ({ useCreateContext: () => ({ found: true, key: "lead-a", loading: false, leadId: "lead-a", customerName: "Fictional customer", city: "Knoxville", flooringType: "Hardwood" }) }));
vi.mock("@/hooks/use-unsaved-changes", () => ({ useUnsavedChanges: () => {}, useUnsavedForm: () => ({ confirmDiscard: () => true }) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/lib/operations", () => ({ operation: state.operation, useOperation: () => ({ data: [] }), useRefreshOperations: () => vi.fn(), currency: (n: number) => `$${n.toFixed(2)}`, quantity: (n: number) => String(n) }));
import { MeasurementsPanel } from "@/components/measurements/measurements-panel";
import Estimator from "./estimator";
const measurement = { id: "measurement-a", leadId: "lead-a", label: "Two saved rooms", updatedAt: "2026-12-09T12:00:00.000Z", createdAt: "2026-12-09T12:00:00.000Z", measuredDate: "2026-12-09", totalSqft: 300, total: 0, products: [], source: "Manual", syncStatus: "pending", rooms: [{ name: "Living Room", lengthFt: 12, widthFt: 15, sqft: 180 }, { name: "Bedroom", lengthFt: 10, widthFt: 12, sqft: 120 }] };
beforeEach(() => { localStorage.clear(); state.search = ""; state.role = "owner"; state.navigate.mockReset(); state.operation.mockReset(); state.measurements = [structuredClone(measurement)]; state.operation.mockResolvedValue(state.measurements); });
afterEach(cleanup);
it("explicit saved-measurement entry flows into the actual estimator as two rooms/300 sq ft without an early write", async () => {
  const panel = render(<MeasurementsPanel scope={{ leadId: "lead-a" }} />);
  const button = screen.getByRole("button", { name: "Create estimate from this measurement: Two saved rooms" });
  fireEvent.click(button); fireEvent.click(button);
  const href = state.navigate.mock.calls[0][0];
  expect(state.navigate.mock.calls[1][0]).toBe(href);
  expect(href).toContain("leadId=lead-a&measurementId=measurement-a"); expect(state.operation).not.toHaveBeenCalled();
  panel.unmount(); state.search = href.split("?")[1];
  render(<Estimator />);
  expect(await screen.findByDisplayValue("Living Room")).toBeInTheDocument();
  expect(screen.getByDisplayValue("Bedroom")).toBeInTheDocument();
  expect(screen.getByDisplayValue("15")).toBeInTheDocument();
  expect(screen.getByText("300 sq ft", { selector: "strong" })).toBeInTheDocument();
  expect(screen.getByText(/editable snapshot/)).toBeInTheDocument();
  expect(state.operation).toHaveBeenCalledExactlyOnceWith("/measurements?leadId=lead-a");
  expect(state.navigate).toHaveBeenCalledTimes(2);
});
it.each(["owner", "sales"])("%s can see the explicit lead-measurement entry", role => {
  state.role = role; render(<MeasurementsPanel scope={{ leadId: "lead-a" }} />);
  expect(screen.getByRole("button", { name: /Create estimate from this measurement/ })).toBeEnabled();
});
it.each(["operations", "installer"])("effective %s does not receive an estimate entry or source request", async role => {
  state.role = role; const panel = render(<MeasurementsPanel scope={{ leadId: "lead-a" }} />);
  expect(screen.queryByRole("button", { name: /Create estimate from this measurement/ })).not.toBeInTheDocument();
  panel.unmount(); state.search = "create=1&new=test&leadId=lead-a&measurementId=measurement-a";
  render(<Estimator />);
  expect(screen.getByRole("alert")).toHaveTextContent("owners and sales staff");
  expect(state.operation).not.toHaveBeenCalled();
});
it("does not attach an unrelated job measurement through the lead entry", () => {
  render(<MeasurementsPanel scope={{ jobId: "job-a" }} />);
  expect(screen.queryByRole("button", { name: /Create estimate from this measurement/ })).not.toBeInTheDocument();
});
it("unrepresentable geometry offers a specific edit path and prevents blank-room saving", async () => {
  state.operation.mockResolvedValue([{ ...measurement, rooms: [{ ...measurement.rooms[0], widthFt: undefined }] }]);
  state.search = "create=1&new=test&leadId=lead-a&measurementId=measurement-a";
  render(<Estimator />);
  expect(await screen.findByRole("alert")).toHaveTextContent("enter positive length and width");
  expect(screen.queryByRole("button", { name: "Save now" })).not.toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Open and edit this measurement" })).toHaveAttribute("href", "/leads/lead-a?tab=project&detail=Measurements&editMeasurement=measurement-a");
  expect(state.operation).toHaveBeenCalledTimes(1);
});
it("a failed measurement fetch is retried explicitly without creating a draft or job", async () => {
  state.operation.mockRejectedValueOnce(new Error("Temporary source read failure")).mockResolvedValueOnce([measurement]);
  state.search = "create=1&new=test&leadId=lead-a&measurementId=measurement-a";
  render(<Estimator />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Temporary source read failure");
  fireEvent.click(screen.getByRole("button", { name: "Retry measurement" }));
  expect(await screen.findByDisplayValue("Bedroom")).toBeInTheDocument();
  expect(state.operation.mock.calls.every(call => call.length === 1 && call[0] === "/measurements?leadId=lead-a")).toBe(true);
});
it("Header Create Estimate points to saved measurements instead of requiring re-entry", async () => {
  state.search = "create=1&new=header&leadId=lead-a";
  render(<Estimator />);
  expect(await screen.findByRole("link", { name: "Open this lead's measurements" })).toHaveAttribute("href", "/leads/lead-a?tab=project&detail=Measurements");
  expect(state.operation).not.toHaveBeenCalled();
});
it("a late measurement reply cannot reopen estimator data after effective-role revocation", async () => {
  let resolve!: (value: unknown) => void;
  state.operation.mockReturnValueOnce(new Promise(accept => { resolve = accept; }));
  state.search = "create=1&new=test&leadId=lead-a&measurementId=measurement-a";
  const page = render(<Estimator />);
  await waitFor(() => expect(state.operation).toHaveBeenCalledTimes(1));
  state.role = "operations"; page.rerender(<Estimator />);
  await act(async () => { resolve([measurement]); });
  expect(screen.getByRole("alert")).toHaveTextContent("owners and sales staff");
  expect(screen.queryByDisplayValue("Bedroom")).not.toBeInTheDocument();
  expect(state.operation).toHaveBeenCalledTimes(1);
});