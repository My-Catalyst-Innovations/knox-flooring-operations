import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BarcodeFormat } from "@zxing/library";
const camera = vi.hoisted(() => ({ decode: vi.fn() }));
vi.mock("@zxing/browser", () => ({ BrowserMultiFormatReader: class { decodeFromConstraints = camera.decode; } }));
beforeEach(() => {
  camera.decode.mockReset().mockResolvedValue({ stop: vi.fn() });
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: vi.fn() } });
});
import { operation } from "@/lib/operations";
import type { Product } from "@/lib/types";
import { StockActivity } from "./StockActivity";

const product: Product = {
  id: "oak",
  name: "Sample oak",
  sku: "KF-OAK",
  category: "Hardwood",
  supplier: "Fixture Supply",
  color: "",
  unit: "box",
  cost: 48,
  price: 69,
  quantityOnHand: 10,
  inventoryType: "Inventory",
  active: true,
  notes: "",
  createdAt: "",
  updatedAt: "",
};

vi.mock("@/contexts/auth", () => ({
  useAuth: () => ({ user: { role: "operations" } }),
}));
vi.mock("@/hooks/use-store", () => ({
  useStore: () => ({
    jobs: [{ id: "job-1", jobNumber: "JOB-1", customerName: "Fixture" }],
    queryState: { jobs: { isLoading: false, error: null } },
  }),
}));
vi.mock("@/lib/operations", () => ({
  operation: vi.fn(),
  quantity: String,
  useRefreshOperations: () => vi.fn().mockResolvedValue(undefined),
  useOperation: (path: string) => ({
    allowed: true,
    data: path === "/inventory/warehouses"
      ? [{ id: "north", name: "North warehouse" }]
      : path === "/inventory/bins"
        ? [{ id: "a1", warehouseId: "north", code: "A-01" }]
        : path.startsWith("/inventory/bin-stock?")
          ? [{ warehouseId: "north", productId: "oak", binId: "a1", onHand: 6 }]
          : path.startsWith("/inventory/reservations?")
      ? [
          {
            id: "reservation-1",
            jobId: "job-1",
            quantity: 3,
            warehouseId: null,
            status: "Active",
            revision: 1,
          },
        ]
      : [],
  }),
}));
vi.mock("./WarehouseTransfers", () => ({ WarehouseTransfers: () => null }));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it("checks scanner input, blocks a wrong item, and submits the corrected label with the issue", async () => {
  vi.mocked(operation)
    .mockRejectedValueOnce(
      new Error("This label belongs to a different product."),
    )
    .mockResolvedValue(undefined);
  render(<StockActivity product={product} onClose={vi.fn()} />);
  fireEvent.change(screen.getByLabelText("Action"), {
    target: { value: "consume" },
  });
  fireEvent.change(screen.getByLabelText("Quantity (box)"), {
    target: { value: "2" },
  });
  fireEvent.change(screen.getByLabelText("Related job"), {
    target: { value: "job-1" },
  });
  fireEvent.change(screen.getByLabelText("Reason"), {
    target: { value: "Used for installation" },
  });
  const label = screen.getByRole("textbox", {
    name: "Product label (optional)",
  });
  fireEvent.change(label, { target: { value: "KF-WRONG" } });
  fireEvent.keyDown(label, { key: "Enter" });
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "different product",
  );
  expect(
    screen.getByRole("button", { name: "Record activity" }),
  ).toBeDisabled();
  expect(vi.mocked(operation).mock.calls).toEqual([
    [
      "/inventory/verify-product-label",
      "POST",
      { productId: "oak", labelCode: "KF-WRONG" },
    ],
  ]);

  fireEvent.change(label, { target: { value: " 000824 " } });
  fireEvent.click(screen.getByRole("button", { name: "Check label" }));
  expect(await screen.findByText("Label matches Sample oak.")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Record activity" }));
  await waitFor(() =>
    expect(operation).toHaveBeenCalledWith(
      "/inventory/movements",
      "POST",
      expect.objectContaining({
        productId: "oak",
        jobId: "job-1",
        kind: "consume",
        labelCode: "000824",
      }),
    ),
  );
  expect(await screen.findByText("Stock activity recorded.")).toBeVisible();
});

