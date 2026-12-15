import {
  pgTable,
  text,
  integer,
  jsonb,
  bigint,
  uniqueIndex,
  foreignKey,
  check,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { jobsTable } from "./jobs";
import { inventoryMovementsTable } from "./operations";
export const financialCutoverBatchesTable = pgTable(
  "financial_cutover_batches",
  {
    id: text("id").primaryKey(),
    workspaceKey: text("workspace_key").notNull(),
    sourceSystem: text("source_system").notNull(),
    batchKey: text("batch_key").notNull(),
    cutoverDate: text("cutover_date").notNull(),
    currency: text("currency").notNull().default("USD"),
    files: jsonb("files").$type<Record<string, unknown>>().notNull(),
    sourceHashes: jsonb("source_hashes")
      .$type<Record<string, string>>()
      .notNull(),
    sourceFingerprint: text("source_fingerprint").notNull(),
    graph: jsonb("graph").$type<Record<string, unknown>>().notNull(),
    status: text("status").notNull().default("preview"),
    revision: integer("revision").notNull().default(1),
    previewFingerprint: text("preview_fingerprint").notNull(),
    reviewFingerprint: text("review_fingerprint"),
    mappings: jsonb("mappings").$type<unknown[]>().notNull().default([]),
    documentLinks: jsonb("document_links")
      .$type<unknown[]>()
      .notNull()
      .default([]),
    targetSnapshot: jsonb("target_snapshot")
      .$type<unknown[]>()
      .notNull()
      .default([]),
    reviewNote: text("review_note"),
    currentApprovalId: text("current_approval_id"),
    result: jsonb("result").$type<Record<string, unknown>>(),
    createdBy: text("created_by").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    committedAt: text("committed_at"),
  },
  (t) => [
    uniqueIndex("financial_cutover_batch_identity").on(
      t.sourceSystem,
      t.batchKey,
    ),
    check(
      "financial_cutover_batch_state",
      sql`${t.status} in ('preview','reviewed','approved','committed') AND ${t.revision}>0 AND ${t.currency}='USD' AND (${t.status}='committed')=(${t.committedAt} IS NOT NULL)`,
    ),
  ],
);
export const financialCutoverApprovalsTable = pgTable(
  "financial_cutover_approvals",
  {
    id: text("id").primaryKey(),
    batchId: text("batch_id").notNull(),
    fingerprint: text("fingerprint").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    approvedBy: text("approved_by").notNull(),
    approvedAt: text("approved_at").notNull(),
  },
  (t) => [
    foreignKey({
      name: "fca_batch_fk",
      columns: [t.batchId],
      foreignColumns: [financialCutoverBatchesTable.id],
    }).onDelete("restrict"),
    uniqueIndex("financial_cutover_approval_identity").on(
      t.batchId,
      t.fingerprint,
    ),
  ],
);
const sourceColumns = () => ({
  id: text("id").primaryKey(),
  batchId: text("batch_id").notNull(),
  sourceSystem: text("source_system").notNull(),
  sourceId: text("source_id").notNull(),
  direction: text("direction").notNull(),
  sourcePartyId: text("source_party_id").notNull(),
  partyId: text("party_id").notNull(),
  sourceData: jsonb("source_data").$type<Record<string, unknown>>().notNull(),
  createdAt: text("created_at").notNull(),
});
export const financialCutoverDocumentsTable = pgTable(
  "financial_cutover_documents",
  {
    ...sourceColumns(),
    jobId: text("job_id"),
    grossCents: bigint("gross_cents", { mode: "number" }).notNull(),
    depositCents: bigint("deposit_cents", { mode: "number" }).notNull(),
    cashCents: bigint("cash_cents", { mode: "number" }).notNull(),
    creditCents: bigint("credit_cents", { mode: "number" }).notNull(),
    openCents: bigint("open_cents", { mode: "number" }).notNull(),
    providerKey: text("provider_key"),
    providerRealmId: text("provider_realm_id"),
    providerEnvironment: text("provider_environment"),
    providerEntityId: text("provider_entity_id"),
  },
  (t) => [
    foreignKey({
      name: "fcd_batch_fk",
      columns: [t.batchId],
      foreignColumns: [financialCutoverBatchesTable.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "fcd_job_fk",
      columns: [t.jobId],
      foreignColumns: [jobsTable.id],
    }).onDelete("restrict"),
    uniqueIndex("financial_cutover_document_source").on(
      t.sourceSystem,
      t.sourceId,
    ),
    uniqueIndex("financial_cutover_document_provider").on(t.providerKey),
  ],
);
export const financialCutoverSettlementsTable = pgTable(
  "financial_cutover_settlements",
  {
    ...sourceColumns(),
    kind: text("kind").notNull(),
    totalCents: bigint("total_cents", { mode: "number" }).notNull(),
  },
  (t) => [
    foreignKey({
      name: "fcs_batch_fk",
      columns: [t.batchId],
      foreignColumns: [financialCutoverBatchesTable.id],
    }).onDelete("restrict"),
    uniqueIndex("financial_cutover_settlement_source").on(
      t.sourceSystem,
      t.sourceId,
    ),
  ],
);
export const financialCutoverAllocationsTable = pgTable(
  "financial_cutover_allocations",
  {
    id: text("id").primaryKey(),
    batchId: text("batch_id").notNull(),
    sourceSystem: text("source_system").notNull(),
    sourceId: text("source_id").notNull(),
    documentId: text("document_id").notNull(),
    settlementId: text("settlement_id").notNull(),
    amountCents: bigint("amount_cents", { mode: "number" }).notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    foreignKey({
      name: "fcl_batch_fk",
      columns: [t.batchId],
      foreignColumns: [financialCutoverBatchesTable.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "fcl_document_fk",
      columns: [t.documentId],
      foreignColumns: [financialCutoverDocumentsTable.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "fcl_settlement_fk",
      columns: [t.settlementId],
      foreignColumns: [financialCutoverSettlementsTable.id],
    }).onDelete("restrict"),
    uniqueIndex("financial_cutover_allocation_source").on(
      t.sourceSystem,
      t.sourceId,
    ),
  ],
);
export const financialCutoverReconciliationsTable = pgTable(
  "financial_cutover_reconciliations",
  {
    id: text("id").primaryKey(),
    batchId: text("batch_id").notNull(),
    requestKey: text("request_key").notNull(),
    kind: text("kind").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    recordedBy: text("recorded_by").notNull(),
    recordedAt: text("recorded_at").notNull(),
  },
  (t) => [
    foreignKey({
      name: "fcr_batch_fk",
      columns: [t.batchId],
      foreignColumns: [financialCutoverBatchesTable.id],
    }).onDelete("restrict"),
    uniqueIndex("financial_cutover_reconciliation_request").on(
      t.batchId,
      t.requestKey,
    ),
  ],
);
export const financialCutoverOpeningReviewsTable = pgTable(
  "financial_cutover_opening_reviews",
  {
    id: text("id").primaryKey(),
    batchId: text("batch_id").notNull(),
    sourceSystem: text("source_system").notNull(),
    sourceStockId: text("source_stock_id").notNull(),
    openingMovementId: text("opening_movement_id").notNull(),
    fingerprint: text("fingerprint").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    reviewedBy: text("reviewed_by").notNull(),
    reviewedAt: text("reviewed_at").notNull(),
    movementId: text("movement_id"),
    committedBy: text("committed_by"),
    committedAt: text("committed_at"),
  },
  (t) => [
    foreignKey({
      name: "fco_batch_fk",
      columns: [t.batchId],
      foreignColumns: [financialCutoverBatchesTable.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "fco_opening_fk",
      columns: [t.openingMovementId],
      foreignColumns: [inventoryMovementsTable.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "fco_movement_fk",
      columns: [t.movementId],
      foreignColumns: [inventoryMovementsTable.id],
    }).onDelete("restrict"),
    uniqueIndex("financial_cutover_opening_review_fingerprint").on(
      t.batchId,
      t.fingerprint,
    ),
    uniqueIndex("financial_cutover_opening_committed_source").on(t.movementId),
  ],
);
