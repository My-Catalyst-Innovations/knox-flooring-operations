import { eq, getTableColumns, sql } from "drizzle-orm";
import { db, jobsTable, materialUsageTable } from "@workspace/db";
import { reviewedLaborCostCentsSql } from "./quickbooks-job-cost";

/** Shared read model keeps job detail and performance commission inputs aligned. */
export function selectJobsWithMaterialCost() {
  const laborCents=reviewedLaborCostCentsSql(sql.raw("labor_entries.hours"),sql.raw("labor_entries.hourly_cost"));
  const usageCost = db.select({
    total: sql<number | null>`round(sum(${materialUsageTable.cost}::numeric), 2)::double precision`.as("total"),
  })
    .from(materialUsageTable)
    .where(eq(materialUsageTable.jobId, jobsTable.id))
    .as("usage_cost");
  return db.select({
    ...getTableColumns(jobsTable),
    trackedMaterialCost: usageCost.total,
    trackedLaborCost: sql<number|null>`(SELECT (COALESCE(sum(CASE WHEN EXISTS(SELECT 1 FROM job_expenses WHERE related_labor_entry_id=labor_entries.id) THEN 0 ELSE ${laborCents} END),0) / 100)::double precision FROM labor_entries WHERE job_id=${jobsTable.id} AND cost_reviewed=true HAVING count(*)>0)`,
    unpricedLaborCount: sql<number>`(SELECT count(*)::integer FROM labor_entries WHERE job_id=${jobsTable.id} AND cost_reviewed=false)`,
    trackedExpenseCost: sql<number>`(SELECT (COALESCE(sum(amount_cents),0)::numeric / 100)::double precision FROM job_expenses WHERE job_id=${jobsTable.id})`,
  }).from(jobsTable).leftJoinLateral(usageCost, sql`true`);
}
