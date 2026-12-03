import type { PurchaseOrder, WarehouseBin } from "./purchasing";
import type { Warehouse, WarehouseReservation, WarehouseStockMovement } from "./warehouse-inventory";

export const phoneActions = ["receive", "move", "reserve", "issue", "return", "count"] as const;
export type PhoneAction = typeof phoneActions[number];
export const phoneActionLabels: Record<PhoneAction, string> = { receive: "Receive", move: "Move", reserve: "Reserve", issue: "Issue", return: "Return", count: "Count" };
export interface PhoneTestKit {
  version: string;
  products: { id: string; name: string; sku: string; manufacturerPartNumber: string; supplierSku: string; barcode: string; unit: string; unitCost: string | number }[];
  warehouse: Warehouse; truck: Warehouse; bins: WarehouseBin[];
  job: { id: string; jobNumber: string; customerName: string };
  purchaseOrder: { id: string; orderNumber: string };
}
export interface PhoneTestKitState { available: boolean; reason?: string; practiceUrl: string | null; kit: PhoneTestKit | null }
export interface PhoneForm {
  productId: string; warehouseId: string; binId: string; destinationWarehouseId: string; destinationBinId: string;
  jobId: string; orderId: string; lineId: string; quantity: string; unitCost: string; reason: string;
  reservationId: string; issueId: string; labelCode: string; receiptMode: "order" | "stock";
}
export const emptyPhoneForm = (): PhoneForm => ({ productId: "", warehouseId: "", binId: "", destinationWarehouseId: "", destinationBinId: "", jobId: "", orderId: "", lineId: "", quantity: "", unitCost: "", reason: "", reservationId: "", issueId: "", labelCode: "", receiptMode: "order" });
export interface PhoneCommand { path: string; method: "POST" | "PATCH"; body: Record<string, unknown>; result: string }
export interface PhoneRecovery { version: 1; action: PhoneAction; form: PhoneForm; review: { command: PhoneCommand; rows: [string, string][] }; request: { body: string; key: string } }
export function readPhoneRecovery(key: string | null): PhoneRecovery | null {
  if (!key) return null;
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? "null") as PhoneRecovery | null;
    const command = saved?.review?.command;
    if (!saved || saved.version !== 1 || !phoneActions.includes(saved.action) || !command || !["POST", "PATCH"].includes(command.method) ||
      !/^\/inventory\/(?:movements|reservations|bin-moves|transfers|stock-counts|purchase-orders\/[^/]{1,200}\/receive|reservations\/[^/]{1,200}|transfers\/[^/]{1,200}\/receive)$/.test(command.path) ||
      !saved.form || Object.keys(emptyPhoneForm()).some(k => typeof saved.form[k as keyof PhoneForm] !== "string") ||
      !Array.isArray(saved.review.rows) || saved.review.rows.some(row => !Array.isArray(row) || row.length !== 2 || row.some(v => typeof v !== "string")) ||
      typeof saved.request?.key !== "string" || saved.request.body !== JSON.stringify({ path: command.path, method: command.method, ...command.body })) return null;
    return saved;
  } catch { return null; }
}
export function writePhoneRecovery(key: string | null, recovery: PhoneRecovery | null) {
  if (!key) return;
  if (recovery) sessionStorage.setItem(key, JSON.stringify(recovery)); else sessionStorage.removeItem(key);
}
export function phoneQuantity(value: string, allowZero = false) {
  if (!/^\d+(?:\.\d{1,6})?$/.test(value.trim())) throw new Error("Enter a quantity with up to six decimal places.");
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount > 1_000_000 || (allowZero ? amount < 0 : amount <= 0)) throw new Error("Enter a valid quantity in the displayed stock unit.");
  return amount;
}
export function remainingReturn(issue: WarehouseStockMovement, movements: readonly WarehouseStockMovement[]) {
  return Math.max(0, Number((Math.abs(issue.quantity) - movements.filter(m => m.kind === "return" && m.returnOfMovementId === issue.id).reduce((sum, m) => sum + m.quantity, 0)).toFixed(6)));
}

