import { sql } from "drizzle-orm";
import { pgTable, text, real, doublePrecision, boolean, integer, check, uniqueIndex } from "drizzle-orm/pg-core";

export const productsTable = pgTable("products", {
  id: text("id").primaryKey(),
  coveragePerUnit: real("coverage_per_unit"),
  coverageUnit: text("coverage_unit"),
  orderMultiple: real("order_multiple"),
  minimumOrderQty: real("minimum_order_qty"),
  reorderPoint: real("reorder_point"),
  revision: integer("revision").notNull().default(1),
  name: text("name").notNull(),
  category: text("category").notNull(),
  sku: text("sku").notNull().default(""),
  barcode: text("barcode"),
  supplier: text("supplier").notNull().default(""),
  color: text("color").notNull().default(""),
  unit: text("unit").notNull(),
  cost: real("cost").notNull().default(0),
  price: real("price").notNull().default(0),
  quantityOnHand: doublePrecision("quantity_on_hand").notNull().default(0),
  inventoryType: text("inventory_type").notNull().default("Inventory"),
  active: boolean("active").notNull().default(true),
  notes: text("notes").notNull().default(""),
  imageUrl: text("image_url"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  uniqueIndex("products_barcode_unique").on(sql`lower(${table.barcode})`).where(sql`${table.barcode} IS NOT NULL`),
  check("products_barcode_valid", sql`${table.barcode} = btrim(${table.barcode}) AND length(${table.barcode}) BETWEEN 1 AND 512`),
]);

export type ProductRow = typeof productsTable.$inferSelect;
export type ProductInsert = typeof productsTable.$inferInsert;
