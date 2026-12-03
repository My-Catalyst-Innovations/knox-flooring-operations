import { describe, expect, it } from "vitest";
import { emptyPhoneForm, phoneCommand, phoneQuantity, remainingReturn } from "./phone-warehouse";
import type { PurchaseOrder } from "./purchasing";
import type { WarehouseReservation, WarehouseStockMovement } from "./warehouse-inventory";

const order = { id: "po", status: "Ordered", warehouseId: "warehouse", revision: 3, lines: [{ id: "line", productId: "product", quantity: 50, receivedQuantity: 0, unitCost: "48.000000" }] } as PurchaseOrder;
const issue = { id: "issue", productId: "product", jobId: "job", kind: "consume", quantity: -30 } as WarehouseStockMovement;
const context = { orders: [order], reservations: [] as WarehouseReservation[], movements: [issue] };
const form = { ...emptyPhoneForm(), productId: "product", warehouseId: "warehouse", binId: "a", quantity: "30", jobId: "job", reason: "Practice delivery" };

describe("phone warehouse ledger commands", () => {
  it("receives against the purchase order without inventing a second receipt or overriding its cost", () => {
    expect(phoneCommand("receive", { ...form, orderId: "po", lineId: "line", quantity: "50" }, context)).toMatchObject({ path: "/inventory/purchase-orders/po/receive", body: { revision: 3, lines: [{ lineId: "line", quantity: 50, binId: "a" }] } });
    expect(() => phoneCommand("receive", { ...form, orderId: "po", lineId: "line", quantity: "51" }, context)).toThrow("outstanding");
    expect(() => phoneCommand("receive", { ...form, warehouseId: "other", orderId: "po", lineId: "line" }, context)).toThrow("warehouse");
  });
  it("requires acquisition cost for a receipt without a purchase order", () => {
    expect(() => phoneCommand("receive", { ...form, receiptMode: "stock" }, context)).toThrow("acquisition cost");
    expect(phoneCommand("receive", { ...form, receiptMode: "stock", unitCost: "48.00" }, context).body).toMatchObject({ kind: "receipt", unitCost: "48.00" });
  });
  it("moves between bins or dispatches a warehouse transfer without posting job consumption", () => {
    expect(phoneCommand("move", { ...form, destinationWarehouseId: "warehouse", destinationBinId: "b" }, context)).toMatchObject({ path: "/inventory/bin-moves", body: { fromBinId: "a", toBinId: "b", quantity: 30 } });
    expect(phoneCommand("move", { ...form, destinationWarehouseId: "truck" }, context)).toMatchObject({ path: "/inventory/transfers", body: { sourceWarehouseId: "warehouse", destinationWarehouseId: "truck" } });
    expect(() => phoneCommand("move", { ...form, destinationWarehouseId: "warehouse", destinationBinId: "a" }, context)).toThrow("different");
  });
  it("reserves for a job and consumes the selected reservation rather than issuing the same stock twice", () => {
    expect(phoneCommand("reserve", form, context)).toMatchObject({ path: "/inventory/reservations", body: { jobId: "job", quantity: 30 } });
    const reservation = { id: "reservation", productId: "product", warehouseId: "warehouse", jobId: "job", status: "Active", revision: 2, quantity: 30, stagedBinId: "a" } as WarehouseReservation;
    const reserved = { ...context, reservations: [reservation] };
    expect(phoneCommand("issue", { ...form, reservationId: "reservation", labelCode: "000824" }, reserved)).toMatchObject({ path: "/inventory/reservations/reservation", method: "PATCH", body: { revision: 2, status: "Consumed", binId: "a", labelCode: "000824" } });
    expect(() => phoneCommand("issue", { ...form, reservationId: "reservation", quantity: "29" }, reserved)).toThrow("whole reserved");
    expect(() => phoneCommand("issue", { ...form, reservationId: "reservation", binId: "b" }, reserved)).toThrow("staged bin");
  });
  it("links returns to the original issue and rejects excess or unrelated job returns", () => {
    const movements = [issue, { kind: "return", returnOfMovementId: "issue", quantity: 2 } as WarehouseStockMovement];
    expect(remainingReturn(issue, movements)).toBe(28);
    expect(phoneCommand("return", { ...form, issueId: "issue", quantity: "2" }, context).body).toMatchObject({ kind: "return", jobId: "job", returnOfMovementId: "issue", quantity: 2 });
    expect(() => phoneCommand("return", { ...form, issueId: "issue", quantity: "29" }, { ...context, movements })).toThrow("returnable");
    expect(() => phoneCommand("return", { ...form, issueId: "issue", jobId: "different" }, context)).toThrow("original issue");
  });
  it("accepts zero counts, rejects invalid quantities, and preserves stock-unit precision", () => {
    expect(phoneQuantity("0", true)).toBe(0);
    expect(phoneQuantity("12.345678")).toBe(12.345678);
    for (const input of ["", "-1", "NaN", "Infinity", "1e3", "1.1234567", "1000001", "0"]) expect(() => phoneQuantity(input)).toThrow();
  });
});