/** Build the same ledger commands used by the full inventory screens. No mutation happens here. */
export function phoneCommand(action: Exclude<PhoneAction, "count">, form: PhoneForm, context: {
  orders: readonly PurchaseOrder[]; reservations: readonly WarehouseReservation[]; movements: readonly WarehouseStockMovement[];
}): PhoneCommand {
  if (!form.productId || !form.warehouseId) throw new Error("Choose the product and warehouse.");
  const quantity = phoneQuantity(form.quantity);
  const base = { productId: form.productId, warehouseId: form.warehouseId, quantity };
  const reason = form.reason.trim();
  const job = () => { if (!form.jobId) throw new Error("Choose the job for this action."); return form.jobId; };
  if (action === "reserve") return { path: "/inventory/reservations", method: "POST", body: { ...base, jobId: job() }, result: "Stock reserved for the job. On-hand quantity has not changed." };
  if (action === "receive" && form.receiptMode === "order") {
    const order = context.orders.find(o => o.id === form.orderId);
    const line = order?.lines.find(l => l.id === form.lineId && l.productId === form.productId);
    if (!order || !line || !["Ordered", "Partially received"].includes(order.status)) throw new Error("Choose an outstanding purchase-order line.");
    if (order.warehouseId !== form.warehouseId) throw new Error("Receive into the purchase order's warehouse.");
    if (quantity > Number((line.quantity - line.receivedQuantity).toFixed(6))) throw new Error("The quantity exceeds the outstanding purchase order.");
    return { path: `/inventory/purchase-orders/${encodeURIComponent(order.id)}/receive`, method: "POST", body: { revision: order.revision, reference: reason, lines: [{ lineId: line.id, quantity, binId: form.binId || null }] }, result: "Purchase-order receipt saved with its acquisition cost." };
  }
  if (action === "issue" && form.reservationId) {
    const reservation = context.reservations.find(r => r.id === form.reservationId && r.status === "Active" && r.productId === form.productId && r.warehouseId === form.warehouseId && r.jobId === form.jobId);
    if (!reservation || quantity !== reservation.quantity) throw new Error("Choose a current reservation. This action issues the whole reserved quantity.");
    if (reservation.stagedBinId && reservation.stagedBinId !== form.binId) throw new Error("Issue this reservation from its staged bin.");
    return { path: `/inventory/reservations/${encodeURIComponent(reservation.id)}`, method: "PATCH", body: { revision: reservation.revision, status: "Consumed", binId: form.binId || null, ...(form.labelCode ? { labelCode: form.labelCode } : {}) }, result: "Reserved stock issued to the job and its material cost recorded." };
  }
  if (!reason) throw new Error("Add a reference or reason for this stock change.");
  if (action === "move") {
    if (!form.destinationWarehouseId) throw new Error("Choose the destination warehouse.");
    if (form.destinationWarehouseId === form.warehouseId) {
      if (form.destinationBinId === form.binId) throw new Error("Choose a different destination bin.");
      return { path: "/inventory/bin-moves", method: "POST", body: { ...base, fromBinId: form.binId || null, toBinId: form.destinationBinId || null, reason }, result: "Stock moved between bins. Total stock and job cost have not changed." };
    }
    return { path: "/inventory/transfers", method: "POST", body: { productId: form.productId, sourceWarehouseId: form.warehouseId, sourceBinId: form.binId || null, destinationWarehouseId: form.destinationWarehouseId, quantity, reason }, result: "Stock dispatched. Use Receive transfer below when it reaches the destination." };
  }
  const body: Record<string, unknown> = { ...base, binId: form.binId || null, reason };
  if (action === "receive") {
    if (!/^\d{1,12}(?:\.\d{1,6})?$/.test(form.unitCost.trim())) throw new Error("Enter the acquisition cost per stock unit.");
    return { path: "/inventory/movements", method: "POST", body: { ...body, kind: "receipt", unitCost: form.unitCost.trim() }, result: "Stock receipt saved with its acquisition cost." };
  }
  body.jobId = job();
  if (action === "return") {
    const issue = context.movements.find(m => m.id === form.issueId && m.kind === "consume" && m.productId === form.productId && m.jobId === form.jobId);
    if (!issue) throw new Error("Choose the original issue for this job return.");
    if (quantity > remainingReturn(issue, context.movements)) throw new Error("The return exceeds the quantity still returnable from that issue.");
    return { path: "/inventory/movements", method: "POST", body: { ...body, kind: "return", returnOfMovementId: issue.id }, result: "Return saved. The original issue cost has been reversed for the returned quantity." };
  }
  return { path: "/inventory/movements", method: "POST", body: { ...body, kind: "consume", ...(form.labelCode ? { labelCode: form.labelCode } : {}) }, result: "Stock issued to the job and its material cost recorded." };
}
