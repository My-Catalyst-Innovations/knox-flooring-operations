import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FinancialOpeningCosts } from "./FinancialOpeningCosts";

const state = vi.hoisted(() => ({
  user: null as any,
  choicesError: false,
  historyError: false,
  records: [] as any[],
  operation: vi.fn(),
  queries: [] as string[],
}));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: state.user }) }));
vi.mock("@/lib/operations", () => ({
  operation: state.operation,
  useOperation: (path: string, roles: string[]) => {
    if (!roles.includes("owner"))
      return {
        data: undefined,
        isLoading: false,
        isError: false,
        refetch: vi.fn(),
      };
    state.queries.push(path);
    const choices = path.includes("/choices?");
    return {
      data: choices
        ? {
            openings: [
              {
                id: "original-opening",
                productId: "product-one",
                productName: "Fictional flooring",
                productSku: "TEST-OPENING",
                unit: "sqft",
                warehouseId: "warehouse-one",
                warehouseName: "Fictional warehouse",
                binId: null,
                binName: null,
                quantity: 200,
                recordedAt: "2026-12-10T09:00:00Z",
                reason: "Opening stock",
              },
            ],
            truncated: false,
            eligibilityVerified: false,
          }
        : state.records,
      isLoading: false,
      isError: choices ? state.choicesError : state.historyError,
      refetch: vi.fn(),
    };
  },
}));
function reviewed() {
  return {
    id: "review-one",
    batchId: "batch-one",
    sourceStockId: "ST01",
    fingerprint: "review-fingerprint",
    payload: {
      input: {
        sourceStockId: "ST01",
        openingMovementId: "original-opening",
        sourceQuantity: "200",
        sourceValueCents: 40000,
        evidenceReference: "fictional-opening-report.csv",
        note: "Original source value checked against opening record.",
      },
      snapshot: {
        productName: "Fictional flooring",
        quantity: 200,
        unit: "sqft",
        unitCost: "2.00",
        quantityOnHand: 300,
      },
    },
    reviewedAt: "2026-12-11T09:00:00Z",
    movementId: null,
    committedAt: null,
  };
}
beforeEach(() => {
  vi.clearAllMocks();
  state.user = {
    id: "actual-owner",
    role: "owner",
    actualRole: "owner",
    previewRole: null,
  };
  state.choicesError = false;
  state.historyError = false;
  state.records = [];
  state.queries = [];
});
afterEach(cleanup);

it("has a discoverable stock review without reading financial choices before it opens", () => {
  render(<FinancialOpeningCosts batchId="batch-one" />);
  expect(
    screen.getByRole("button", { name: "Review opening stock costs" }),
  ).toBeVisible();
  expect(state.queries).toEqual([]);
  fireEvent.click(
    screen.getByRole("button", { name: "Review opening stock costs" }),
  );
  expect(
    screen.getByRole("combobox", { name: "Original opening record" }),
  ).toHaveValue("");
  expect(
    screen.getByRole("option", {
      name: /Fictional flooring.*200 sqft.*Fictional warehouse/,
    }),
  ).toBeVisible();
});

it("reviews actual source quantity and value then retries only the exact cost attribution after a lost reply", async () => {
  state.operation
    .mockResolvedValueOnce(reviewed())
    .mockRejectedValueOnce(new Error("Lost save reply"));
  render(<FinancialOpeningCosts batchId="batch-one" />);
  fireEvent.click(
    screen.getByRole("button", { name: "Review opening stock costs" }),
  );
  fireEvent.change(screen.getByLabelText("Original opening record"), {
    target: { value: "original-opening" },
  });
  fireEvent.change(screen.getByLabelText("Source stock record ID"), {
    target: { value: "ST01" },
  });
  fireEvent.change(
    screen.getByLabelText("Source quantity in the selected stock unit"),
    { target: { value: "200" } },
  );
  fireEvent.change(screen.getByLabelText("Source opening value (USD)"), {
    target: { value: "400" },
  });
  fireEvent.change(screen.getByLabelText("Opening value evidence reference"), {
    target: { value: "fictional-opening-report.csv" },
  });
  fireEvent.change(screen.getByLabelText("Opening cost review explanation"), {
    target: { value: "Original source value checked against opening record." },
  });
  fireEvent.click(
    screen.getByRole("button", { name: "Preview opening cost attribution" }),
  );
  expect(
    await screen.findByRole("region", { name: "Reviewed opening cost" }),
  ).toHaveTextContent("Current total stock: 300 sqft");
  expect(state.operation.mock.calls[0][2]).toMatchObject({
    sourceStockId: "ST01",
    openingMovementId: "original-opening",
    sourceQuantity: "200",
    sourceValueCents: 40000,
  });
  expect(
    screen.getByRole("button", { name: "Record reviewed opening cost" }),
  ).toBeDisabled();
  fireEvent.click(
    screen.getByLabelText(/I reviewed this source quantity and value/),
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Record reviewed opening cost" }),
  );
  expect(
    await screen.findByText(/opening-cost save outcome is unconfirmed/),
  ).toBeVisible();
  const first = structuredClone(state.operation.mock.calls[1][2]);
  state.operation.mockResolvedValueOnce({
    ...reviewed(),
    movementId: "same-cost-movement",
    committedAt: "2026-12-11T09:01:00Z",
  });
  fireEvent.click(
    screen.getByRole("button", { name: "Retry the same opening-cost save" }),
  );
  await waitFor(() => expect(state.operation).toHaveBeenCalledTimes(3));
  expect(state.operation.mock.calls[2][2]).toEqual(first);
  expect(first).toEqual({
    fingerprint: "review-fingerprint",
    confirmNoQuantityChange: true,
  });
  expect(
    await screen.findByText(
      /Opening cost attribution is retained. No stock quantity was added/,
    ),
  ).toBeVisible();
});

it("does not offer a new attribution while retained opening history is unavailable", () => {
  state.historyError = true;
  render(<FinancialOpeningCosts batchId="batch-one" />);
  fireEvent.click(
    screen.getByRole("button", { name: "Review opening stock costs" }),
  );
  expect(
    screen.getByRole("button", { name: "Preview opening cost attribution" }),
  ).toBeDisabled();
  expect(screen.getByRole("alert")).toHaveTextContent(
    "history could not be loaded",
  );
  expect(state.operation).not.toHaveBeenCalled();
});

it("resumes a saved review using its frozen original source instead of asking for internal identifiers", () => {
  state.records = [reviewed()];
  render(<FinancialOpeningCosts batchId="batch-one" />);
  fireEvent.click(
    screen.getByRole("button", { name: "Review opening stock costs" }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Resume reviewed source ST01" }),
  );
  expect(
    screen.getByRole("region", { name: "Reviewed opening cost" }),
  ).toHaveTextContent("Source value: $400.00");
  expect(
    screen.getByRole("button", { name: "Record reviewed opening cost" }),
  ).toBeDisabled();
  expect(state.operation).not.toHaveBeenCalled();
});
