import { createHash, randomUUID } from "node:crypto";
import { Router } from "express";
import { asc, desc, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import {
  db,
  inventoryMovementsTable,
  inventoryReservationsTable,
  jobsTable,
  productsTable,
  purchaseOrdersTable,
  purchaseOrderLinesTable,
  purchaseReceiptsTable,
  purchaseReceiptLinesTable,
  warehouseBinsTable,
  openPoImportRecordsTable,
  openPoImportBatchesTable,
} from "@workspace/db";
import { requireRole } from "../middlewares/auth";
import { domainRoute, id, parse, revision } from "../lib/domain-http";
import { assertRevision, DomainError } from "../lib/operations-rules";
import { productsMatchingBarcode } from "../lib/product-barcode";
import {
  assignPurchaseReceiptStock,
  receiptAssignmentPrefix,
  type ReceiptDestination,
} from "../lib/purchase-receipt-destination";
import { acquisitionCostSlice, inventoryUnitCostPattern, normalizeInventoryUnitCost, placeStockCosts } from "../lib/inventory-costing";
import {
  ensureOpeningMovement,
  lockStockProduct,
  roundStock,
  updateStockTotal,
  verifyWarehouse,
  type StockTransaction,
} from "../lib/inventory-stock";

const router = Router();
const path = "/inventory/purchase-orders";
router.use(path, requireRole("owner", "operations"));
type Order = typeof purchaseOrdersTable.$inferSelect;
type OrderLine = typeof purchaseOrderLinesTable.$inferSelect;
type Receipt = typeof purchaseReceiptsTable.$inferSelect;
type Reader = Pick<typeof db, "select">;

const identifier = z.string().min(1).max(200);
const requestKey = z.string().min(8).max(200);
const quantity = z
  .number()
  .min(0.000001)
  .max(1_000_000)
  .refine(
    (value) => roundStock(value) === value,
    "Use at most six quantity decimals.",
  );
const cost = z
  .string()
  .trim()
  .regex(
    inventoryUnitCostPattern,
    "Use a nonnegative unit cost with at most six decimals.",
  );
const fingerprint = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const micros = (value: string | number) => Math.round(Number(value) * 1e6);
const formatOrderNumber = (number: number) =>
  `PO-${String(number).padStart(6, "0")}`;

const orderLine = z.object({ productId: identifier, quantity, unitCost: cost });
const orderFields = z.object({
  supplier: z.string().trim().min(1).max(200),
  warehouseId: identifier,
  jobId: identifier.nullable().optional(),
  expectedOn: z.string().date().nullable().optional(),
  notes: z.string().trim().max(4000).optional(),
  lines: z.array(orderLine).min(1).max(100),
});
const orderEdit = z.union([
  z.object({ revision, status: z.enum(["Ordered", "Cancelled"]) }).strict(),
  orderFields
    .partial()
    .extend({ revision })
    .strict()
    .refine(
      ({ revision: _revision, ...fields }) =>
        Object.values(fields).some((value) => value !== undefined),
    ),
]);
const receiptQuantity = z.union([z.literal(0), quantity]);
const labelCode = z.string().trim().min(1).max(512);
const receiptDestination = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("stock") }).strict(),
  z.object({ kind: z.literal("reserve"), jobId: identifier }).strict(),
  z.object({ kind: z.literal("issue"), jobId: identifier }).strict(),
]);

function receiptLocationKey(line: {
  lineId: string;
  binId: string | null;
  destination?: ReceiptDestination;
}) {
  const destination = line.destination;
  return JSON.stringify([
    line.lineId,
    line.binId,
    ...(destination && destination.kind !== "stock" ? [destination.kind, destination.jobId] : []),
  ]);
}
const receivedLine = z.object({
  lineId: identifier,
  quantity: receiptQuantity,
  binId: identifier.nullable().default(null),
  unitCost: cost.transform(normalizeInventoryUnitCost).optional(),
  damagedQuantity: receiptQuantity.default(0),
  damageNote: z.string().trim().max(240).optional(),
  destination: receiptDestination.optional(),
  labelCode: labelCode.optional(),
}).superRefine((line, ctx) => {
  if (line.quantity === 0 && line.damagedQuantity === 0)
    ctx.addIssue({ code: "custom", path: ["quantity"], message: "Enter stock received or rejected as damaged." });
  if (line.damageNote && line.damagedQuantity === 0)
    ctx.addIssue({ code: "custom", path: ["damageNote"], message: "Enter a damaged quantity for this note." });
  if (line.quantity === 0 && (line.binId !== null || line.unitCost !== undefined))
    ctx.addIssue({ code: "custom", path: ["quantity"], message: "A bin and unit cost apply only to accepted stock." });
  if (line.quantity === 0 && line.destination && line.destination.kind !== "stock")
    ctx.addIssue({ code: "custom", path: ["destination"], message: "Only accepted stock can be assigned to a job." });
});
const receiptInput = z.object({
  revision,
  idempotencyKey: requestKey,
  reference: z.string().trim().max(200).default(""),
  lines: z
    .array(receivedLine)
    .min(1)
    .max(200),
});

