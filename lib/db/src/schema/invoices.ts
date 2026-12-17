import { jobsTable } from "./jobs";
import { check, index, pgTable, text, real, jsonb } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

export type InvoiceLineCategory = "Labor" | "Materials" | "Add-on";

export interface InvoiceLineItem {
  id: string;
  description: string;
  category: InvoiceLineCategory;
  quantity: number;
  unitPrice: number;
  productId?: string;
  sku?: string;
}

export const invoicesTable = pgTable("invoices", {
  id: text("id").primaryKey(),
  customerId: text("customer_id"),
  invoiceNumber: text("invoice_number").notNull(),
  jobId: text("job_id").notNull().references(() => jobsTable.id, { onDelete: "restrict" }),
  jobNumber: text("job_number").notNull().default(""),
  customerName: text("customer_name").notNull(),
  lineItems: jsonb("line_items").$type<InvoiceLineItem[]>().notNull().default([]),
  subtotal: real("subtotal").notNull().default(0),
  taxableAmount: real("taxable_amount").notNull().default(0),
  taxAmount: real("tax_amount").notNull().default(0),
  discountAmount: real("discount_amount").notNull().default(0),
  total: real("total").notNull().default(0),
  depositAmount: real("deposit_amount").notNull().default(0),
  paidAmount: real("paid_amount").notNull().default(0),
  creditedAmount: real("credited_amount").notNull().default(0),
  balanceAmount: real("balance_amount").notNull().default(0),
  refundedAmount: real("refunded_amount").notNull().default(0),
  taxCode: text("tax_code").notNull().default(""),
  paymentReference: text("payment_reference").notNull().default(""),
  paidAt: text("paid_at"),
  status: text("status").notNull(),
  issueDate: text("issue_date").notNull().default(""),
  dueDate: text("due_date").notNull().default(""),
  notes: text("notes").notNull().default(""),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  index("invoices_job_id_idx").on(table.jobId),
  check("invoices_credited_amount_check", sql`${table.creditedAmount} >= 0 and ${table.creditedAmount} < 'Infinity'::real`),
]);

export type InvoiceRow = typeof invoicesTable.$inferSelect;
export type InvoiceInsert = typeof invoicesTable.$inferInsert;
