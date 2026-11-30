import { and, eq, inArray, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { auditEventsTable, jobsTable, quickbooksSyncJobsTable } from "@workspace/db";
import type { Transaction } from "./estimate-service";
import { DomainError } from "./operations-rules";

const DRAFT_STAGES = new Set([
  "New Lead",
  "Estimate Scheduled",
  "Estimate Completed",
]);

export function isUntouchedAutomaticJobReview(row: typeof quickbooksSyncJobsTable.$inferSelect, jobId: string) {
  // Automatic queueQuickBooksReview uses a 20-hex content hash. Manually
  // requested queue rows use a different key and remain retained history.
  const prefix = `${row.entityType}:${jobId}:${row.action}:`;
  return ["customer", "project"].includes(row.entityType) && row.localId === jobId &&
    ["create", "update"].includes(row.action) && row.idempotencyKey.startsWith(prefix) &&
    /^[a-f0-9]{20}$/.test(row.idempotencyKey.slice(prefix.length)) &&
    row.status === "pending_approval" && row.attempts === 0 &&
    !row.approvedBy && !row.approvedAt && !row.startedAt && !row.completedAt && !row.lastError;
}

export async function deleteUnreferencedJob(tx: Transaction, jobId: string, actorUserId?: string) {
  const [job] = await tx
    .select()
    .from(jobsTable)
    .where(eq(jobsTable.id, jobId))
    .for("update");
  if (!job) throw new DomainError(404, "Job not found");
  const imported=await tx.execute(sql`SELECT 1 FROM active_job_import_records WHERE job_id=${jobId} LIMIT 1`);
  if(imported.rows.length)throw new DomainError(409,"This job has retained migration provenance. Keep the source link and job history; imported or explicitly linked jobs cannot be deleted.");
  // Keep public project history and recorded business facts even if an old import omitted its related rows.
  if (
    !DRAFT_STAGES.has(job.status) ||
    job.stageHistory.some((event) => !DRAFT_STAGES.has(event.stage)) ||
    job.soldAt ||
    job.completedAt ||
    [
      job.actualRevenue,
      job.actualLaborCost,
      job.actualMaterialCost,
      job.actualAddOnCost,
    ].some((value) => value != null && value !== 0)
  ) {
    throw new DomainError(
      409,
      "This job has progressed beyond an unused draft or has recorded actuals. Keep the job to preserve its history.",
    );
  }
  const reviews = await tx.select().from(quickbooksSyncJobsTable)
    .where(and(inArray(quickbooksSyncJobsTable.entityType, ["customer", "project"]), eq(quickbooksSyncJobsTable.localId, jobId))).for("update");
  const disposableReviews = reviews.filter(row => isUntouchedAutomaticJobReview(row, jobId));
  // The transaction restores these suggestions if any retained dependency below
  // blocks deletion. Approved/started/manual reviews are never removed.
  if (disposableReviews.length) await tx.delete(quickbooksSyncJobsTable).where(inArray(quickbooksSyncJobsTable.id, disposableReviews.map(row => row.id)));
  const linked = await tx.execute<{ reason: string }>(sql`
    SELECT 'invoices' AS reason WHERE EXISTS (SELECT 1 FROM invoices WHERE job_id = ${jobId})
    UNION ALL SELECT 'quotes' WHERE EXISTS (SELECT 1 FROM proposals WHERE job_id = ${jobId} OR converted_job_id = ${jobId})
    UNION ALL SELECT 'converted leads' WHERE EXISTS (SELECT 1 FROM leads WHERE converted_job_id = ${jobId})
    UNION ALL SELECT 'converted estimates' WHERE EXISTS (SELECT 1 FROM estimate_drafts WHERE converted_job_id = ${jobId})
    UNION ALL SELECT 'crew bookings' WHERE EXISTS (SELECT 1 FROM crew_bookings WHERE job_id = ${jobId})
    UNION ALL SELECT 'callbacks' WHERE EXISTS (SELECT 1 FROM job_callbacks WHERE job_id = ${jobId})
    UNION ALL SELECT 'job updates' WHERE EXISTS (SELECT 1 FROM job_updates WHERE job_id = ${jobId})
    UNION ALL SELECT 'stock movements' WHERE EXISTS (SELECT 1 FROM inventory_movements WHERE job_id = ${jobId})
    UNION ALL SELECT 'stock reservations' WHERE EXISTS (SELECT 1 FROM inventory_reservations WHERE job_id = ${jobId})
    UNION ALL SELECT 'purchase orders' WHERE EXISTS (SELECT 1 FROM purchase_orders WHERE job_id = ${jobId})
    UNION ALL SELECT 'material deliveries' WHERE EXISTS (SELECT 1 FROM materials WHERE job_id = ${jobId})
    UNION ALL SELECT 'material requirements' WHERE EXISTS (SELECT 1 FROM job_materials WHERE job_id = ${jobId})
    UNION ALL SELECT 'labor entries' WHERE EXISTS (SELECT 1 FROM labor_entries WHERE job_id = ${jobId})
    UNION ALL SELECT 'receipt expenses' WHERE EXISTS (SELECT 1 FROM job_expenses WHERE job_id = ${jobId})
    UNION ALL SELECT 'accounting cost exports' WHERE EXISTS (SELECT 1 FROM quickbooks_job_cost_exports WHERE job_id = ${jobId})
    UNION ALL SELECT 'QuickBooks Projects' WHERE EXISTS (SELECT 1 FROM quickbooks_project_links WHERE job_id = ${jobId} UNION ALL SELECT 1 FROM quickbooks_project_reviews WHERE job_id = ${jobId})
    UNION ALL SELECT 'material usage' WHERE EXISTS (SELECT 1 FROM material_usage WHERE job_id = ${jobId})
    UNION ALL SELECT 'photos' WHERE EXISTS (SELECT 1 FROM job_photos WHERE job_id = ${jobId})
    UNION ALL SELECT 'documents' WHERE EXISTS (SELECT 1 FROM job_documents WHERE job_id = ${jobId})
    UNION ALL SELECT 'Microsoft files' WHERE EXISTS (SELECT 1 FROM microsoft_job_folders WHERE job_id = ${jobId} UNION ALL SELECT 1 FROM microsoft_file_mirrors WHERE job_id = ${jobId})
    UNION ALL SELECT 'measurements' WHERE EXISTS (SELECT 1 FROM measurements WHERE job_id = ${jobId})
    UNION ALL SELECT 'tasks' WHERE EXISTS (SELECT 1 FROM tasks WHERE related_job_id = ${jobId})
    UNION ALL SELECT 'accounting history' WHERE EXISTS (
      SELECT 1 FROM quickbooks_entity_mappings WHERE entity_type IN ('customer', 'project') AND local_id = ${jobId}
      UNION ALL SELECT 1 FROM quickbooks_sync_jobs WHERE entity_type IN ('customer', 'project') AND local_id = ${jobId}
      UNION ALL SELECT 1 FROM quickbooks_conflicts WHERE entity_type IN ('customer', 'project') AND local_id = ${jobId}
    )
  `);
  if (linked.rows.length)
    throw new DomainError(
      409,
      `This job is linked to ${linked.rows.map((row) => row.reason).join(", ")}. Keep the job to preserve those records.`,
      { linkedRecords: linked.rows.map((row) => row.reason) },
    );
  // Database foreign keys also protect against a related record being added during this transaction.
  await tx.delete(jobsTable).where(eq(jobsTable.id, jobId));
  await tx.insert(auditEventsTable).values({ id: randomUUID(), actorUserId, action: "job.unused_draft_deleted", entityType: "job", entityId: jobId, details: { jobNumber: job.jobNumber, removedUnapprovedReviewIds: disposableReviews.map(row => row.id) }, createdAt: new Date().toISOString() });
}
