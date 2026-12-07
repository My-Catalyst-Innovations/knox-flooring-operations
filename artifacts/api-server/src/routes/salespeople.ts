import { Router, type IRouter } from "express";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, salespeopleTable, jobsTable, proposalsTable, settingsTable, type SalespersonInsert } from "@workspace/db";
import {
  ListSalespeopleResponse,
  CreateSalespersonBody,
  UpdateSalespersonParams,
  UpdateSalespersonBody,
  UpdateSalespersonResponse,
  DeleteSalespersonParams,
} from "@workspace/api-zod";
import { stripNulls } from "../lib/strip-nulls";
import { requireOwner, requireRole } from "../middlewares/auth";
import { assignedSalesRecords, salesPerformanceScope } from "../lib/sales-performance-scope";
import { jobMigrationCutover } from "../lib/job-cutover";
import { selectJobsWithMaterialCost } from "../lib/job-financial-query";
import { presentJobFinancials, presentProposalFinancials } from "../lib/financial-access";

const router: IRouter = Router();

router.get("/salespeople/performance", requireRole("owner", "sales"), async (req, res) => {
  const allSalespeople = await db.select().from(salespeopleTable);
  const scoped = salesPerformanceScope(req.auth!, allSalespeople);
  const [allJobs, allProposals, settings] = scoped.scope === "unlinked" ? [[], [], []] : await Promise.all([
    selectJobsWithMaterialCost(), db.select().from(proposalsTable),
    db.select({ commissionBasis: settingsTable.commissionBasis, defaultCommissionRate: settingsTable.defaultCommissionRate }).from(settingsTable),
  ]);
  const jobs = scoped.scope === "company" ? allJobs : assignedSalesRecords(allJobs, scoped.salespeople);
  const proposals = scoped.scope === "company" ? allProposals : assignedSalesRecords(allProposals, scoped.salespeople);
  const access = { role: req.auth!.role, salespersonId: scoped.scope === "assigned" ? scoped.salespeople[0].id : null };
  res.set("Cache-Control", "no-store");
  res.json({
    ...scoped,
    jobs: await Promise.all(jobs.map(async job => presentJobFinancials({ ...job, migrationCutover: await jobMigrationCutover(db, job) }, access))),
    proposals: proposals.map(proposal => presentProposalFinancials(proposal, access)),
    settings: settings[0] ?? { commissionBasis: "Gross Profit", defaultCommissionRate: 0 },
  });
});

router.get("/salespeople", requireRole("owner", "sales"), async (req, res): Promise<void> => {
  const salespeople = await db.select().from(salespeopleTable);
  const scoped = salesPerformanceScope(req.auth!, salespeople);
  const allowed = new Set(scoped.salespeople.map(rep => rep.id));
  // The directory remains available for operational assignments. Compensation
  // overrides for other representatives are not part of that directory access.
  res.json(ListSalespeopleResponse.parse(salespeople.map(rep => stripNulls(
    allowed.has(rep.id) ? rep : { ...rep, commissionRate: null },
  ))));
});

router.post("/salespeople", requireOwner, async (req, res): Promise<void> => {
  const parsed = CreateSalespersonBody.safeParse(req.body);
  if (!parsed.success) {
    req.log.warn({ diagnostic: "request_validation_failed" }, "Invalid salesperson body");
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const values: SalespersonInsert = {
    ...parsed.data,
    id: randomUUID(),
    createdAt: new Date().toISOString(),
  };

  const [salesperson] = await db
    .insert(salespeopleTable)
    .values(values)
    .returning();
  res.status(201).json(UpdateSalespersonResponse.parse(stripNulls(salesperson)));
});

router.patch("/salespeople/:id", requireOwner, async (req, res): Promise<void> => {
  const params = UpdateSalespersonParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const parsed = UpdateSalespersonBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const [salesperson] = await db
    .update(salespeopleTable)
    .set(parsed.data)
    .where(eq(salespeopleTable.id, params.data.id))
    .returning();

  if (!salesperson) {
    res.status(404).json({ error: "Salesperson not found" });
    return;
  }

  res.json(UpdateSalespersonResponse.parse(stripNulls(salesperson)));
});

router.delete("/salespeople/:id", requireOwner, async (req, res): Promise<void> => {
  const params = DeleteSalespersonParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const salesperson = await db.transaction(async (tx) => {
    // Unassign jobs first so we never leave dangling salespersonId references.
    await tx
      .update(jobsTable)
      .set({ salespersonId: null })
      .where(eq(jobsTable.salespersonId, params.data.id));

    const [deleted] = await tx
      .delete(salespeopleTable)
      .where(eq(salespeopleTable.id, params.data.id))
      .returning();
    return deleted;
  });

  if (!salesperson) {
    res.status(404).json({ error: "Salesperson not found" });
    return;
  }

  res.status(204).end();
});

export default router;
