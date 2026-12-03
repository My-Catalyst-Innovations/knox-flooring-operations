import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import {
  db, customersTable, demoBaselinesTable, demoRecordOriginsTable, jobsTable, productsTable,
  purchaseOrdersTable, purchaseOrderLinesTable, supplierProductAliasesTable, warehouseBinsTable, warehousesTable,
} from "@workspace/db";
import { audit } from "./auth";
import { DomainError } from "./operations-rules";
import { GetJobResponse, ListProductsResponse } from "@workspace/api-zod";
import { stripNulls } from "./strip-nulls";

export const PHONE_KIT_VERSION = "phone-warehouse-v1";
const key = (name: string) => `${PHONE_KIT_VERSION}-${name}`;
const supplier = "Fictional Phone Practice Supply";
const productDefinitions = [
  { id: key("lvp"), name: "PRACTICE · Harbor Oak LVP", sku: "CW-PHONE-LVP-001", manufacturerPartNumber: "DEMO-LVP-001", supplierSku: "DEMO-SUP-LVP-001", unit: "box", unitCost: 48, category: "Vinyl Plank", price: 75 },
  { id: key("pad"), name: "PRACTICE · Quiet Step Padding", sku: "CW-PHONE-PAD-001", manufacturerPartNumber: "DEMO-PAD-001", supplierSku: "DEMO-SUP-PAD-001", unit: "each", unitCost: 20, category: "Padding", price: 35 },
] as const;
const warehouseDefinitions = [
  { id: key("warehouse"), name: "PRACTICE · Phone warehouse" },
  { id: key("truck"), name: "PRACTICE · Phone truck" },
];
const binDefinitions = [
  { id: key("receiving"), warehouseId: key("warehouse"), code: "PRACTICE Receiving A" },
  { id: key("staging"), warehouseId: key("warehouse"), code: "PRACTICE Staging B" },
  { id: key("truck-bin"), warehouseId: key("truck"), code: "PRACTICE Truck bay" },
];
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Reader = Pick<Transaction, "select">;

export async function readPhoneWarehouseKit(reader: Reader) {
  const [baseline] = await reader.select().from(demoBaselinesTable).where(eq(demoBaselinesTable.id, PHONE_KIT_VERSION));
  if (!baseline) return null;
  const [products, warehouses, bins, jobs, orders, aliases, lines, customers] = await Promise.all([
    reader.select().from(productsTable).where(inArray(productsTable.id, productDefinitions.map(p => p.id))),
    reader.select().from(warehousesTable).where(inArray(warehousesTable.id, warehouseDefinitions.map(w => w.id))),
    reader.select().from(warehouseBinsTable).where(inArray(warehouseBinsTable.id, binDefinitions.map(b => b.id))),
    reader.select().from(jobsTable).where(eq(jobsTable.id, key("job"))),
    reader.select().from(purchaseOrdersTable).where(eq(purchaseOrdersTable.id, key("order"))),
    reader.select().from(supplierProductAliasesTable).where(inArray(supplierProductAliasesTable.id, productDefinitions.map(p => key(`alias-${p.id}`)))),
    reader.select().from(purchaseOrderLinesTable).where(eq(purchaseOrderLinesTable.id, key("order-line"))),
    reader.select().from(customersTable).where(eq(customersTable.id, key("customer"))),
  ]);
  if (baseline.version !== PHONE_KIT_VERSION || products.length !== 2 || warehouses.length !== 2 || bins.length !== 3 || jobs.length !== 1 || orders.length !== 1 || aliases.length !== 2 ||
    lines.length !== 1 || customers.length !== 1 || productDefinitions.some(p => !aliases.some(a => a.productId === p.id)))
    throw new DomainError(409, "The practice kit is incomplete. Have the owner review its saved records; it will not be silently reset.");
  const [job] = jobs, [order] = orders;
  return {
    version: PHONE_KIT_VERSION,
    products: productDefinitions.map(definition => {
      const product = products.find(p => p.id === definition.id)!;
      const alias = aliases.find(a => a.productId === product.id)!;
      return { id: product.id, name: product.name, sku: product.sku, manufacturerPartNumber: alias.manufacturerPartNumber,
        supplierSku: alias.supplierSku, barcode: product.sku, unit: product.unit, unitCost: definition.unitCost };
    }),
    warehouse: { id: warehouses.find(w => w.id === key("warehouse"))!.id, name: warehouses.find(w => w.id === key("warehouse"))!.name },
    truck: { id: warehouses.find(w => w.id === key("truck"))!.id, name: warehouses.find(w => w.id === key("truck"))!.name },
    bins: bins.map(({ id, warehouseId, code }) => ({ id, warehouseId, code })),
    job: { id: job.id, jobNumber: job.jobNumber, customerName: job.customerName },
    purchaseOrder: { id: order.id, orderNumber: `PO-${String(order.number).padStart(6, "0")}` },
  };
}