async function orderLines(reader: Reader, orderIds: string[]) {
  if (!orderIds.length) return [];
  const line = purchaseOrderLinesTable;
  const receiptLine = purchaseReceiptLinesTable;
  return reader
    .select({
      line,
      received: sql<string>`coalesce(sum(${receiptLine.quantity}), 0)`,
    })
    .from(line)
    .leftJoin(receiptLine, eq(receiptLine.lineId, line.id))
    .where(inArray(line.orderId, orderIds))
    .groupBy(line.id)
    .orderBy(asc(line.position));
}

async function presentOrders(reader: Reader, orders: Order[]) {
  const lines = await orderLines(
    reader,
    orders.map((order) => order.id),
  );
  const byOrder = new Map<string, ReturnType<typeof presentLine>[]>();
  for (const { line, received } of lines) {
    const group = byOrder.get(line.orderId) ?? [];
    group.push(presentLine(line, received));
    byOrder.set(line.orderId, group);
  }
  const origins=orders.length?await reader.select({orderId:openPoImportRecordsTable.orderId,sourcePoNumber:openPoImportRecordsTable.sourcePoNumber,sourceSystem:openPoImportRecordsTable.sourceSystem,action:openPoImportRecordsTable.action,sourceSnapshotAt:openPoImportBatchesTable.sourceSnapshotAt,cutoverAt:openPoImportBatchesTable.cutoverAt}).from(openPoImportRecordsTable).innerJoin(openPoImportBatchesTable,eq(openPoImportBatchesTable.id,openPoImportRecordsTable.batchId)).where(inArray(openPoImportRecordsTable.orderId,orders.map(order=>order.id))):[];
  return orders.map(
    ({
      number,
      requestKey: _requestKey,
      requestHash: _requestHash,
      ...order
    }) => ({
      ...order,
      orderNumber: formatOrderNumber(number),
      lines: byOrder.get(order.id) ?? [],
      ...(origins.find(origin=>origin.orderId===order.id)?{importOrigin:origins.find(origin=>origin.orderId===order.id)}:{}),
    }),
  );
}

function presentLine(
  { orderId: _orderId, position: _position, quantity, ...line }: OrderLine,
  received: string,
) {
  return {
    ...line,
    quantity: Number(quantity),
    receivedQuantity: Number(received),
  };
}

