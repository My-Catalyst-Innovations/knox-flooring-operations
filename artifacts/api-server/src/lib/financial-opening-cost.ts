import { randomUUID } from "node:crypto";
import { and, eq, sql, asc, ilike, or } from "drizzle-orm";
import {
  db,
  financialCutoverBatchesTable as batches,
  financialCutoverOpeningReviewsTable as reviews,
  inventoryMovementsTable as movements,
  productsTable,
  physicalPiecesTable,
  auditEventsTable,
  warehousesTable,
  warehouseBinsTable,
} from "@workspace/db";
import { assertActiveCutoverOwner } from "./cutover-owner";
import { cutoverHash as hash } from "./cutover-hash";
import { DomainError } from "./operations-rules";
import { lockStockProduct, roundStock } from "./inventory-stock";
import {
  stockCostAvailability,
  acquisitionCostSlice,
} from "./inventory-costing";
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Input = {
  sourceStockId: string;
  openingMovementId: string;
  sourceQuantity: string;
  sourceValueCents: number;
  evidenceReference: string;
  note: string;
};
async function batch(tx: Tx, id: string) {
  const [b] = await tx
    .select()
    .from(batches)
    .where(eq(batches.id, id))
    .for("share");
  if (!b || b.status !== "committed")
    throw new DomainError(
      409,
      "Commit the source-attributed historical packet before reviewing its opening stock value.",
    );
  return b;
}
function unitCost(quantity: string, cents: number) {
  const [whole, decimal = ""] = quantity.split(".");
  const units = BigInt(whole) * 1000000n + BigInt(decimal.padEnd(6, "0"));
  if (units <= 0n)
    throw new DomainError(400, "Opening source quantity must be positive.");
  const numerator = BigInt(cents) * 10000000000n;
  if (numerator % units !== 0n)
    throw new DomainError(
      400,
      "The source value and quantity must resolve to an exact supported six-decimal unit cost.",
    );
  const cost = numerator / units;
  if (cost > 999999999999999999n)
    throw new DomainError(
      400,
      "Opening unit cost exceeds its supported limit.",
    );
  return `${cost / 1000000n}.${String(cost % 1000000n).padStart(6, "0")}`;
}
async function capture(tx: Tx, input: Input) {
  const [initial] = await tx
    .select()
    .from(movements)
    .where(eq(movements.id, input.openingMovementId));
  if (!initial)
    throw new DomainError(
      404,
      "Original opening stock movement not found in this company.",
    );
  await lockStockProduct(tx, initial.productId);
  const [product] = await tx
    .select()
    .from(productsTable)
    .where(eq(productsTable.id, initial.productId))
    .for("update");
  if (!product?.active || product.inventoryType !== "Inventory")
    throw new DomainError(409, "Choose an active stocked product.");
  const history = await tx
    .select()
    .from(movements)
    .where(eq(movements.productId, initial.productId))
    .orderBy(asc(movements.createdAt), asc(movements.id))
    .limit(2001);
  if (history.length > 2000)
    throw new DomainError(
      409,
      "This product has more than2000 movements. Ask accounting to review its complete history before assigning an opening value.",
    );
  const opening = history.find((row) => row.id === input.openingMovementId)!;
  if (
    opening.kind !== "opening" ||
    opening.quantity <= 0 ||
    opening.acquisitionUnitCost !== null ||
    opening.costAllocations?.length ||
    roundStock(opening.quantity) !== Number(input.sourceQuantity)
  )
    throw new DomainError(
      409,
      "Review the complete original, unpriced opening quantity; already valued stock cannot be valued again.",
    );
  if (
    history.some(
      (row) => row.quantity < 0 || row.transferId || row.returnOfMovementId,
    )
  )
    throw new DomainError(
      409,
      "Stock issues, transfers or returns make the remaining opening quantity ambiguous. Use a separately reviewed cost correction workflow.",
    );
  if (
    history.some(
      (row) =>
        row.id !== opening.id &&
        row.costAllocations?.some(
          (layer) => layer.acquiredAt <= opening.createdAt,
        ),
    )
  )
    throw new DomainError(
      409,
      "Opening and priced stock do not have an unambiguous acquisition order. Preserve the source dates and request an accounting cost review; do not invent an earlier date.",
    );
  const available = await stockCostAvailability(tx, {
    productId: product.id,
    warehouseId: opening.warehouseId,
    binId: opening.binId,
  });
  if (
    available.unboundPieces.length ||
    (
      await tx
        .select({ id: physicalPiecesTable.id })
        .from(physicalPiecesTable)
        .where(
          and(
            eq(physicalPiecesTable.productId, product.id),
            sql`${physicalPiecesTable.issuedMovementId} IS NULL`,
          ),
        )
        .limit(1)
    ).length
  )
    throw new DomainError(
      409,
      "Use the existing roll/remnant cost review for labeled physical pieces before generic opening valuation.",
    );
  if (
    available.untracked < opening.quantity ||
    roundStock(history.reduce((sum, row) => sum + row.quantity, 0)) !==
      roundStock(product.quantityOnHand)
  )
    throw new DomainError(
      409,
      "Opening stock no longer reconciles with its complete unpriced stock history.",
    );
  return {
    productId: product.id,
    productName: product.name,
    productRevision: product.revision,
    warehouseId: opening.warehouseId,
    binId: opening.binId,
    quantity: opening.quantity,
    unit: product.unit,
    originalOpeningCreatedAt: opening.createdAt,
    unitCost: unitCost(input.sourceQuantity, input.sourceValueCents),
    quantityOnHand: product.quantityOnHand,
    historyFingerprint: hash(history),
  };
}
export async function listFinancialOpeningCosts(id: string) {
  const [b] = await db
    .select({ id: batches.id })
    .from(batches)
    .where(eq(batches.id, id));
  if (!b)
    throw new DomainError(404, "Historical packet not found in this company.");
  return db
    .select()
    .from(reviews)
    .where(eq(reviews.batchId, id))
    .orderBy(asc(reviews.reviewedAt));
}
export async function reviewFinancialOpeningCost(
  id: string,
  input: Input,
  actor: string,
) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout='5s'`);
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('financial-cutover-opening'))`,
    );
    await assertActiveCutoverOwner(tx, actor);
    const b = await batch(tx, id),
      snapshot = await capture(tx, input);
    await assertActiveCutoverOwner(tx, actor);
    const fingerprint = hash([id, b.sourceFingerprint, input, snapshot]);
    const [prior] = await tx
      .select()
      .from(reviews)
      .where(
        and(eq(reviews.batchId, id), eq(reviews.fingerprint, fingerprint)),
      );
    if (prior) return prior;
    const [review] = await tx
      .insert(reviews)
      .values({
        id: randomUUID(),
        batchId: id,
        sourceSystem: b.sourceSystem,
        sourceStockId: input.sourceStockId,
        openingMovementId: input.openingMovementId,
        fingerprint,
        payload: { input, snapshot },
        reviewedBy: actor,
        reviewedAt: new Date().toISOString(),
      })
      .returning();
    return review;
  });
}
export async function commitFinancialOpeningCost(
  id: string,
  reviewId: string,
  fingerprint: string,
  actor: string,
) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout='5s'`);
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('financial-cutover-opening'))`,
    );
    await assertActiveCutoverOwner(tx, actor);
    const b = await batch(tx, id);
    const [review] = await tx
      .select()
      .from(reviews)
      .where(and(eq(reviews.id, reviewId), eq(reviews.batchId, id)))
      .for("update");
    if (!review || review.fingerprint !== fingerprint)
      throw new DomainError(
        409,
        "Review this exact opening source and stock history before committing its cost.",
      );
    if (review.movementId) return review;
    const payload = review.payload as unknown as {
        input: Input;
        snapshot: Awaited<ReturnType<typeof capture>>;
      },
      snapshot = await capture(tx, payload.input);
    await assertActiveCutoverOwner(tx, actor);
    if (
      hash([id, b.sourceFingerprint, payload.input, snapshot]) !==
      review.fingerprint
    )
      throw new DomainError(
        409,
        "Stock changed after review. Review its current original quantity and cost source again.",
      );
    const prior = await tx
      .select({ id: reviews.id })
      .from(reviews)
      .where(
        and(
          or(
            eq(reviews.openingMovementId, review.openingMovementId),
            and(
              eq(reviews.sourceSystem, b.sourceSystem),
              eq(reviews.sourceStockId, review.sourceStockId),
            ),
          ),
          sql`${reviews.movementId} IS NOT NULL`,
        ),
      )
      .limit(1);
    if (prior.length)
      throw new DomainError(
        409,
        "This original opening movement already has a reviewed cost entry.",
      );
    const movementId = randomUUID(),
      time = new Date().toISOString();
    await tx.insert(movements).values({
      id: movementId,
      productId: snapshot.productId,
      warehouseId: snapshot.warehouseId,
      binId: snapshot.binId,
      kind: "adjustment",
      quantity: 0,
      costAllocations: [
        {
          ...acquisitionCostSlice(
            movementId,
            snapshot.quantity,
            snapshot.unitCost,
            snapshot.originalOpeningCreatedAt,
            "reviewed_opening",
          ),
          layerId: `${movementId}:0`,
        },
      ],
      reason: `Historical opening value ${b.sourceSystem}/${review.sourceStockId}; evidence ${payload.input.evidenceReference}; ${payload.input.note}`,
      actorUserId: actor,
      idempotencyKey: `financial-opening:${review.id}`,
      createdAt: time,
    });
    const [updated] = await tx
      .update(reviews)
      .set({ movementId, committedBy: actor, committedAt: time })
      .where(eq(reviews.id, review.id))
      .returning();
    await tx.insert(auditEventsTable).values({
      id: randomUUID(),
      actorUserId: actor,
      entityType: "financial_cutover",
      entityId: id,
      action: "financial_cutover.opening_cost_committed",
      details: {
        reviewId,
        movementId,
        sourceStockId: review.sourceStockId,
        sourceValueCents: payload.input.sourceValueCents,
        quantityChange: 0,
      },
      createdAt: time,
    });
    return updated;
  });
}