/** Only called after the server's isolated-practice and actual-owner boundaries. */
export async function createPhoneWarehouseKit(userId: string, ip?: string) {
  return db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${PHONE_KIT_VERSION}, 0))`);
    const existing = await readPhoneWarehouseKit(tx);
    if (existing) return { kit: existing, created: false };
    const now = new Date().toISOString();
    await tx.insert(warehousesTable).values(warehouseDefinitions.map(w => ({ ...w, createdAt: now, updatedAt: now })));
    await tx.insert(warehouseBinsTable).values(binDefinitions.map(b => ({ ...b, createdAt: now, updatedAt: now })));
    const savedProducts = await tx.insert(productsTable).values(productDefinitions.map(({ manufacturerPartNumber: _part, supplierSku: _supplierSku, unitCost, ...product }) => ({
      ...product, supplier, cost: unitCost, quantityOnHand: 0, inventoryType: "Inventory", color: "Fictional practice sample",
      notes: "Fictional phone warehouse practice only. No real manufacturer, GTIN, or stock. Start by receiving the practice purchase order.",
      createdAt: now, updatedAt: now,
    }))).returning();
    // A practice fixture must be readable through the normal catalog API before
    // any part of the kit is committed, not only through its custom descriptor.
    ListProductsResponse.parse(savedProducts.map(stripNulls));
    await tx.insert(supplierProductAliasesTable).values(productDefinitions.map(p => ({
      id: key(`alias-${p.id}`), productId: p.id, supplier, supplierKey: supplier.toLowerCase(), supplierSku: p.supplierSku,
      supplierSkuKey: p.supplierSku.toLowerCase(), manufacturerPartNumber: p.manufacturerPartNumber, approvedBy: userId, approvedAt: now,
    })));
    await tx.insert(customersTable).values({ id: key("customer"), name: "PRACTICE · Fictional phone customer",
      notes: "Fictional test identity. No external contact information.", createdAt: now, updatedAt: now });
    const [savedJob] = await tx.insert(jobsTable).values({
      id: key("job"), jobNumber: "PRACTICE-PHONE-001", customerId: key("customer"), customerName: "PRACTICE · Fictional phone customer",
      flooringType: "Luxury Vinyl Plank (LVP)", materialStatus: "Ordered", priorityLevel: "Medium", riskLevel: "Low", status: "Material Ordered",
      scopeOfWork: "Fictional warehouse test: receive 50 boxes at $48, move, reserve and issue 30, return 2, count 22 remaining.",
      notes: "Practice only; no customer communication, accounting exports, or live work.",
      materialEstimate: 1440, estRevenue: 2250, estGrossProfit: 810, grossMarginPct: 36,
      createdAt: now, updatedAt: now,
    }).returning();
    GetJobResponse.parse(stripNulls(savedJob));
    await tx.insert(purchaseOrdersTable).values({ id: key("order"), warehouseId: key("warehouse"), supplier, jobId: key("job"),
      status: "Ordered", expectedOn: now.slice(0, 10), notes: "Fictional practice order. Receive 50 boxes at $48; no supplier delivery is requested.",
      requestKey: key("order-request"), createdBy: userId, createdAt: now, updatedAt: now });
    await tx.insert(purchaseOrderLinesTable).values({ id: key("order-line"), orderId: key("order"), productId: productDefinitions[0].id,
      productName: productDefinitions[0].name, sku: productDefinitions[0].sku, unit: "box", position: 0, quantity: "50", unitCost: "48" });
    const origins: [string, string][] = [
      ...productDefinitions.map(p => ["product", p.id] as [string, string]),
      ...warehouseDefinitions.map(w => ["warehouse", w.id] as [string, string]),
      ...binDefinitions.map(b => ["warehouse_bin", b.id] as [string, string]),
      ...productDefinitions.map(p => ["supplier_alias", key(`alias-${p.id}`)] as [string, string]),
      ["customer", key("customer")], ["job", key("job")], ["purchase_order", key("order")], ["purchase_order_line", key("order-line")],
    ];
    await tx.insert(demoRecordOriginsTable).values(origins.map(([entityType, entityId]) => ({ id: randomUUID(), entityType, entityId,
      dataOrigin: "practice", scenarioKey: PHONE_KIT_VERSION, baselineVersion: PHONE_KIT_VERSION, createdAt: now })));
    await tx.insert(demoBaselinesTable).values({ id: PHONE_KIT_VERSION, version: PHONE_KIT_VERSION, label: "Fictional iPhone warehouse practice kit",
      active: false, recordCounts: { products: 2, warehouses: 2, bins: 3, jobs: 1, purchaseOrders: 1 }, createdAt: now });
    await audit("phone_warehouse.practice_created", { userId, ip, entityType: "practice_kit", entityId: PHONE_KIT_VERSION,
      details: { products: 2, startingQuantity: 0, expectedReceiptQuantity: 50, expectedUnitCost: 48 } }, tx);
    return { kit: (await readPhoneWarehouseKit(tx))!, created: true };
  });
}