async function presentReceipts(reader: Reader, receipts: Receipt[]) {
  if (!receipts.length) return [];
  const line = purchaseReceiptLinesTable;
  const issue = alias(inventoryMovementsTable, "receipt_issue");
  const joined = await reader
    .select({
      receiptId: line.receiptId,
      id: line.id,
      lineId: line.lineId,
      quantity: line.quantity,
      damagedQuantity: line.damagedQuantity,
      damageNote: line.damageNote,
      movementId: line.movementId,
      productId: purchaseOrderLinesTable.productId,
      binId: inventoryMovementsTable.binId,
      unitCost: inventoryMovementsTable.acquisitionUnitCost,
      issueJobId: issue.jobId,
      reserveJobId: inventoryReservationsTable.jobId,
    })
    .from(line)
    .innerJoin(purchaseOrderLinesTable, eq(purchaseOrderLinesTable.id, line.lineId))
    .leftJoin(
      inventoryMovementsTable,
      eq(inventoryMovementsTable.id, line.movementId),
    )
    .leftJoin(issue, eq(issue.idempotencyKey, sql`${receiptAssignmentPrefix.issue} || ${line.movementId}`))
    .leftJoin(
      inventoryReservationsTable,
      eq(inventoryReservationsTable.idempotencyKey, sql`${receiptAssignmentPrefix.reserve} || ${line.movementId}`),
    )
    .where(
      inArray(
        line.receiptId,
        receipts.map((receipt) => receipt.id),
      ),
    )
    .orderBy(asc(line.lineId), asc(line.movementId), asc(line.id));
  const byReceipt = new Map<
    string,
    Array<
      Omit<(typeof joined)[number], "receiptId" | "quantity" | "damagedQuantity" | "issueJobId" | "reserveJobId"> & {
        quantity: number;
        damagedQuantity: number;
        destination?: ReceiptDestination;
      }
    >
  >();
  for (const { receiptId, quantity, damagedQuantity, issueJobId, reserveJobId, ...row } of joined) {
    const group = byReceipt.get(receiptId) ?? [];
    const destination: ReceiptDestination | undefined = issueJobId
      ? { kind: "issue", jobId: issueJobId }
      : reserveJobId ? { kind: "reserve", jobId: reserveJobId } : undefined;
    group.push({
      ...row,
      quantity: Number(quantity),
      damagedQuantity: Number(damagedQuantity),
      ...(destination ? { destination } : {}),
    });
    byReceipt.set(receiptId, group);
  }
  return receipts.map(
    ({ requestKey: _requestKey, requestHash: _requestHash, ...receipt }) => ({
      ...receipt,
      lines: byReceipt.get(receipt.id) ?? [],
    }),
  );
}

async function draftLines(
  tx: StockTransaction,
  orderId: string,
  lines: z.infer<typeof orderLine>[],
) {
  const distinct = [...new Set(lines.map((item) => item.productId))];
  if (distinct.length !== lines.length)
    throw new DomainError(400, "Add each product once per purchase order.");
  const products = await tx
    .select()
    .from(productsTable)
    .where(inArray(productsTable.id, distinct));
  const byId = new Map(products.map((product) => [product.id, product]));
  return lines.map((line, position) => {
    const product = byId.get(line.productId);
    if (!product?.active || product.inventoryType !== "Inventory")
      throw new DomainError(
        400,
        "Choose an active, stocked catalog product for each line.",
      );
    return {
      id: randomUUID(),
      orderId,
      productId: product.id,
      productName: product.name,
      sku: product.sku,
      unit: product.unit,
      position,
      quantity: line.quantity.toFixed(6),
      unitCost: line.unitCost,
    };
  });
}

async function verifyOrderJob(tx: StockTransaction, jobId: string | null | undefined) {
  if (!jobId) return;
  const [job] = await tx.select({ id: jobsTable.id }).from(jobsTable)
    .where(eq(jobsTable.id, jobId)).for("key share");
  if (!job) throw new DomainError(404, "The job linked to this order could not be found.");
}

