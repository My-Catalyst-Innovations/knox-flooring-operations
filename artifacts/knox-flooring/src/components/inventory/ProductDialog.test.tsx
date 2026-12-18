import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Product } from "@/lib/types";
import { ProductDialog } from "./ProductDialog";

const mutations = vi.hoisted(() => ({ addProduct: vi.fn(), updateProduct: vi.fn() }));
vi.mock("@/hooks/use-store", () => ({ useStore: () => mutations }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/lib/file-upload", () => ({
  supportedImageTypes: "image/*",
  useStoredFileUpload: () => ({ uploadFile: vi.fn(), isUploading: false }),
}));
vi.mock("./CameraScanButton", () => ({
  CameraScanButton: ({ onScan, buttonLabel }: { onScan: (code: string) => void; buttonLabel: string }) =>
    <button type="button" onClick={() => onScan("000932")}>{buttonLabel}</button>,
}));

const savedProduct: Product = {
  id: "fictional-product", name: "Fictional Tile", category: "Tile", sku: "TILE-01", barcode: "000111", revision: 4,
  supplier: "", color: "", unit: "sqft", cost: 1, price: 2, quantityOnHand: 0, inventoryType: "Inventory",
  active: true, notes: "", createdAt: "2026-12-16", updatedAt: "2026-12-16",
};

beforeEach(() => { vi.clearAllMocks(); });
afterEach(cleanup);

it("puts a scanned code in the barcode field and preserves the separately entered internal SKU", async () => {
  render(<ProductDialog open onOpenChange={vi.fn()} />);
  fireEvent.change(screen.getByLabelText("Product Name"), { target: { value: "Fictional tile" } });
  fireEvent.change(screen.getByLabelText("Internal SKU"), { target: { value: "MY-SKU" } });
  fireEvent.click(screen.getByRole("button", { name: "Scan barcode" }));
  expect(screen.getByLabelText("Product barcode (optional)")).toHaveValue("000932");
  fireEvent.click(screen.getByRole("button", { name: "Add product" }));
  await waitFor(() => expect(mutations.addProduct).toHaveBeenCalledWith(expect.objectContaining({
    sku: "MY-SKU", barcode: "000932",
  })));
});

it("passes the revision when removing a barcode and omits untouched barcodes in other edits", async () => {
  const view = render(<ProductDialog open onOpenChange={vi.fn()} product={savedProduct} />);
  expect(screen.getByLabelText("Product barcode (optional)")).toHaveValue("000111");
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(mutations.updateProduct).toHaveBeenCalledTimes(1));
  expect(mutations.updateProduct.mock.calls[0][1]).not.toHaveProperty("barcode");
  view.unmount();
  render(<ProductDialog open onOpenChange={vi.fn()} product={savedProduct} />);
  fireEvent.change(screen.getByLabelText("Product barcode (optional)"), { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(mutations.updateProduct).toHaveBeenLastCalledWith(savedProduct.id,
    expect.objectContaining({ barcode: null, revision: 4 }),
  ));
});