export async function financialOpeningCostChoices(id: string, q: string) {
  const [b] = await db
    .select({ id: batches.id, status: batches.status })
    .from(batches)
    .where(eq(batches.id, id));
  if (!b)
    throw new DomainError(404, "Historical packet not found in this company.");
  if (b.status !== "committed")
    throw new DomainError(
      409,
      "Commit the historical packet before reviewing its opening-stock values.",
    );
  const term = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
  const rows = await db
    .select({
      id: movements.id,
      productId: productsTable.id,
      productName: productsTable.name,
      productSku: productsTable.sku,
      unit: productsTable.unit,
      warehouseId: movements.warehouseId,
      warehouseName: warehousesTable.name,
      binId: movements.binId,
      binName: warehouseBinsTable.code,
      quantity: movements.quantity,
      recordedAt: movements.createdAt,
      reason: movements.reason,
    })
    .from(movements)
    .innerJoin(productsTable, eq(movements.productId, productsTable.id))
    .leftJoin(warehousesTable, eq(movements.warehouseId, warehousesTable.id))
    .leftJoin(warehouseBinsTable, eq(movements.binId, warehouseBinsTable.id))
    .where(
      and(
        eq(movements.kind, "opening"),
        eq(productsTable.active, true),
        eq(productsTable.inventoryType, "Inventory"),
        sql`${movements.quantity}>0 AND ${movements.acquisitionUnitCost} IS NULL AND (${movements.costAllocations} IS NULL OR ${movements.costAllocations}='[]'::jsonb)`,
        q
          ? or(ilike(productsTable.name, term), ilike(productsTable.sku, term))
          : undefined,
      ),
    )
    .orderBy(
      asc(productsTable.name),
      asc(movements.createdAt),
      asc(movements.id),
    )
    .limit(51);
  return {
    openings: rows.slice(0, 50),
    truncated: rows.length > 50,
    eligibilityVerified: false as const,
  };
}