it("preserves the manual reservation issue and also accepts a scanned code", async () => {
  vi.mocked(operation).mockResolvedValue(undefined);
  render(<StockActivity product={product} onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Record used" }));
  expect(
    await screen.findByText("Reserved stock recorded as used."),
  ).toBeVisible();
  expect(operation).toHaveBeenCalledWith(
    "/inventory/reservations/reservation-1",
    "PATCH",
    { revision: 1, status: "Consumed", labelCode: undefined },
  );
  fireEvent.change(
    screen.getByRole("textbox", { name: "Product label (optional)" }),
    { target: { value: "MFR-6" } },
  );
  fireEvent.click(screen.getByRole("button", { name: "Record used" }));
  await waitFor(() =>
    expect(operation).toHaveBeenLastCalledWith(
      "/inventory/reservations/reservation-1",
      "PATCH",
      { revision: 1, status: "Consumed", labelCode: "MFR-6" },
    ),
  );
  expect(
    screen.queryByText("Label matches Sample oak."),
  ).not.toBeInTheDocument();
});

it("shows a SKU's bin and records a movement in the selected warehouse bin", async () => {
  vi.mocked(operation).mockResolvedValue(undefined);
  render(<StockActivity product={product} onClose={vi.fn()} />);
  expect(screen.getByRole("link", { name: "North warehouse · A-01" }))
    .toHaveAttribute("href", "/inventory/bins?warehouse=north&bin=a1");
  fireEvent.change(screen.getByLabelText("Warehouse"), { target: { value: "north" } });
  fireEvent.change(screen.getByLabelText("Bin"), { target: { value: "a1" } });
  fireEvent.change(screen.getByLabelText("Quantity (box)"), { target: { value: "2" } });
  fireEvent.change(screen.getByLabelText("Reason"), { target: { value: "Unplanned delivery" } });
  fireEvent.click(screen.getByRole("button", { name: "Record activity" }));
  expect(await screen.findByText("Stock activity recorded.")).toBeVisible();
  expect(operation).toHaveBeenCalledWith("/inventory/movements", "POST", expect.objectContaining({
    productId: "oak", warehouseId: "north", binId: "a1", quantity: 2, kind: "receipt",
  }));
});


async function scanProduct(code: string) {
  fireEvent.click(screen.getByRole("button", { name: "Scan with camera" }));
  await waitFor(() => expect(camera.decode).toHaveBeenCalled());
  act(() => { for (let i=0;i<3;i++) camera.decode.mock.calls[0][2]({ getText: () => code, getBarcodeFormat: () => BarcodeFormat.EAN_13 }, undefined, { stop: vi.fn() }); });
}

it("checks camera manufacturer codes without recording stock and asks before filling the field", async () => {
  vi.mocked(operation).mockResolvedValue(undefined);
  render(<StockActivity product={product} onClose={vi.fn()} />);
  const input = screen.getByRole("textbox", { name: "Product label (optional)" });
  await scanProduct("0001234567895");
  expect(await screen.findByText("Ready to use: Sample oak")).toBeVisible();
  expect(operation).toHaveBeenCalledExactlyOnceWith("/inventory/verify-product-label", "POST", { productId: "oak", labelCode: "0001234567895" }, expect.any(AbortSignal));
  expect(input).toHaveValue("");
  fireEvent.click(screen.getByRole("button", { name: "Use product label" }));
  expect(input).toHaveValue("0001234567895");
  expect(screen.getByText("Label matches Sample oak.")).toBeVisible();
  expect(operation).toHaveBeenCalledTimes(1);
});

it("keeps the product camera open for a rejected manufacturer code", async () => {
  vi.mocked(operation).mockRejectedValue(new Error("This label belongs to a different product."));
  render(<StockActivity product={product} onClose={vi.fn()} />);
  const input = screen.getByRole("textbox", { name: "Product label (optional)" });
  await scanProduct("0001234567895");
  expect(await screen.findByRole("alert")).toHaveTextContent("different product");
  expect(screen.queryByRole("button", { name: "Use product label" })).not.toBeInTheDocument();
  expect(input).toHaveValue("");
  expect(operation).toHaveBeenCalledTimes(1);
});
