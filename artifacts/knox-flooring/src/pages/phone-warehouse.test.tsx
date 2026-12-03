import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PhoneWarehouse, { PhoneWarehouseWorkflow, PhoneTestLabels, PhonePracticeResults } from "./phone-warehouse";
import { operation } from "@/lib/operations";
import { ApiError } from "@workspace/api-client-react";
import type { Job, Product } from "@/lib/types";
import type { PurchaseOrder } from "@/lib/purchasing";
import type { PhoneAction, PhoneTestKit, PhoneTestKitState } from "@/lib/phone-warehouse";

const state = vi.hoisted(() => ({ role: "owner", queryError: false, lookupCode: "000824", trackedMaterialCost: undefined as number | undefined, refresh: vi.fn().mockResolvedValue(undefined) }));
const product = { id: "product", name: "Practice LVP", sku: "CW-PHONE-LVP-001", active: true, inventoryType: "Inventory", unit: "box", cost: 48 } as Product;
const job = { id: "job", jobNumber: "PHONE-001", customerName: "Practice customer" } as Job;
const warehouses = [{ id: "warehouse", name: "Practice warehouse" }, { id: "truck", name: "Practice truck" }];
const bins = [{ id: "a", warehouseId: "warehouse", code: "Receiving" }, { id: "b", warehouseId: "warehouse", code: "A-01" }];
const order = { id: "po", orderNumber: "PHONE-PO-001", supplier: "Practice supplier", status: "Ordered", warehouseId: "warehouse", revision: 3, lines: [{ id: "line", productId: "product", quantity: 50, receivedQuantity: 0, unitCost: "48.000000", unit: "box" }] } as PurchaseOrder;
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: { role: state.role, actualRole: state.role } }) }));
vi.mock("@/hooks/use-store", () => ({ useStore: () => ({ products: [product], jobs: [job], queryState: { products: { isLoading: false }, jobs: { isLoading: false } } }) }));
vi.mock("@/components/inventory/CameraScanButton", () => ({ CameraScanButton: ({ onScan, disabled }: { onScan(code: string): void; disabled: boolean }) => <button type="button" disabled={disabled} onClick={() => onScan(state.lookupCode)}>Scan with camera</button> }));
vi.mock("@/components/inventory/StockCounts", () => ({ StockCounts: () => <p>Owner count review</p> }));
vi.mock("@/lib/operations", () => ({
  operation: vi.fn(), currency: (n: number) => `$${n.toFixed(2)}`, useRefreshOperations: () => state.refresh,
  useOperation: (path: string) => ({ allowed: true, isLoading: false, isError: state.queryError, refetch: vi.fn(), data:
    path === "/inventory/warehouses" ? warehouses : path === "/inventory/bins" ? bins : path === "/inventory/purchase-orders" ? [order] :
    path === "/inventory/phone-test-kit" ? { available: true, practiceUrl: null, kit: null } :
    path === "/jobs/job" ? { trackedMaterialCost: state.trackedMaterialCost } :
    path === "/inventory/summary" ? [{ productId: "product", onHand: 50, reserved: 30, available: 20, locations: [{ warehouseId: "warehouse", onHand: 50, reserved: 30, available: 20 }] }] :
    path.startsWith("/inventory/movements?") ? [{ id: "issue", productId: "product", jobId: "job", quantity: -30, kind: "consume", reason: "Practice issue", createdAt: "2026-12-03T12:00:00Z" }] :
    path.startsWith("/inventory/reservations?") ? [{ id: "reservation", productId: "product", warehouseId: "warehouse", jobId: "job", quantity: 30, status: "Active", revision: 2 }] : [],
  }),
}));

