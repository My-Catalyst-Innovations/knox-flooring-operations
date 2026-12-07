import { Router, type IRouter } from "express";
import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, jobsTable, type JobInsert, type StageEvent } from "@workspace/db";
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
import { selectJobsWithMaterialCost } from "../lib/job-financial-query";
import { jobCutoverMoneyKeys, jobMigrationCutover } from "../lib/job-cutover";
import { assertJobFields, requireEditRevision } from "../lib/edit-preconditions";
import { assertJobFinancialEdit, financialScope, presentJobFinancials, privateJobFinancialFields } from "../lib/financial-access";

const router: IRouter = Router();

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
router.get("/jobs", domainRoute(async (req, res): Promise<void> => {
  const access = await financialScope(req);
  const jobs = await selectJobsWithMaterialCost();
  const parsed=ListJobsResponse.parse(jobs.map(preserveJobNulls));
  res.json(await Promise.all(parsed.map(async(job,index)=>presentJobFinancials({...job,trackedMaterialCost:jobs[index].trackedMaterialCost,trackedLaborCost:jobs[index].trackedLaborCost,trackedExpenseCost:jobs[index].trackedExpenseCost,unpricedLaborCount:jobs[index].unpricedLaborCount,migrationCutover:await jobMigrationCutover(db,jobs[index])},access))));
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
    const access = await financialScope(req);
    if (access.role === "sales") {
      if (parsed.data.salespersonId && parsed.data.salespersonId !== access.salespersonId) throw new DomainError(403, "Create work for your own sales assignment; the owner can reassign it afterward.");
      parsed.data.salespersonId = access.salespersonId;
    }
    if (access.role !== "owner" && !(access.role === "sales" && access.salespersonId) && privateJobFinancialFields.some(key => Number((parsed.data as Record<string, unknown>)[key] ?? 0) !== 0)) {
      throw new DomainError(403, "An owner or linked salesperson must enter internal job costs and margins.");
    }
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
    res.status(201).json(presentJobFinancials(GetJobResponse.parse(stripNulls(job)), access));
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
  res.json(presentJobFinancials({...GetJobResponse.parse(preserveJobNulls(job)),trackedMaterialCost:job.trackedMaterialCost,trackedLaborCost:job.trackedLaborCost,trackedExpenseCost:job.trackedExpenseCost,unpricedLaborCount:job.unpricedLaborCount,migrationCutover:await jobMigrationCutover(db,job)}, await financialScope(req)));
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
    const access = await financialScope(req);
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
      if (current) assertJobFinancialEdit(access, current, updates);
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
    res.json(presentJobFinancials({...UpdateJobResponse.parse(preserveJobNulls(job)),migrationCutover}, access));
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
