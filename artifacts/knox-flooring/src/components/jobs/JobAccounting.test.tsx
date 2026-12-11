import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { JobAccounting } from "./JobAccounting";
import { expenseReceiptHref, moneyInputCents } from "@/lib/job-accounting";

const state = vi.hoisted(() => ({
  owner: true,
  filesError: false,
  documents: [{ id: "receipt-1", name: "Fictional receipt.pdf" }],
  expenses: [] as any[],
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
    allowed: state.owner,
    isError: path.endsWith("/files") && state.filesError,
    refetch: state.refetch,
    data: path.endsWith("/files")
      ? { documents: state.documents }
      : path.endsWith("/options")
        ? {
            enabled: true,
            company: { name: "Company", connectionId: "connection" },
            employees: [{ id: "worker-1", name: "Verified individual" }],
            vendors: [],
            serviceItems: [{ id: "service-1", name: "Installation" }],
          }
        : {
            labor: [
              {
                id: "labor-1",
                jobId: "job-1",
                date: "2026-11-23",
                hours: 4,
                crew: "Crew",
                revision: 2,
                workerType: "unmapped",
                costReviewed: false,
                hourlyCost: null,
                exportState: "unreviewed",
              },
            ],
            expenses: state.expenses,
            warnings: [],
            totals: {
              trackedLaborCost: null,
              unpricedLaborCount: 1,
              trackedExpenseCost: 0,
            },
          },
  }),
}));
beforeEach(() => {
  state.owner = true;
  state.filesError = false;
  state.documents = [{ id: "receipt-1", name: "Fictional receipt.pdf" }];
  state.expenses = [];
  state.operation.mockReset();
  state.refetch.mockReset().mockResolvedValue(undefined);
  state.refresh.mockReset().mockResolvedValue(undefined);
});
afterEach(cleanup);
it("requires one verified individual and explicit cost review before pricing labor", async () => {
  render(<JobAccounting jobId="job-1" />);
  fireEvent.click(
    screen.getByRole("button", { name: "Review individual worker and cost" }),
  );
  fireEvent.change(screen.getByLabelText("Worker type"), {
    target: { value: "Employee" },
  });
  fireEvent.change(screen.getByLabelText("Verified worker"), {
    target: { value: "worker-1" },
  });
  fireEvent.change(screen.getByLabelText("Service item"), {
    target: { value: "service-1" },
  });
  fireEvent.change(screen.getByLabelText("Local hourly cost (USD)"), {
    target: { value: "25.75" },
  });
  const save = screen.getByRole("button", { name: "Save reviewed labor cost" });
  expect(save).toBeDisabled();
  fireEvent.click(
    screen.getByLabelText(/This entry records one person's actual hours/),
  );
  fireEvent.click(save);
  await waitFor(() =>
    expect(state.operation).toHaveBeenCalledWith(
      "/jobs/job-1/labor/labor-1/accounting",
      "PATCH",
      {
        revision: 2,
        singleWorkerConfirmed: true,
        workerType: "Employee",
        workerExternalId: "worker-1",
        workerName: "Verified individual",
        serviceItemExternalId: "service-1",
        hourlyCost: 25.75,
      },
    ),
  );
});
it("saves explicit receipt facts in integer cents and preserves the request key on an interrupted retry", async () => {
  state.operation
    .mockRejectedValueOnce(new Error("Request interrupted"))
    .mockResolvedValueOnce({});
  render(<JobAccounting jobId="job-1" />);
  fireEvent.click(
    screen.getByRole("button", { name: "Record receipt-backed expense" }),
  );
  expect(
    screen.getByRole("button", { name: "Save receipt expense" }),
  ).toBeDisabled();
  for (const [label, value] of [
    ["Expense type", "paid_purchase"],
    ["Description", "Disposal"],
    ["Vendor on receipt", "Actual vendor"],
    ["Cost category", "other"],
    ["Transaction date", "2026-11-23"],
    ["Receipt currency", "USD"],
    ["Gross receipt amount (USD)", "123.45"],
    ["Tax included in receipt amount (USD; enter 0 if none)", "3.45"],
    ["Receipt or bill reference", "R-123"],
    ["Receipt document", "receipt-1"],
  ])
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  fireEvent.click(screen.getByRole("button", { name: "Save receipt expense" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Request interrupted",
  );
  fireEvent.click(screen.getByRole("button", { name: "Save receipt expense" }));
  await waitFor(() => expect(state.operation).toHaveBeenCalledTimes(2));
  expect(state.operation.mock.calls[0][2]).toEqual(
    expect.objectContaining({
      amountCents: 12345,
      taxCents: 345,
      receiptDocumentId: "receipt-1",
      currency: "USD",
    }),
  );
  expect(state.operation.mock.calls[1][2]).toEqual(
    state.operation.mock.calls[0][2],
  );
});
it("hides owner accounting controls from other roles", () => {
  state.owner = false;
  render(<JobAccounting jobId="job-1" />);
  expect(screen.queryByText("Reviewed job costs")).not.toBeInTheDocument();
});
it("rejects fractional cents and unsafe receipt destinations", () => {
  expect(moneyInputCents("123.45")).toBe(12345);
  expect(moneyInputCents("1.234")).toBeNull();
  expect(moneyInputCents("-3")).toBeNull();
  expect(expenseReceiptHref("https://external.test/receipt")).toBeNull();
  expect(expenseReceiptHref("javascript:alert(1)")).toBeNull();
  expect(expenseReceiptHref("/api/storage/objects/private/receipt")).toBe(
    "/api/storage/objects/private/receipt",
  );
});

const paidFacts = [
  ["Expense type", "paid_purchase"],
  ["Description", "Fictional disposal"],
  ["Vendor on receipt", "Fictional vendor"],
  ["Cost category", "other"],
  ["Transaction date", "2026-12-08"],
  ["Receipt currency", "USD"],
  ["Gross receipt amount (USD)", "123.45"],
  ["Tax included in receipt amount (USD; enter 0 if none)", "3.45"],
  ["Receipt or bill reference", "FICTIONAL-01"],
  ["Receipt document", "receipt-1"],
];
const enter = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
function completePaid() {
  paidFacts.forEach(([label, value]) => enter(label, value));
}
function openExpense() {
  render(<JobAccounting jobId="job-1" />);
  fireEvent.click(
    screen.getByRole("button", { name: "Record receipt-backed expense" }),
  );
}
const saveExpense = () =>
  screen.getByRole("button", { name: "Save receipt expense" });

it("identifies required and optional fields before entry and links each missing requirement to its control", () => {
  openExpense();
  expect(
    screen.getByText(/Fields marked Required must be completed/),
  ).toBeVisible();
  const description = screen.getByLabelText("Description");
  expect(description).toBeRequired();
  expect(description).toHaveAttribute("aria-required", "true");
  expect(description).toHaveAttribute("aria-invalid", "true");
  expect(description).toHaveAccessibleDescription(
    "Enter a description of the expense, up to 1,000 characters.",
  );
  expect(screen.getByLabelText("Expense notes")).not.toBeRequired();
  expect(screen.getByLabelText("Expense notes")).toHaveAttribute(
    "aria-required",
    "false",
  );
  fireEvent.click(
    screen.getByRole("button", {
      name: /Enter the vendor name shown on the receipt/,
    }),
  );
  expect(screen.getByLabelText("Vendor on receipt")).toHaveFocus();
  expect(saveExpense()).toBeDisabled();
  expect(state.operation).not.toHaveBeenCalled();
});

it.each([
  ["Expense type", "", /Choose whether this is an already paid purchase/],
  ["Description", "", /Enter a description of the expense/],
  ["Vendor on receipt", "", /Enter the vendor name shown on the receipt/],
  ["Cost category", "", /Choose the cost category/],
  ["Transaction date", "", /Enter a valid transaction date/],
  ["Receipt currency", "", /Confirm that the receipt currency is USD/],
  ["Receipt or bill reference", "", /Enter a receipt or bill reference/],
  ["Receipt document", "", /Choose a receipt document from this job/],
  [
    "Gross receipt amount (USD)",
    "0",
    /Enter a gross receipt amount greater than 0/,
  ],
  ["Gross receipt amount (USD)", "1.234", /at most two decimal places/],
  [
    "Tax included in receipt amount (USD; enter 0 if none)",
    "",
    /Enter the tax included/,
  ],
  [
    "Tax included in receipt amount (USD; enter 0 if none)",
    "123.46",
    /Tax included in the receipt cannot exceed/,
  ],
] as const)(
  "explains blocked %s and recovers without losing the remaining draft",
  (label, value, reason) => {
    openExpense();
    completePaid();
    enter("Expense notes", "Keep this fictional note");
    expect(saveExpense()).toBeEnabled();
    enter(label, value);
    expect(saveExpense()).toBeDisabled();
    expect(screen.getByLabelText(label)).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    const nextStep = screen.getByRole("button", { name: reason });
    expect(nextStep).toBeVisible();
    fireEvent.click(nextStep);
    expect(screen.getByLabelText(label)).toHaveFocus();
    expect(screen.getByLabelText("Expense notes")).toHaveValue(
      "Keep this fictional note",
    );
    completePaid();
    expect(saveExpense()).toBeEnabled();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Ready to save this local expense",
    );
    expect(screen.getByLabelText("Description")).toHaveValue(
      "Fictional disposal",
    );
    expect(state.operation).not.toHaveBeenCalled();
  },
);

it("shows contractor-only due-date and labor-relationship requirements and removes them for a paid purchase", () => {
  openExpense();
  completePaid();
  enter("Expense type", "contractor_bill");
  expect(screen.getByLabelText("Cost category")).toHaveValue("labor");
  expect(
    screen.getByRole("button", {
      name: /Enter the unpaid contractor bill's due date/,
    }),
  ).toBeVisible();
  expect(
    screen.getByRole("button", {
      name: /Choose whether this bill is additional cost/,
    }),
  ).toBeVisible();
  enter("Bill due date", "2026-12-07");
  enter("Relationship to recorded labor", "additional");
  expect(
    screen.getByRole("button", { name: /Bill due date must be on or after/ }),
  ).toBeVisible();
  expect(saveExpense()).toBeDisabled();
  enter("Bill due date", "2026-12-22");
  expect(saveExpense()).toBeEnabled();
  enter("Relationship to recorded labor", "");
  expect(saveExpense()).toBeDisabled();
  enter("Relationship to recorded labor", "additional");
  expect(saveExpense()).toBeEnabled();
  enter("Expense type", "paid_purchase");
  enter("Cost category", "other");
  expect(screen.queryByLabelText("Bill due date")).not.toBeInTheDocument();
  expect(
    screen.queryByLabelText("Relationship to recorded labor"),
  ).not.toBeInTheDocument();
  expect(saveExpense()).toBeEnabled();
  expect(state.operation).not.toHaveBeenCalled();
});

it("keeps entries and blocks saving when receipt evidence cannot load, then recovers after refresh", () => {
  const view = render(<JobAccounting jobId="job-1" />);
  fireEvent.click(
    screen.getByRole("button", { name: "Record receipt-backed expense" }),
  );
  completePaid();
  state.filesError = true;
  view.rerender(<JobAccounting jobId="job-1" />);
  expect(saveExpense()).toBeDisabled();
  expect(
    screen.getByRole("button", {
      name: /Receipt documents could not be verified/,
    }),
  ).toBeVisible();
  expect(screen.getByLabelText("Vendor on receipt")).toHaveValue(
    "Fictional vendor",
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Refresh receipt documents" }),
  );
  expect(state.refetch).toHaveBeenCalled();
  state.filesError = false;
  view.rerender(<JobAccounting jobId="job-1" />);
  expect(saveExpense()).toBeEnabled();
  expect(screen.getByLabelText("Receipt document")).toHaveValue("receipt-1");
  expect(state.operation).not.toHaveBeenCalled();
});

it("preserves an existing expense on edit cancellation and retains confirmed-export locking", () => {
  state.expenses = [
    {
      id: "expense-1",
      jobId: "job-1",
      revision: 2,
      kind: "paid_purchase",
      description: "Saved fictional expense",
      vendorName: "Saved vendor",
      category: "other",
      transactionDate: "2026-12-08",
      dueDate: null,
      relatedLaborEntryId: null,
      currency: "USD",
      amountCents: 5000,
      taxCents: 0,
      reference: "SAVED-01",
      receiptDocumentId: "receipt-1",
      notes: "Saved notes",
      exportState: "unreviewed",
    },
  ];
  const view = render(<JobAccounting jobId="job-1" />);
  fireEvent.click(screen.getByRole("button", { name: "Edit receipt expense" }));
  expect(
    screen.getByRole("button", { name: "Save expense changes" }),
  ).toBeEnabled();
  enter("Vendor on receipt", "");
  expect(
    screen.getByRole("button", { name: "Save expense changes" }),
  ).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Cancel expense" }));
  fireEvent.click(screen.getByRole("button", { name: "Edit receipt expense" }));
  expect(screen.getByLabelText("Vendor on receipt")).toHaveValue(
    "Saved vendor",
  );
  expect(screen.getByLabelText("Gross receipt amount (USD)")).toHaveValue(
    "50.00",
  );
  fireEvent.click(screen.getByRole("button", { name: "Cancel expense" }));
  state.expenses[0].exportState = "confirmed";
  view.rerender(<JobAccounting jobId="job-1" />);
  expect(
    screen.queryByRole("button", { name: "Edit receipt expense" }),
  ).not.toBeInTheDocument();
  expect(state.operation).not.toHaveBeenCalled();
});

it("retains the separate local-save boundary and disables the form while a fictional request is pending", async () => {
  let resolve!: (value: unknown) => void;
  state.operation.mockReturnValueOnce(
    new Promise((accept) => {
      resolve = accept;
    }),
  );
  openExpense();
  completePaid();
  fireEvent.click(saveExpense());
  expect(screen.getByRole("form", { name: "Receipt expense" })).toHaveAttribute(
    "aria-busy",
    "true",
  );
  expect(screen.getByRole("button", { name: "Saving…" })).toBeDisabled();
  expect(screen.getByLabelText("Vendor on receipt")).toBeDisabled();
  expect(state.operation).toHaveBeenCalledExactlyOnceWith(
    "/jobs/job-1/expenses",
    "POST",
    expect.objectContaining({
      amountCents: 12345,
      taxCents: 345,
      receiptDocumentId: "receipt-1",
      currency: "USD",
      requestKey: expect.any(String),
    }),
  );
  resolve({});
  await waitFor(() =>
    expect(
      screen.queryByRole("form", { name: "Receipt expense" }),
    ).not.toBeInTheDocument(),
  );
});
