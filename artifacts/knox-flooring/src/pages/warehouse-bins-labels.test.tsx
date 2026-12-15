import {
  act,
  cleanup,
  waitFor,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BarcodeFormat } from "@zxing/library";
const camera = vi.hoisted(() => ({ decode: vi.fn() }));
vi.mock("@zxing/browser", () => ({ BrowserMultiFormatReader: class { decodeFromConstraints = camera.decode; } }));
beforeEach(() => {
  camera.decode.mockReset().mockResolvedValue({ stop: vi.fn() });
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: vi.fn() } });
});
import WarehouseBins from "./warehouse-bins";

vi.mock("@/hooks/use-store", () => ({
  useStore: () => ({
    jobs: [],
    products: [],
    queryState: { products: { isLoading: false, error: null } },
  }),
}));
vi.mock("@/lib/operations", async (original) => ({
  ...(await original<typeof import("@/lib/operations")>()),
  useRefreshOperations: () => vi.fn(),
  useOperation: (path: string) => ({
    allowed: true,
    isLoading: false,
    isError: false,
    data:
      path === "/inventory/warehouses"
        ? [
            { id: "office", name: "Office warehouse" },
            { id: "remote", name: "Remote warehouse" },
          ]
        : path === "/inventory/bins"
          ? [{ id: "shelf-7", warehouseId: "remote", code: "S-07" }]
          : [],
  }),
}));

afterEach(cleanup);

it("opens an exact scanned bin in its warehouse and prints the same stable location code", () => {
  window.history.replaceState({}, "", "/inventory/bins");
  render(<WarehouseBins />);
  fireEvent.change(screen.getByLabelText("Scan a location label"), {
    target: { value: "BIN:shelf-7" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Open location" }));
  expect(screen.getByLabelText("Warehouse", { exact: true })).toHaveValue(
    "remote",
  );
  expect(screen.getByLabelText("Bin", { exact: true })).toHaveValue("shelf-7");
  fireEvent.click(screen.getByRole("button", { name: "Print bin label" }));
  const preview = within(screen.getByRole("dialog", { name: "Bin label" }));
  expect(preview.getByText("S-07")).toBeVisible();
  expect(
    preview.getByRole("img", { name: "Code 128 barcode for BIN:shelf-7" }),
  ).toBeVisible();
});


async function cameraLocation(code: string) {
  fireEvent.click(screen.getByRole("button", { name: "Scan with camera" }));
  await waitFor(() => expect(camera.decode).toHaveBeenCalled());
  act(() => { for (let i=0;i<3;i++) camera.decode.mock.calls[0][2]({ getText: () => code, getBarcodeFormat: () => BarcodeFormat.CODE_128 }, undefined, { stop: vi.fn() }); });
}

it("checks a camera bin against current warehouses before selecting it", async () => {
  window.history.replaceState({}, "", "/inventory/bins");
  render(<WarehouseBins />);
  await cameraLocation("BIN:shelf-7");
  expect(await screen.findByText("Ready to use: Remote warehouse · S-07")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Use location" }));
  expect(screen.getByPlaceholderText("Scan or enter a warehouse or bin code")).toHaveValue("BIN:shelf-7");
  fireEvent.click(screen.getByRole("button", { name: "Open location" }));
  expect(screen.getByLabelText("Warehouse", { exact: true })).toHaveValue("remote");
  expect(screen.getByLabelText("Bin", { exact: true })).toHaveValue("shelf-7");
});

it.each(["BIN:other-company-bin", "WH:missing-warehouse", "PIECE:ROLL-1"])("refuses an unknown or wrong-kind camera location %s", async code => {
  window.history.replaceState({}, "", "/inventory/bins");
  render(<WarehouseBins />);
  await cameraLocation(code);
  expect(await screen.findByRole("alert")).toHaveTextContent("No warehouse or bin matches");
  expect(screen.queryByRole("button", { name: "Use location" })).not.toBeInTheDocument();
  expect(screen.getByPlaceholderText("Scan or enter a warehouse or bin code")).toHaveValue("");
  expect(window.location.search).toBe("");
});
