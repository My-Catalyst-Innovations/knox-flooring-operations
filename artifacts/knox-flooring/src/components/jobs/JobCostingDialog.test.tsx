import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JobCostingDialog } from "./JobCostingDialog";
import type { Job } from "@/lib/types";

const mocks = vi.hoisted(() => ({ updateJob: vi.fn(), close: vi.fn() }));
vi.mock("@/hooks/use-store", () => ({
  useStore: () => ({ updateJob: mocks.updateJob }),
}));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe("job costing editor", () => {
  it("retains the opened job revision when another editor changes it during a draft", async () => {
    const job = { id: "job-1", revision: 4, estRevenue: 1000, actualRevenue: 0 } as Job;
    const { rerender } = render(<JobCostingDialog open job={job} onOpenChange={mocks.close} />);
    fireEvent.change(screen.getByLabelText("Actual Revenue"), { target: { value: "950.25" } });
    rerender(<JobCostingDialog open job={{ ...job, revision: 5, actualRevenue: 990 }} onOpenChange={mocks.close} />);
    mocks.updateJob.mockRejectedValueOnce(new Error("This record changed. Refresh before saving."));
    fireEvent.click(screen.getByRole("button", { name: "Save Actuals" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Refresh before saving");
    expect(mocks.updateJob).toHaveBeenCalledWith("job-1", expect.objectContaining({ revision: 4, actualRevenue: 950.25 }));
    expect(screen.getByLabelText("Actual Revenue")).toHaveValue(950.25);
    expect(mocks.close).not.toHaveBeenCalled();
  });
  it("preserves reviewed labor and adds receipt costs once when prefilling estimates", () => {
    render(<JobCostingDialog open job={{ id: "job-1", estRevenue: 1000, laborEstimate: 50, materialEstimate: 100, trackedLaborCost: 120, trackedMaterialCost: 200, trackedExpenseCost: 75, actualLaborCost: 0, actualMaterialCost: 0, actualAddOnCost: 10 } as Job} onOpenChange={mocks.close} />);
    fireEvent.click(screen.getByRole("button", { name: "Prefill from estimate" }));
    expect(screen.getByLabelText("Actual Labor")).toHaveValue(null);
    expect(screen.getByLabelText("Actual Materials")).toHaveValue(null);
    expect(screen.getByText(/Receipt-backed expenses:/)).toHaveTextContent("$75.00");
    expect(screen.getByText("$395.00")).toBeVisible();
  });
  it("keeps focus and exact cents while typing, and retains failed saves", async () => {
    mocks.updateJob.mockRejectedValue(new Error("Connection interrupted"));
    vi.spyOn(window, "confirm").mockReturnValue(false);
    render(
      <JobCostingDialog
        open
        job={{ id: "job-1", estRevenue: 1234.56 } as Job}
        onOpenChange={mocks.close}
      />,
    );
    const revenue = screen.getByLabelText("Actual Revenue");
    revenue.focus();
    fireEvent.change(revenue, { target: { value: "1234.56" } });
    expect(screen.getByLabelText("Actual Revenue")).toBe(revenue);
    expect(revenue).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Save Actuals" }));
    await waitFor(() =>
      expect(mocks.updateJob).toHaveBeenCalledWith(
        "job-1",
        expect.objectContaining({ actualRevenue: 1234.56 }),
      ),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Connection interrupted",
    );
    expect(revenue).toHaveValue(1234.56);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(mocks.close).not.toHaveBeenCalled();
  });
});
