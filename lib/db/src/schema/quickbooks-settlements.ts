import { sql } from "drizzle-orm";
import { bigint, check, foreignKey, index, integer, jsonb, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { invoicesTable } from "./invoices";

// Workspace isolation is the database. OAuth replacement never deletes this history.
export const quickbooksSettlementSourcesTable = pgTable("quickbooks_settlement_sources", {
  id: text("id").primaryKey(),
  environment: text("environment").notNull(),
  realmId: text("realm_id").notNull(),
  entityType: text("entity_type").$type<"RefundReceipt" | "CreditMemo">().notNull(),
  providerId: text("provider_id").notNull(),
  currentVersionId: text("current_version_id"),
  revision: integer("revision").notNull().default(0),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, table => [
  uniqueIndex("qbo_settlement_source_scope_unique").on(table.environment, table.realmId, table.entityType, table.providerId),
  check("qbo_settlement_source_scope_check", sql`${table.environment} in ('sandbox','production') and ${table.realmId} ~ '^[0-9]{1,30}$' and ${table.providerId} ~ '^[0-9]{1,30}$' and ${table.entityType} in ('RefundReceipt','CreditMemo')`),
  check("qbo_settlement_source_revision_check", sql`${table.revision} >= 0`),
]);

export const quickbooksSettlementVersionsTable = pgTable("quickbooks_settlement_versions", {
  id: text("id").primaryKey(),
  sourceId: text("source_id").notNull(),
  fingerprint: text("fingerprint").notNull(),
  syncToken: text("sync_token"),
  sourceModifiedAt: text("source_modified_at"),
  connectionId: text("connection_id").notNull(),
  customerId: text("customer_id"),
  currency: text("currency"),
  totalCents: bigint("total_cents", { mode: "number" }).notNull(),
  transactionDate: text("transaction_date"),
  reference: text("reference").notNull().default(""),
  status: text("status").$type<"recorded" | "zero" | "voided" | "deleted" | "needs_review">().notNull(),
  financialEvidence: jsonb("financial_evidence").$type<Record<string, unknown>>().notNull(),
  observedAt: text("observed_at").notNull(),
  observation: text("observation").notNull(),
}, table => [
  foreignKey({
    columns: [table.sourceId],
    foreignColumns: [quickbooksSettlementSourcesTable.id],
    name: "qbo_settlement_version_source_fk",
  }).onDelete("restrict"),
  uniqueIndex("qbo_settlement_version_unique").on(table.sourceId, table.fingerprint),
  index("qbo_settlement_version_source_idx").on(table.sourceId),
  check("qbo_settlement_version_money_check", sql`${table.totalCents} >= 0 and ${table.totalCents} <= 9007199254740991`),
  check("qbo_settlement_version_status_check", sql`${table.status} in ('recorded','zero','voided','deleted','needs_review')`),
  check("qbo_settlement_version_currency_check", sql`${table.currency} is null or ${table.currency} ~ '^[A-Z]{3}$'`),
]);

export const quickbooksRefundReviewsTable = pgTable("quickbooks_refund_reviews", {
  id: text("id").primaryKey(),
  sourceId: text("source_id").notNull(),
  sourceVersionId: text("source_version_id").notNull(),
  sourceRevision: integer("source_revision").notNull(),
  invoiceId: text("invoice_id").notNull().references(() => invoicesTable.id, { onDelete: "restrict" }),
  invoiceEditVersion: text("invoice_edit_version").notNull(),
  amountCents: bigint("amount_cents", { mode: "number" }).notNull(),
  decision: text("decision").$type<"associate" | "revoke">().notNull(),
  reason: text("reason").notNull(),
  reviewedBy: text("reviewed_by").notNull(),
  reviewedAt: text("reviewed_at").notNull(),
  requestKey: text("request_key").notNull(),
  requestFingerprint: text("request_fingerprint").notNull(),
  reviewEvidence: jsonb("review_evidence").$type<Record<string, unknown>>().notNull(),
}, table => [
  foreignKey({
    columns: [table.sourceId],
    foreignColumns: [quickbooksSettlementSourcesTable.id],
    name: "qbo_refund_review_source_fk",
  }).onDelete("restrict"),
  foreignKey({
    columns: [table.sourceVersionId],
    foreignColumns: [quickbooksSettlementVersionsTable.id],
    name: "qbo_refund_review_version_fk",
  }).onDelete("restrict"),
  uniqueIndex("qbo_refund_review_request_unique").on(table.requestKey),
  uniqueIndex("qbo_refund_review_revision_unique").on(table.sourceId, table.sourceRevision),
  index("qbo_refund_review_invoice_idx").on(table.invoiceId),
  check("qbo_refund_review_amount_check", sql`(${table.decision} = 'associate' and ${table.amountCents} > 0 and ${table.amountCents} <= 9007199254740991) or (${table.decision} = 'revoke' and ${table.amountCents} = 0)`),
  check("qbo_refund_review_reason_check", sql`length(trim(${table.reason})) between 10 and 2000`),
]);
