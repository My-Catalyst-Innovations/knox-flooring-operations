import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AccountingLabor } from "@/lib/job-accounting";

const state = vi.hoisted(() => ({
  allowed: true,
  labor: [] as AccountingLabor[],
  operation: vi.fn(),
  refetch: vi.fn(),
  refresh: vi.fn(),
}));
vi.mock("./JobQuickBooksProject", () => ({ JobQuickBooksProject: () => null }));
vi.mock("./JobCostExportReview", () => ({ JobCostExportReview: () => null }));
vi.mock("@/lib/operations", () => ({
  operation: state.operation,
  currency: (value: number) => `$${value.toFixed(2)}`,
  useRefreshOperations: () => state.refresh,
  useOperation: (path: string) => ({
    allowed: state.allowed,
    isError: false,
    refetch: state.refetch,
    data: path.endsWith("/files")
      ? { documents: [] }
      : path.endsWith("/options")
        ? {
            enabled: true,
            company: {
              name: "Fictional sandbox",
              connectionId: "connection-1",
              realmId: "realm-1",
              environment: "sandbox",
            },
            employees: [
              { id: "worker-1", name: "Saved worker" },
              { id: "worker-2", name: "Other saved worker" },
            ],
            vendors: [{ id: "vendor-1", name: "Draft vendor" }],
            serviceItems: [
              { id: "service-1", name: "Saved service" },
              { id: "service-2", name: "Draft service" },
            ],
          }
        : {
            labor: state.labor,
            expenses: [],
            warnings: [],
            totals: {
              trackedLaborCost: 18.75,
              unpricedLaborCount: 0,
              trackedExpenseCost: 0,
            },
          },
  }),
}));
import { JobAccounting } from "./JobAccounting";

const saved = (): AccountingLabor => ({
  id: "labor-1",
  jobId: "job-1",
  date: "2026-11-29",
  hours: 0.5,
  crew: "Crew Alpha",
  notes: "Saved original work",
  revision: 2,
  workerType: "Employee",
  workerExternalId: "worker-1",
  workerName: "Saved worker",
  serviceItemExternalId: "service-1",
  costReviewed: true,
  singleWorkerConfirmed: true,
  hourlyCost: 37.5,
  exportState: "unreviewed",
});
const open = () =>
  fireEvent.click(
    screen.getByRole("button", { name: "Review individual worker and cost" }),
  );
const change = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const confirmed = () =>
  screen.getByLabelText(/This entry records one person's actual hours/);
const saveButton = () =>
  screen.getByRole("button", { name: "Save reviewed labor cost" });
function editDraft() {
  change("Worker type", "Vendor");
  change("Verified worker", "vendor-1");
  change("Service item", "service-2");
  change("Local hourly cost (USD)", "38.50");
  fireEvent.click(confirmed());
}
function expectSavedInputs(
  rate = "37.5",
  worker = "worker-1",
  service = "service-1",
) {
  expect(screen.getByLabelText("Local hourly cost (USD)")).toHaveValue(rate);
  expect(screen.getByLabelText("Worker type")).toHaveValue("Employee");
  expect(screen.getByLabelText("Verified worker")).toHaveValue(worker);
  expect(screen.getByLabelText("Service item")).toHaveValue(service);
  expect(confirmed()).not.toBeChecked();
  expect(saveButton()).toBeDisabled();
}
beforeEach(() => {
  state.allowed = true;
  state.labor = [saved()];
  state.operation.mockReset().mockResolvedValue({});
  state.refetch.mockReset().mockResolvedValue(undefined);
  state.refresh.mockReset().mockResolvedValue(undefined);
});
afterEach(cleanup);

it("discards the exact saved37.50 to unsaved38.50 worker review on explicit Cancel", () => {
  render(<JobAccounting jobId="job-1" />);
  open();
  editDraft();
  expect(saveButton()).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "Cancel worker review" }));
  expect(
    screen.queryByLabelText("Local hourly cost (USD)"),
  ).not.toBeInTheDocument();
  expect(
    screen.getByText(/Saved worker · Local cost \$37.50 per hour/),
  ).toBeVisible();
  open();
  expectSavedInputs();
  expect(state.operation).not.toHaveBeenCalled();
  expect(state.refetch).not.toHaveBeenCalled();
  expect(state.labor[0]).toEqual(saved());
});

it("reopens from the current saved entry instead of the first mounted snapshot", () => {
  const view = render(<JobAccounting jobId="job-1" />);
  open();
  change("Local hourly cost (USD)", "38.50");
  fireEvent.click(screen.getByRole("button", { name: "Cancel worker review" }));
  state.labor = [
    {
      ...saved(),
      hourlyCost: 39.25,
      workerExternalId: "worker-2",
      serviceItemExternalId: "service-2",
      workerName: "Other saved worker",
    },
  ];
  view.rerender(<JobAccounting jobId="job-1" />);
  open();
  expectSavedInputs("39.25", "worker-2", "service-2");
  expect(state.operation).not.toHaveBeenCalled();
});

