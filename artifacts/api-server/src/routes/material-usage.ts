import { stripNulls } from "../lib/strip-nulls";
import { Router, type IRouter } from "express";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  db,
  materialUsageTable,
  jobsTable,
  type MaterialUsageInsert,
} from "@workspace/db";
import {
  ListMaterialUsageParams,
  ListMaterialUsageResponse,
  CreateMaterialUsageParams,
  CreateMaterialUsageBody,
  UpdateMaterialUsageParams,
  UpdateMaterialUsageBody,
  DeleteMaterialUsageParams,
} from "@workspace/api-zod";

import { domainRoute } from "../lib/domain-http";
import { validateUsageReferences } from "../lib/entry-references";
import { jobFinancialAccess, presentMaterialFinancials } from "../lib/financial-access";
import { DomainError } from "../lib/operations-rules";
const router: IRouter = Router();
async function usageAccess(req: import("express").Request, jobId: string) {
  const access = await jobFinancialAccess(req, jobId);
  // Operations must retain the costs of the stock it receives/issues/returns.
  return access.allowed || access.scope.role === "operations";
}
async function requireUsageCostAccess(req: import("express").Request, jobId: string) {
  if (!await usageAccess(req, jobId)) throw new DomainError(403, "Recording job material costs requires the owner, Operations, or the assigned salesperson.");
}

router.get("/jobs/:id/material-usage", async (req, res): Promise<void> => {
  const params = ListMaterialUsageParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const rows = await db
    .select()
    .from(materialUsageTable)
    .where(eq(materialUsageTable.jobId, params.data.id));

  const allowed = await usageAccess(req, params.data.id);
  res.json(ListMaterialUsageResponse.parse(rows.map(stripNulls)).map(row => presentMaterialFinancials(row, allowed)));
});

router.post("/jobs/:id/material-usage", domainRoute(async (req, res) => {
  const params = CreateMaterialUsageParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  await requireUsageCostAccess(req, params.data.id);

  const parsed = CreateMaterialUsageBody.safeParse(req.body);
  if (!parsed.success) {
    req.log.warn(
      { diagnostic: "request_validation_failed" },
      "Invalid material usage body",
    );
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const [job] = await db
    .select({ id: jobsTable.id })
    .from(jobsTable)
    .where(eq(jobsTable.id, params.data.id));

  if (!job) {
    res.status(404).json({ error: "Job not found" });
    return;
  }

  await validateUsageReferences(params.data.id, parsed.data);
  const values: MaterialUsageInsert = {
    id: randomUUID(),
    jobId: params.data.id,
    material: parsed.data.material,
    productId: parsed.data.productId,
    callbackId: parsed.data.callbackId,
    quantity: parsed.data.quantity,
    cost: parsed.data.cost,
    notes: parsed.data.notes ?? "",
    createdAt: new Date().toISOString(),
  };

  const [row] = await db.insert(materialUsageTable).values(values).returning();
  res.status(201).json(presentMaterialFinancials(row, true));
}));

router.patch(
  "/jobs/:id/material-usage/:usageId",
  domainRoute(async (req, res) => {
    const params = UpdateMaterialUsageParams.safeParse(req.params);
    if (!params.success) {
      res.status(400).json({ error: params.error.message });
      return;
    }

    await requireUsageCostAccess(req, params.data.id);

    const parsed = UpdateMaterialUsageBody.safeParse(req.body);
    if (!parsed.success) {
      req.log.warn(
        { diagnostic: "request_validation_failed" },
        "Invalid material usage update body",
      );
      res.status(400).json({ error: parsed.error.message });
      return;
    }

    const [existing] = await db.select().from(materialUsageTable).where(and(eq(materialUsageTable.id, params.data.usageId), eq(materialUsageTable.jobId, params.data.id)));
    if (existing?.movementId) { res.status(409).json({ error: "This usage comes from stock history. Record a return or correction in Inventory." }); return; }
    await validateUsageReferences(params.data.id, { ...existing, ...parsed.data });
    const [row] = await db
      .update(materialUsageTable)
      .set(parsed.data)
      .where(
        and(
          eq(materialUsageTable.id, params.data.usageId),
          eq(materialUsageTable.jobId, params.data.id),
        ),
      )
      .returning();

    if (!row) {
      res.status(404).json({ error: "Material usage not found" });
      return;
    }

    res.json(presentMaterialFinancials(row, true));
  }),
);

router.delete(
  "/jobs/:id/material-usage/:usageId",
  domainRoute(async (req, res) => {
    const params = DeleteMaterialUsageParams.safeParse(req.params);
    if (!params.success) {
      res.status(400).json({ error: params.error.message });
      return;
    }

    await requireUsageCostAccess(req, params.data.id);

    const [existing] = await db.select().from(materialUsageTable).where(and(eq(materialUsageTable.id, params.data.usageId), eq(materialUsageTable.jobId, params.data.id)));
    if (existing?.movementId) { res.status(409).json({ error: "Stock-linked usage is retained for audit. Record a return or correction in Inventory." }); return; }
    const [row] = await db
      .delete(materialUsageTable)
      .where(
        and(
          eq(materialUsageTable.id, params.data.usageId),
          eq(materialUsageTable.jobId, params.data.id),
        ),
      )
      .returning();

    if (!row) {
      res.status(404).json({ error: "Material usage not found" });
      return;
    }

    res.sendStatus(204);
  }),
);

export default router;