router.get(
  path,
  domainRoute(async (_req, res) => {
    const orders = await db.transaction(
      async (tx) =>
        presentOrders(
          tx,
          await tx
            .select()
            .from(purchaseOrdersTable)
            .orderBy(desc(purchaseOrdersTable.number)),
        ),
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
    res.json(orders);
  }),
);

router.post(
  path,
  domainRoute(async (req, res) => {
    const {
      idempotencyKey,
      lines,
      notes = "",
      ...data
    } = parse(
      orderFields.extend({ idempotencyKey: requestKey.optional() }),
      req.body,
    );
    const hash = fingerprint([data, notes, lines]);
    const created = await db.transaction(async (tx) => {
      if (idempotencyKey) {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${"purchase-order-create:" + idempotencyKey}))`,
        );
        const [prior] = await tx
          .select()
          .from(purchaseOrdersTable)
          .where(eq(purchaseOrdersTable.requestKey, idempotencyKey));
        if (prior) {
          if (prior.requestHash !== hash)
            throw new DomainError(
              409,
              "This request key was used for a different purchase order.",
            );
          return (await presentOrders(tx, [prior]))[0];
        }
      }
      const orderId = randomUUID();
      await verifyWarehouse(tx, data.warehouseId);
      await verifyOrderJob(tx, data.jobId);
      const items = await draftLines(tx, orderId, lines);
      const now = new Date().toISOString();
      const [order] = await tx
        .insert(purchaseOrdersTable)
        .values({
          id: orderId,
          ...data,
          notes,
          requestKey: idempotencyKey,
          requestHash: idempotencyKey ? hash : undefined,
          createdBy: req.auth!.userId,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      await tx.insert(purchaseOrderLinesTable).values(items);
      return (await presentOrders(tx, [order]))[0];
    });
    res.status(201).json(created);
  }),
);

router.patch(
  `${path}/:id`,
  domainRoute(async (req, res) => {
    const { revision: expected, ...change } = parse(orderEdit, req.body);
    const order = await db.transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(purchaseOrdersTable)
        .where(eq(purchaseOrdersTable.id, id(req)))
        .for("update");
      if (!current) throw new DomainError(404, "Purchase order not found.");
      assertRevision(current.revision, expected);
      const metadata = {
        updatedAt: new Date().toISOString(),
        revision: current.revision + 1,
      };
      let updates: Partial<Order>;
      if ("status" in change) {
        const { status } = change;
        if (status === "Ordered" && current.status !== "Draft")
          throw new DomainError(409, "Only a draft can be marked ordered.");
        if (
          status === "Cancelled" &&
          !["Draft", "Ordered", "Partially received"].includes(current.status)
        ) {
          throw new DomainError(409, "This purchase order is already closed.");
        }
        updates = { status };
      } else {
        const dateOnly = Object.keys(change).every((key) => key === "expectedOn");
        const open = current.status === "Ordered" || current.status === "Partially received";
        if (current.status !== "Draft" && !(open && dateOnly))
          throw new DomainError(
            409,
            "Only the expected delivery date can be updated on an open supplier order.",
          );
        const { lines, ...fields } = change;
        if (fields.warehouseId) await verifyWarehouse(tx, fields.warehouseId);
        await verifyOrderJob(tx, fields.jobId);
        if (lines) {
          const items = await draftLines(tx, current.id, lines);
          await tx
            .delete(purchaseOrderLinesTable)
            .where(eq(purchaseOrderLinesTable.orderId, current.id));
          await tx.insert(purchaseOrderLinesTable).values(items);
        }
        updates = fields;
      }
      const [saved] = await tx
        .update(purchaseOrdersTable)
        .set({ ...updates, ...metadata })
        .where(eq(purchaseOrdersTable.id, current.id))
        .returning();
      return (await presentOrders(tx, [saved]))[0];
    });
    res.json(order);
  }),
);

router.get(
  `${path}/:id/receipts`,
  domainRoute(async (req, res) => {
    res.json(
      await presentReceipts(
        db,
        await db
          .select()
          .from(purchaseReceiptsTable)
          .where(eq(purchaseReceiptsTable.orderId, id(req)))
          .orderBy(desc(purchaseReceiptsTable.receivedAt)),
      ),
    );
  }),
);

function requireReceivingOrder(order: Order | undefined): asserts order is Order {
  if (!order) throw new DomainError(404, "Purchase order not found.");
  if (order.status !== "Ordered" && order.status !== "Partially received")
    throw new DomainError(409, "Mark the purchase order as ordered before receiving stock.");
}

async function scannedProduct(reader: Pick<typeof db, "execute">, code: string) {
  const matches = await productsMatchingBarcode(reader, code);
  if (!matches.length)
    throw new DomainError(404, "This barcode has no catalog match.");
  if (matches.length > 1)
    throw new DomainError(409, "This barcode identifies more than one product. Select the PO line manually or correct the catalog mapping.");
  return matches[0];
}

router.post(
  `${path}/:id/receive/scan`,
  domainRoute(async (req, res) => {
    const { code } = parse(z.object({ code: labelCode }).strict(), req.body);
    const scanned = await db.transaction(async (tx) => {
      const [order] = await tx.select().from(purchaseOrdersTable).where(eq(purchaseOrdersTable.id, id(req)));
      requireReceivingOrder(order);
      const productId = await scannedProduct(tx, code);
      const matches = (await orderLines(tx, [order.id])).filter(({ line, received }) =>
        line.productId === productId && micros(line.quantity) > micros(received));
      if (matches.length !== 1)
        throw new DomainError(409, matches.length
          ? "This barcode matches more than one outstanding purchase order line."
          : "This barcode does not match an outstanding line on this purchase order.");
      const { line, received } = matches[0];
      const [product] = await tx.select({ inventoryType: productsTable.inventoryType, unit: productsTable.unit })
        .from(productsTable).where(eq(productsTable.id, productId));
      if (!product || product.inventoryType !== "Inventory" || product.unit !== line.unit)
        throw new DomainError(409, "This product or its stock unit changed. Reconcile the purchase order before receiving it.");
      return {
        lineId: line.id, productId, productName: line.productName, sku: line.sku, unit: line.unit,
        remainingQuantity: (micros(line.quantity) - micros(received)) / 1e6,
      };
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
    res.json(scanned);
  }),
);

router.post(
  `${path}/:id/receive`,
  domainRoute(async (req, res) => {
    const { reference = "", ...input } = parse(receiptInput, req.body);
    const sorted = input.lines.map(line => ({ ...line, binId: line.binId ?? null }))
      .sort((a, b) => receiptLocationKey(a) < receiptLocationKey(b) ? -1 : 1);
    const locations = sorted.map(receiptLocationKey);
    if (new Set(locations).size !== locations.length)
      throw new DomainError(
        400,
        "Combine counts for the same purchase order line, bin and destination.",
      );
    // Keep the original hash for warehouse-only requests and process
    // equivalent reordered splits in the same sequence.
    const hash = fingerprint([
      reference,
      sorted.map(({ damagedQuantity, damageNote, destination, ...line }) => ({
        ...line,
        ...(destination && destination.kind !== "stock" ? { destination } : {}),
        ...(damagedQuantity ? { damagedQuantity, ...(damageNote ? { damageNote } : {}) } : {}),
      })),
    ]);
    const actor = req.auth!.userId;
    const result = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"purchase-receipt-request:" + input.idempotencyKey}))`);
      const [order] = await tx
        .select()
        .from(purchaseOrdersTable)
        .where(eq(purchaseOrdersTable.id, id(req)))
        .for("update");
      if (!order) throw new DomainError(404, "Purchase order not found.");
      const [prior] = await tx
        .select()
        .from(purchaseReceiptsTable)
        .where(eq(purchaseReceiptsTable.requestKey, input.idempotencyKey));
      if (prior) {
        if (prior.orderId !== order.id || prior.requestHash !== hash)
          throw new DomainError(
            409,
            "This request key was used for a different receipt.",
          );
        return {
          order: (await presentOrders(tx, [order]))[0],
          receipt: (await presentReceipts(tx, [prior]))[0],
        };
      }
      assertRevision(order.revision, input.revision);
      requireReceivingOrder(order);
      const openLines = await orderLines(tx, [order.id]);
      const byLine = new Map(
        openLines.map(({ line, received }) => [
          line.id,
          { line, remaining: micros(line.quantity) - micros(received), damaged: 0 },
        ]),
      );
      const binIds = [
        ...new Set(
          input.lines.flatMap((line) => (line.binId ? [line.binId] : [])),
        ),
      ];
      if (binIds.length) {
        const bins = await tx
          .select()
          .from(warehouseBinsTable)
          .where(inArray(warehouseBinsTable.id, binIds));
        if (
          bins.length !== binIds.length ||
          bins.some((bin) => bin.warehouseId !== order.warehouseId)
        ) {
          throw new DomainError(
            409,
            "Choose bins in the purchase order's warehouse.",
          );
        }
      }
      const now = new Date().toISOString();
      const receiptId = randomUUID();
      const stockByProduct = new Map<
        string,
        { quantity: number; unit: string }
      >();
      const receiptLines = sorted.map((entry) => {
        const item = byLine.get(entry.lineId);
        if (!item)
          throw new DomainError(
            400,
            "A receipt line does not belong to this purchase order.",
          );
        const received = micros(entry.quantity);
        const damagedQuantity = entry.damagedQuantity ?? 0;
        const damaged = micros(damagedQuantity);
        if (received + damaged > item.remaining - item.damaged)
          throw new DomainError(
            409,
            `The receipt exceeds the open quantity for ${item.line.productName}.`,
          );
        item.remaining -= received;
        item.damaged += damaged;
        const productId = item.line.productId;
        if (received === 0) return { ...entry, damagedQuantity, productId, unitCost: null, movementId: null };
        const affected = stockByProduct.get(productId) ?? {
          quantity: 0,
          unit: item.line.unit,
        };
        affected.quantity += received;
        stockByProduct.set(productId, affected);
        return { ...entry, damagedQuantity, productId, unitCost: entry.unitCost ?? item.line.unitCost, movementId: randomUUID() };
      });
      const productIds = [...stockByProduct.keys()].sort();
      for (const productId of productIds) await lockStockProduct(tx, productId);
      const products = await tx
        .select()
        .from(productsTable)
        .where(inArray(productsTable.id, productIds))
        .orderBy(asc(productsTable.id))
        .for("update");
      if (
        products.length !== productIds.length ||
        products.some(
          (product) =>
            product.inventoryType !== "Inventory" ||
            product.unit !== stockByProduct.get(product.id)?.unit,
        )
      ) {
        throw new DomainError(
          409,
          "A stocked product or its unit has changed. Reconcile the purchase order before receiving it.",
        );
      }
      for (const line of receiptLines) {
        if (line.labelCode && await scannedProduct(tx, line.labelCode) !== line.productId)
          throw new DomainError(409, "The scanned barcode no longer matches this purchase order line.");
      }
      const jobIds = [...new Set(receiptLines.flatMap(({ destination }) =>
        destination && destination.kind !== "stock" ? [destination.jobId] : []))].sort();
      for (const jobId of jobIds) await verifyOrderJob(tx, jobId);
      for (const product of products)
        await ensureOpeningMovement(tx, product, now);
      const [receipt] = await tx
        .insert(purchaseReceiptsTable)
        .values({
          id: receiptId,
          orderId: order.id,
          reference,
          requestKey: input.idempotencyKey,
          requestHash: hash,
          receivedBy: actor,
          receivedAt: now,
        })
        .returning();
      const directAssignments: Parameters<typeof assignPurchaseReceiptStock>[1] = [];
      // Stock and reserved receipts can reconcile a prior bin balance before
      // immediate issues are priced from their own receipt layers.
      const orderedReceipts = receiptLines.filter(line => line.destination?.kind !== "issue")
        .concat(receiptLines.filter(line => line.destination?.kind === "issue"));
      for (const line of orderedReceipts) {
        if (line.movementId === null) continue;
        const location = { productId: line.productId, warehouseId: order.warehouseId, binId: line.binId };
        const costAllocations = await placeStockCosts(tx, location, line.movementId, line.quantity, [
          acquisitionCostSlice(line.movementId, line.quantity, line.unitCost, now, "purchase_order"),
        ]);
        await tx.insert(inventoryMovementsTable).values({
          id: line.movementId,
          ...location,
          quantity: line.quantity,
          kind: "receipt",
          acquisitionUnitCost: line.unitCost,
          costAllocations,
          reason: `Received on ${formatOrderNumber(order.number)}`,
          actorUserId: actor,
          idempotencyKey: `purchase-receipt:${line.movementId}`,
          createdAt: now,
        });
        if (line.destination && line.destination.kind !== "stock") {
          directAssignments.push({
            location, receiptMovementId: line.movementId, quantity: line.quantity, costAllocations,
            destination: line.destination,
          });
        }
      }
      const issuedByProduct = await assignPurchaseReceiptStock(tx, directAssignments, {
        products: new Map(products.map(product => [product.id, product])),
        actor, now, orderNumber: formatOrderNumber(order.number),
      });
      await tx.insert(purchaseReceiptLinesTable).values(
        receiptLines.map((line) => ({
          id: randomUUID(),
          receiptId,
          lineId: line.lineId,
          movementId: line.movementId,
          quantity: line.quantity.toFixed(6),
          damagedQuantity: line.damagedQuantity.toFixed(6),
          damageNote: line.damageNote || null,
        })),
      );
      for (const product of products)
        await updateStockTotal(
          tx,
          product,
          (stockByProduct.get(product.id)!.quantity - micros(issuedByProduct.get(product.id) ?? 0)) / 1e6,
          now,
        );
      const status = [...byLine.values()].every((item) => item.remaining === 0)
        ? "Received"
        : stockByProduct.size ? "Partially received" : order.status;
      const [saved] = await tx
        .update(purchaseOrdersTable)
        .set({ status, revision: order.revision + 1, updatedAt: now })
        .where(eq(purchaseOrdersTable.id, order.id))
        .returning();
      return {
        order: (await presentOrders(tx, [saved]))[0],
        receipt: (await presentReceipts(tx, [receipt]))[0],
      };
    });
    res.status(201).json(result);
  }),
);

export default router;