it("preserves inline edits on outside clicks and Escape, with no implicit dismissal", () => {
  render(
    <>
      <button type="button">Unrelated page action</button>
      <JobAccounting jobId="job-1" />
    </>,
  );
  open();
  editDraft();
  fireEvent.click(
    screen.getByRole("button", { name: "Unrelated page action" }),
  );
  fireEvent.keyDown(screen.getByLabelText("Local hourly cost (USD)"), {
    key: "Escape",
  });
  expect(screen.getByLabelText("Local hourly cost (USD)")).toHaveValue("38.50");
  expect(confirmed()).toBeChecked();
  expect(saveButton()).toBeEnabled();
  expect(state.operation).not.toHaveBeenCalled();
});

it("keeps a failed-save draft and its revision-bound payload for explicit retry", async () => {
  state.operation.mockRejectedValueOnce(new Error("Review could not be saved"));
  render(<JobAccounting jobId="job-1" />);
  open();
  editDraft();
  fireEvent.click(saveButton());
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Review could not be saved",
  );
  expect(screen.getByLabelText("Worker type")).toHaveValue("Vendor");
  expect(screen.getByLabelText("Verified worker")).toHaveValue("vendor-1");
  expect(screen.getByLabelText("Service item")).toHaveValue("service-2");
  expect(screen.getByLabelText("Local hourly cost (USD)")).toHaveValue("38.50");
  expect(confirmed()).toBeChecked();
  expect(saveButton()).toBeEnabled();
  expect(state.operation).toHaveBeenCalledTimes(1);
  fireEvent.click(saveButton());
  await waitFor(() => expect(state.refetch).toHaveBeenCalledTimes(1));
  expect(state.operation).toHaveBeenCalledTimes(2);
  expect(state.operation.mock.calls[1]).toEqual(state.operation.mock.calls[0]);
  expect(state.operation.mock.calls[0]).toEqual([
    "/jobs/job-1/labor/labor-1/accounting",
    "PATCH",
    {
      revision: 2,
      singleWorkerConfirmed: true,
      workerType: "Vendor",
      workerExternalId: "vendor-1",
      workerName: "Draft vendor",
      serviceItemExternalId: "service-2",
      hourlyCost: 38.5,
    },
  ]);
});

it("clears a failed-save error and all abandoned fields only when Cancel is explicit", async () => {
  state.operation.mockRejectedValueOnce(new Error("Review could not be saved"));
  render(<JobAccounting jobId="job-1" />);
  open();
  editDraft();
  fireEvent.click(saveButton());
  await screen.findByRole("alert");
  fireEvent.click(screen.getByRole("button", { name: "Cancel worker review" }));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  open();
  expectSavedInputs();
  expect(state.operation).toHaveBeenCalledTimes(1);
});

it("does not permit Cancel or another review while a save is pending", async () => {
  let settle!: (value: unknown) => void;
  state.operation.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        settle = resolve;
      }),
  );
  render(<JobAccounting jobId="job-1" />);
  open();
  editDraft();
  fireEvent.click(saveButton());
  expect(saveButton()).toBeDisabled();
  expect(
    screen.getByRole("button", { name: "Cancel worker review" }),
  ).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Cancel worker review" }));
  expect(screen.getByLabelText("Local hourly cost (USD)")).toHaveValue("38.50");
  expect(state.operation).toHaveBeenCalledTimes(1);
  settle({});
  await waitFor(() =>
    expect(
      screen.queryByLabelText("Local hourly cost (USD)"),
    ).not.toBeInTheDocument(),
  );
});

it("drops abandoned local fields when the parent unmounts or Owner access is removed", () => {
  const first = render(<JobAccounting jobId="job-1" />);
  open();
  editDraft();
  first.unmount();
  const view = render(<JobAccounting jobId="job-1" />);
  open();
  expectSavedInputs();
  editDraft();
  state.allowed = false;
  view.rerender(<JobAccounting jobId="job-1" />);
  expect(screen.queryByText("Reviewed job costs")).not.toBeInTheDocument();
  state.allowed = true;
  view.rerender(<JobAccounting jobId="job-1" />);
  open();
  expectSavedInputs();
  expect(state.operation).not.toHaveBeenCalled();
});

it.each(["prepared", "submitting", "unknown", "confirmed"] as const)(
  "keeps %s export locks intact",
  (exportState) => {
    state.labor = [{ ...saved(), exportState }];
    render(<JobAccounting jobId="job-1" />);
    expect(
      screen.queryByRole("button", {
        name: "Review individual worker and cost",
      }),
    ).not.toBeInTheDocument();
    expect(state.operation).not.toHaveBeenCalled();
  },
);

it("opens a different job's saved worker review without carrying the abandoned draft", () => {
  const view = render(<JobAccounting jobId="job-1" />);
  open();
  editDraft();
  state.labor = [
    {
      ...saved(),
      id: "labor-2",
      jobId: "job-2",
      workerExternalId: "worker-2",
      workerName: "Other saved worker",
      serviceItemExternalId: "service-2",
      hourlyCost: 41.25,
    },
  ];
  view.rerender(<JobAccounting jobId="job-2" />);
  expect(
    screen.queryByLabelText("Local hourly cost (USD)"),
  ).not.toBeInTheDocument();
  open();
  expectSavedInputs("41.25", "worker-2", "service-2");
  expect(state.operation).not.toHaveBeenCalled();
  expect(state.labor[0].jobId).toBe("job-2");
});