function mount(action: PhoneAction, extra: Record<string, unknown> = {}) {
  return render(<PhoneWarehouseWorkflow action={action} products={[product]} jobs={[job]} warehouses={warehouses} bins={bins} orders={[order]} unavailable={false} online onExit={vi.fn()} {...extra} />);
}
function choose(label: string, value: string) { fireEvent.change(screen.getByLabelText(label), { target: { value } }); }
function identify() { choose("Or choose a product", "product"); }
function location() { choose("Warehouse", "warehouse"); choose("Bin", "a"); }
async function confirm() {
  fireEvent.click(screen.getByRole("button", { name: "Review action" }));
  expect(screen.getByRole("region", { name: "Review warehouse action" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Confirm and save" }));
  await waitFor(() => expect(state.refresh).toHaveBeenCalled());
}
beforeEach(() => {
  sessionStorage.clear();
  state.role = "owner"; state.queryError = false; state.lookupCode = "000824"; state.trackedMaterialCost = undefined;
  vi.spyOn(window, "confirm").mockReturnValue(true);
  vi.mocked(operation).mockImplementation(async path => path.includes("/snapshot?") ? { productId: "product", warehouseId: "warehouse", binId: "a", bookedQuantity: 22, unit: "box", snapshotKey: "snapshot" } : path.startsWith("/inventory/resolve-code?") ? { productId: "product", code: "000824", name: "Practice LVP", sku: "CW-PHONE-LVP-001" } : undefined);
});
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.restoreAllMocks(); });

describe("phone warehouse actual action controls", () => {
  it("requires review then receives the ordered goods at the existing purchase cost", async () => {
    mount("receive"); identify(); choose("Purchase order", "po"); choose("Bin", "a"); choose("Quantity (box)", "50");
    fireEvent.click(screen.getByRole("button", { name: "Review action" }));
    expect(operation).not.toHaveBeenCalled(); expect(screen.getByText("$48.00")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Confirm and save" }));
    await waitFor(() => expect(operation).toHaveBeenCalledWith("/inventory/purchase-orders/po/receive", "POST", expect.objectContaining({ revision: 3, lines: [{ lineId: "line", quantity: 50, binId: "a" }], idempotencyKey: expect.any(String) })));
  });
  it("moves the selected product between named bins with no printed location code", async () => {
    mount("move"); identify(); choose("Source warehouse", "warehouse"); choose("Source bin", "a"); choose("Destination warehouse", "warehouse"); choose("Destination bin", "b"); choose("Quantity (box)", "50"); choose("Reference or reason", "Put away delivery"); await confirm();
    expect(operation).toHaveBeenCalledWith("/inventory/bin-moves", "POST", expect.objectContaining({ productId: "product", fromBinId: "a", toBinId: "b", quantity: 50 }));
  });
  it("reserves without consuming stock", async () => {
    mount("reserve"); identify(); choose("Warehouse", "warehouse"); choose("Job", "job"); choose("Quantity (box)", "30"); await confirm();
    expect(operation).toHaveBeenCalledWith("/inventory/reservations", "POST", expect.objectContaining({ warehouseId: "warehouse", jobId: "job", quantity: 30 }));
  });
  it("issues the whole selected reservation using its revision", async () => {
    mount("issue"); identify(); location(); choose("Job", "job"); choose("Reservation to issue", "reservation");
    expect(screen.getByLabelText("Quantity (box)")).toBeDisabled(); await confirm();
    expect(operation).toHaveBeenCalledWith("/inventory/reservations/reservation", "PATCH", { revision: 2, status: "Consumed", binId: "a" });
  });
  it("returns two boxes linked to the original job issue", async () => {
    mount("return"); identify(); choose("Warehouse", "warehouse"); choose("Return to bin", "a"); choose("Job", "job"); choose("Original job issue", "issue"); choose("Quantity (box)", "2"); choose("Reference or reason", "Unused boxes"); await confirm();
    expect(operation).toHaveBeenCalledWith("/inventory/movements", "POST", expect.objectContaining({ kind: "return", quantity: 2, jobId: "job", returnOfMovementId: "issue" }));
  });
  it("takes a count snapshot and submits for review instead of writing an adjustment", async () => {
    mount("count"); identify(); location(); fireEvent.click(screen.getByRole("button", { name: "Start count" }));
    await screen.findByLabelText("Counted quantity (box)"); choose("Counted quantity (box)", "22"); await confirm();
    expect(operation).toHaveBeenCalledWith("/inventory/stock-counts", "POST", expect.objectContaining({ countedQuantity: 22, snapshotKey: "snapshot", reason: "count", binId: "a" }));
    expect(vi.mocked(operation).mock.calls.some(([path]) => path === "/inventory/movements")).toBe(false);
  });
  it("resolves a camera code preserving leading zeroes without posting inventory", async () => {
    mount("reserve"); fireEvent.click(screen.getByRole("button", { name: "Scan with camera" }));
    await screen.findByText("Matched Practice LVP. Review the product and quantity before saving.");
    expect(operation).toHaveBeenCalledExactlyOnceWith("/inventory/resolve-code?code=000824");
    expect(screen.getByLabelText("Or choose a product")).toHaveValue("product");
  });
  it("clears a prior product when a new code is unknown so it cannot be used accidentally", async () => {
    mount("reserve"); identify(); vi.mocked(operation).mockRejectedValueOnce(new Error("No exact product match"));
    fireEvent.click(screen.getByRole("button", { name: "Scan with camera" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("No exact product match");
    expect(screen.getByLabelText("Or choose a product")).toHaveValue("");
    expect(screen.getByRole("button", { name: "Review action" })).toBeDisabled();
  });
  it("retains the idempotency key on uncertain retry and generates a new one after a confirmed save", async () => {
    mount("reserve"); identify(); choose("Warehouse", "warehouse"); choose("Job", "job"); choose("Quantity (box)", "30");
    vi.mocked(operation).mockRejectedValueOnce(new Error("Connection lost"));
    fireEvent.click(screen.getByRole("button", { name: "Review action" })); fireEvent.click(screen.getByRole("button", { name: "Confirm and save" }));
    await screen.findByText("Connection lost"); const firstKey = (vi.mocked(operation).mock.calls[0][2] as { idempotencyKey: string }).idempotencyKey;
    expect(screen.getByRole("button", { name: "Back to edit" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Change task" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm and save" })); await waitFor(() => expect(state.refresh).toHaveBeenCalledTimes(1));
    expect((vi.mocked(operation).mock.calls[1][2] as { idempotencyKey: string }).idempotencyKey).toBe(firstKey);
    choose("Quantity (box)", "30"); await confirm();
    expect((vi.mocked(operation).mock.calls[2][2] as { idempotencyKey: string }).idempotencyKey).not.toBe(firstKey);
  });
  it("disables saving offline and when required inventory queries fail", () => {
    const view = mount("reserve", { online: false }); expect(screen.getByRole("button", { name: "Review action" })).toBeDisabled(); view.unmount();
    state.queryError = true; mount("reserve"); identify(); choose("Warehouse", "warehouse"); choose("Job", "job"); choose("Quantity (box)", "30");
    expect(screen.getByRole("button", { name: "Review action" })).toBeDisabled(); expect(operation).not.toHaveBeenCalled();
  });
  it("keeps installer and sales roles out of Warehouse Mode", () => {
    for (const role of ["installer", "sales"]) { state.role = role; const view = render(<PhoneWarehouse />); expect(screen.getByRole("alert")).toHaveTextContent("owner and operations"); expect(screen.queryByText("Prepare practice inventory")).not.toBeInTheDocument(); view.unmount(); }
  });
  it("shows six named tasks and owner-only preparation", () => {
    const view = render(<PhoneWarehouse />);
    for (const action of ["Receive", "Move", "Reserve", "Issue", "Return", "Count"]) expect(screen.getByRole("button", { name: action })).toBeVisible();
    expect(screen.getByRole("button", { name: "Prepare practice inventory" })).toBeVisible(); view.unmount();
    state.role = "operations"; render(<PhoneWarehouse />); expect(screen.queryByRole("button", { name: "Prepare practice inventory" })).not.toBeInTheDocument();
  });
  it("renders sample barcodes and explains the one-phone manual fallback", () => {
    render(<PhoneTestLabels state={{ available: true, practiceUrl: null, kit: { version: "v1", products: [{ ...product, barcode: product.sku, manufacturerPartNumber: "DEMO-LVP", supplierSku: "DEMO-SUP", unitCost: "48" }], warehouse: warehouses[0], truck: warehouses[1], bins, job, purchaseOrder: order } } as PhoneTestKitState} />);
    fireEvent.click(screen.getByText("Practice barcodes and test instructions"));
    expect(screen.getByRole("img", { name: "Practice barcode CW-PHONE-LVP-001" })).toBeInTheDocument();
    expect(screen.getByText(/If you only have one phone/)).toBeInTheDocument();
  });
  it("shows persisted practice-job material cost even outside a selected Issue or Return form", () => {
    state.trackedMaterialCost = 1344;
    const kit: PhoneTestKit = { version: "v1", products: [{ id: product.id, name: product.name, sku: product.sku, unit: product.unit, barcode: product.sku, manufacturerPartNumber: "DEMO-LVP", supplierSku: "DEMO-SUP", unitCost: 48 }], job, warehouse: warehouses[0], truck: warehouses[1], bins, purchaseOrder: order };
    const view = render(<PhonePracticeResults kit={kit} />);
    expect(screen.getByRole("region", { name: "Saved practice results" })).toHaveTextContent("$1344.00");
    expect(screen.getByRole("link", { name: "View practice job" })).toHaveAttribute("href", "/jobs/job");
    view.unmount(); state.trackedMaterialCost = undefined;
    render(<PhonePracticeResults kit={kit} />);
    expect(screen.getByText("Not available yet")).toBeVisible(); expect(screen.queryByText("$0.00")).not.toBeInTheDocument();
  });
  it("recovers an uncertain request after remount and retries the original body and key", async () => {
    const view = mount("reserve", { recoveryKey: "phone-test-owner" }); identify(); choose("Warehouse", "warehouse"); choose("Job", "job"); choose("Quantity (box)", "30");
    vi.mocked(operation).mockRejectedValueOnce(new Error("Lost response after write"));
    fireEvent.click(screen.getByRole("button", { name: "Review action" })); fireEvent.click(screen.getByRole("button", { name: "Confirm and save" }));
    await screen.findByText("Lost response after write"); const original = vi.mocked(operation).mock.calls[0];
    expect(sessionStorage.getItem("phone-test-owner")).toBeTruthy(); view.unmount();
    mount("reserve", { recoveryKey: "phone-test-owner" });
    expect(screen.getByRole("button", { name: "Back to edit" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm and save" })); await waitFor(() => expect(state.refresh).toHaveBeenCalled());
    expect(vi.mocked(operation).mock.calls[1]).toEqual(original); expect(sessionStorage.getItem("phone-test-owner")).toBeNull();
  });
  it("keeps an acknowledged save successful if refreshing balances fails", async () => {
    mount("reserve"); identify(); choose("Warehouse", "warehouse"); choose("Job", "job"); choose("Quantity (box)", "30");
    state.refresh.mockRejectedValueOnce(new Error("Refresh failed")); await confirm();
    expect(screen.getByText("Stock reserved for the job. On-hand quantity has not changed.")).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent("The action was saved, but balances could not refresh");
    expect(screen.queryByText("Confirm and save")).not.toBeInTheDocument();
  });
  it("preserves an existing uncertain recovery when storage fails before retrying", async () => {
    mount("reserve", { recoveryKey: "phone-storage-retry" }); identify(); choose("Warehouse", "warehouse"); choose("Job", "job"); choose("Quantity (box)", "30");
    vi.mocked(operation).mockRejectedValueOnce(new Error("Original response lost"));
    fireEvent.click(screen.getByRole("button", { name: "Review action" })); fireEvent.click(screen.getByRole("button", { name: "Confirm and save" }));
    await screen.findByText("Original response lost"); const originalRecovery = sessionStorage.getItem("phone-storage-retry"); const originalCall = vi.mocked(operation).mock.calls[0];
    expect(originalRecovery).toBeTruthy();
    vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => { throw new Error("Storage unavailable"); });
    fireEvent.click(screen.getByRole("button", { name: "Confirm and save" }));
    await screen.findByText("This browser could not preserve a recovery record. Enable session storage before saving inventory.");
    expect(sessionStorage.getItem("phone-storage-retry")).toBe(originalRecovery);
    expect(operation).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Back to edit" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm and save" }));
    await waitFor(() => expect(state.refresh).toHaveBeenCalled());
    expect(vi.mocked(operation).mock.calls[1]).toEqual(originalCall);
    expect(sessionStorage.getItem("phone-storage-retry")).toBeNull();
  });
  it("preserves edited quantity when the user declines replacing a scanned product", async () => {
    mount("reserve"); identify(); choose("Warehouse", "warehouse"); choose("Quantity (box)", "30");
    vi.mocked(window.confirm).mockReturnValueOnce(false); fireEvent.click(screen.getByRole("button", { name: "Scan with camera" }));
    expect(screen.getByLabelText("Quantity (box)")).toHaveValue(30); expect(operation).not.toHaveBeenCalled();
  });
  it("requires matching a newly typed code even after an earlier camera match", async () => {
    mount("reserve"); fireEvent.click(screen.getByRole("button", { name: "Scan with camera" })); await screen.findByText(/Matched Practice LVP/);
    choose("Warehouse", "warehouse"); choose("Job", "job"); choose("Quantity (box)", "30"); choose("Scan or type a product code", "UNKNOWN");
    expect(screen.getByRole("button", { name: "Review action" })).toBeDisabled();
  });
  it("allows a stale rejected count to restart with a fresh server snapshot", async () => {
    mount("count"); identify(); location(); fireEvent.click(screen.getByRole("button", { name: "Start count" })); await screen.findByLabelText("Counted quantity (box)"); choose("Counted quantity (box)", "22");
    vi.mocked(operation).mockRejectedValueOnce(new ApiError(new Response(null, { status: 409 }), { error: "Stock changed; restart count" }, { method: "POST", url: "/api/inventory/stock-counts" }));
    fireEvent.click(screen.getByRole("button", { name: "Review action" })); fireEvent.click(screen.getByRole("button", { name: "Confirm and save" })); await screen.findByRole("alert");
    expect(screen.getByRole("button", { name: "Back to edit" })).toBeEnabled(); fireEvent.click(screen.getByRole("button", { name: "Back to edit" })); fireEvent.click(screen.getByRole("button", { name: "Restart count with fresh balance" })); fireEvent.click(screen.getByRole("button", { name: "Start count" }));
    await screen.findByLabelText("Counted quantity (box)"); expect(vi.mocked(operation).mock.calls.filter(([path]) => path.includes("/snapshot?")).length).toBe(2);
  });
});
