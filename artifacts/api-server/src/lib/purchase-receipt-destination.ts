import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  inventoryMovementsTable,
  inventoryReservationsTable,
  materialUsageTable,
  type InventoryCostSlice,
} from "@workspace/db";
import { priceJobMaterialUsage } from "./inventory-material-cost";
import { assertBinWithdrawal, roundStock, type StockProduct, type StockTransaction } from "./inventory-stock";
import { DomainError, stockAvailability } from "./operations-rules";

export type ReceiptDestination =
  | { kind: "stock" }
  | { kind: "reserve"; jobId: string }
  | { kind: "issue"; jobId: string };

export const receiptAssignmentPrefix = {
  reserve: "purchase-receipt-reserve:",
  issue: "purchase-receipt-issue:",
};

type Assignment = {
  location: { productId: string; warehouseId: string; binId: string | null };
  receiptMovementId: string;
  quantity: number;
  costAllocations: InventoryCostSlice[] | null;
  destination: Exclude<ReceiptDestination, { kind: "stock" }>;
};

async function verifyAvailableQuantity(tx: StockTransaction, assignment: Assignment) {
  const { productId, warehouseId } = assignment.location;
  const [onHand] = await tx.select({
    quantity: sql<number>`coalesce(sum(${inventoryMovementsTable.quantity}), 0)::double precision`,
  }).from(inventoryMovementsTable).where(and(
    eq(inventoryMovementsTable.productId, productId),
    eq(inventoryMovementsTable.warehouseId, warehouseId),
  ));
  const reservations = await tx.select({ quantity: inventoryReservationsTable.quantity, status: inventoryReservationsTable.status })
    .from(inventoryReservationsTable).where(and(
      eq(inventoryReservationsTable.productId, productId),
      eq(inventoryReservationsTable.warehouseId, warehouseId),
      eq(inventoryReservationsTable.status, "Active"),
    ));
  const stock = stockAvailability(roundStock(onHand.quantity), reservations);
  if (assignment.quantity > stock.available)
    throw new DomainError(409, "There is not enough available warehouse stock for this receipt's job assignment.", stock);
}

/** Called with the receiving transaction's product locks after inserting its receipt movements. */
export async function assignPurchaseReceiptStock(tx: StockTransaction, assignments: Assignment[], context: {
  products: ReadonlyMap<string, StockProduct>;
  actor: string;
  now: string;
  orderNumber: string;
}) {
  const issuedByProduct = new Map<string, number>();
  // Immediate issues and already active reservations take priority over new reservations.
  const ordered = assignments.filter(row => row.destination.kind === "issue")
    .concat(assignments.filter(row => row.destination.kind === "reserve"));
  for (const assignment of ordered) {
    const { location, receiptMovementId, quantity, costAllocations, destination } = assignment;
    const jobId = destination.jobId;
    const idempotencyKey = receiptAssignmentPrefix[destination.kind] + receiptMovementId;
    await verifyAvailableQuantity(tx, assignment);
    if (destination.kind === "reserve") {
      await tx.insert(inventoryReservationsTable).values({
        id: randomUUID(),
        productId: location.productId,
        jobId,
        warehouseId: location.warehouseId,
        quantity,
        idempotencyKey,
        createdAt: context.now,
        updatedAt: context.now,
      });
      continue;
    }
    if (!costAllocations?.length || costAllocations.some(slice => !slice.layerId || slice.sourceMovementId !== receiptMovementId) ||
      roundStock(costAllocations.reduce((total, slice) => total + slice.quantity, 0)) !== quantity)
      throw new DomainError(409, "This receipt cannot supply the whole immediate issue. Reconcile the bin balance or receive the stock first.");
    await assertBinWithdrawal(tx, location.productId, location.warehouseId, location.binId, quantity, true);
    const product = context.products.get(location.productId)!;
    const movementId = randomUUID();
    const jobCost = priceJobMaterialUsage(product, movementId, quantity, context.now, {
      slices: costAllocations, untracked: 0,
    });
    const reason = `Issued directly from ${context.orderNumber} receipt`;
    await tx.insert(inventoryMovementsTable).values({
      id: movementId,
      ...location,
      jobId,
      issueUnitCost: jobCost.unitCost,
      costAllocations: jobCost.allocations,
      quantity: -quantity,
      kind: "consume",
      reason,
      actorUserId: context.actor,
      idempotencyKey,
      createdAt: context.now,
    });
    await tx.insert(materialUsageTable).values({
      id: randomUUID(),
      jobId,
      productId: location.productId,
      movementId,
      material: product.name,
      quantity,
      cost: jobCost.cost,
      notes: reason,
      createdAt: context.now,
    });
    issuedByProduct.set(location.productId, roundStock((issuedByProduct.get(location.productId) ?? 0) + quantity));
  }
  return issuedByProduct;
}
