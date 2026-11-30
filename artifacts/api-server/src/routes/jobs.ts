import { Router, type IRouter } from "express";
import { randomBytes, randomUUID } from "node:crypto";
import { eq, getTableColumns, sql } from "drizzle-orm";
import { db, jobsTable, materialUsageTable, type JobInsert, type StageEvent } from "@workspace/db";
import {
  ListJobsResponse,
  CreateJobBody,
  GetJobParams,
  GetJobResponse,
  UpdateJobParams,
  UpdateJobBody,
  UpdateJobResponse,
  DeleteJobParams,
} from "@workspace/api-zod";
import { stripNulls } from "../lib/strip-nulls";
import { queueQuickBooksReview } from "../lib/quickbooks-queue";
import { jobReadiness, updateJobWithReadiness } from "../lib/job-readiness";
import { domainRoute } from "../lib/domain-http";
import { DomainError } from "../lib/operations-rules";
import { nextDocumentNumber } from "../lib/conversions";
import { ensureCustomer, validateCustomerLinks } from "../lib/estimate-service";
import { deleteUnreferencedJob } from "../lib/job-deletion";
import { reviewedLaborCostCentsSql } from "../lib/quickbooks-job-cost";
import { jobCutoverMoneyKeys, jobMigrationCutover } from "../lib/job-cutover";
import { assertJobFields, requireEditRevision } from "../lib/edit-preconditions";

const router: IRouter = Router();

function selectJobsWithMaterialCost() {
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

function nextJobNumber(existing: string[]): string {
  const nums = existing
    .map((n) => parseInt(n.replace(/\D/g, ""), 10))
    .filter((n) => !Number.isNaN(n));
  const max = nums.length ? Math.max(...nums) : 1000;
  return `J-${max + 1}`;
}

function generateShareToken(): string {
  return randomBytes(12).toString("hex");
}

function preserveJobNulls(job: typeof jobsTable.$inferSelect) {
  return { ...stripNulls(job), ...Object.fromEntries(jobCutoverMoneyKeys.map(key => [key,job[key]])) };
}
router.get("/jobs", domainRoute(async (_req, res): Promise<void> => {
  const jobs = await selectJobsWithMaterialCost();
  const parsed=ListJobsResponse.parse(jobs.map(preserveJobNulls));
  res.json(await Promise.all(parsed.map(async(job,index)=>({...job,trackedLaborCost:jobs[index].trackedLaborCost,trackedExpenseCost:jobs[index].trackedExpenseCost,unpricedLaborCount:jobs[index].unpricedLaborCount,migrationCutover:await jobMigrationCutover(db,jobs[index])}))));
}));

router.post(
  "/jobs",
  domainRoute(async (req, res) => {
    const parsed = CreateJobBody.safeParse(req.body);
    if (!parsed.success) {
      req.log.warn({ diagnostic: "request_validation_failed" }, "Invalid job body");
      res.status(400).json({ error: parsed.error.message });
      return;
    }

    assertJobFields(parsed.data);
    const now = new Date().toISOString();
    const job = await db.transaction(async (tx) => {
      const customerId = await ensureCustomer(tx, parsed.data);
      const [created] = await tx
        .insert(jobsTable)
        .values({
          ...parsed.data,
          customerId,
          id: randomUUID(),
          jobNumber: await nextDocumentNumber(tx, "job"),
          shareToken: generateShareToken(),
          stageHistory: [{ stage: parsed.data.status, at: now }],
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (
        ["Scheduled", "In Progress", "Completed", "Invoiced"].includes(
          created.status,
        )
      ) {
        // Creation cannot bypass the same readiness rules used for later transitions.
        const readiness = await jobReadiness(tx, created.id, created.status);
        if (readiness.blockers.length)
          throw new DomainError(
            409,
            "Complete readiness checks before creating a job at this stage.",
            readiness,
          );
      }
      return created;
    });
    await queueQuickBooksReview("customer", job.id, "create", stripNulls(job));
    await queueQuickBooksReview("project", job.id, "create", stripNulls(job), [
      "Customer must be linked before this project is approved",
    ]);
    res.status(201).json(GetJobResponse.parse(stripNulls(job)));
  }),
);

router.get("/jobs/:id", domainRoute(async (req, res): Promise<void> => {
  const params = GetJobParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const [job] = await selectJobsWithMaterialCost()
    .where(eq(jobsTable.id, params.data.id));

  if (!job) {
    res.status(404).json({ error: "Job not found" });
    return;
  }
  res.json({...GetJobResponse.parse(preserveJobNulls(job)),trackedLaborCost:job.trackedLaborCost,trackedExpenseCost:job.trackedExpenseCost,unpricedLaborCount:job.unpricedLaborCount,migrationCutover:await jobMigrationCutover(db,job)});
}));

router.patch(
  "/jobs/:id",
  domainRoute(async (req, res) => {
    const params = UpdateJobParams.parse(req.params);
    requireEditRevision(req.body.revision);
    const parsed = UpdateJobBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.message });
      return;
    }
    assertJobFields(parsed.data);
    const { revision, ...updates } = parsed.data;
    if (
      req.auth!.role === "installer" &&
      [
        "laborEstimate",
        "materialEstimate",
        "estLaborHours",
        "estRevenue",
        "estGrossProfit",
        "grossMarginPct",
        "actualRevenue",
        "actualLaborCost",
        "actualMaterialCost",
        "actualAddOnCost",
        "estimateSnapshot",
        "customerId",
        "siteId",
      ].some((key) => key in req.body)
    )
      throw new DomainError(
        403,
        "Financial and customer records require an office role.",
      );
    const job = await db.transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(jobsTable)
        .where(eq(jobsTable.id, params.id))
        .for("update");
      await validateCustomerLinks(
        tx,
        updates.customerId === undefined
          ? current?.customerId
          : updates.customerId,
        updates.siteId === undefined ? current?.siteId : updates.siteId,
      );
      return updateJobWithReadiness(
        tx,
        params.id,
        updates,
        req.auth!,
        revision,
      );
    });
    const migrationCutover=await jobMigrationCutover(db,job);
    if(!migrationCutover)await queueQuickBooksReview("project", job.id, "update", stripNulls(job));
    res.json({...UpdateJobResponse.parse(preserveJobNulls(job)),migrationCutover});
  }),
);

router.delete(
  "/jobs/:id",
  domainRoute(async (req, res) => {
    const params = DeleteJobParams.safeParse(req.params);
    if (!params.success) {
      res.status(400).json({ error: params.error.message });
      return;
    }

    await db.transaction((tx) => deleteUnreferencedJob(tx, params.data.id, req.auth!.userId));
    res.sendStatus(204);
  }),
);

export default router;
