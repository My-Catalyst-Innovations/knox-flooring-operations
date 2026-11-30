import { Router, type IRouter } from "express";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  db,
  jobMaterialsTable,
  jobsTable,
  productsTable,
  type JobMaterialInsert,
} from "@workspace/db";
import {
  ListJobMaterialsParams,
  ListJobMaterialsResponse,
  CreateJobMaterialParams,
  CreateJobMaterialBody,
  UpdateJobMaterialParams,
  UpdateJobMaterialBody,
  DeleteJobMaterialParams,
} from "@workspace/api-zod";
import { domainRoute } from "../lib/domain-http";
import { DomainError } from "../lib/operations-rules";
import type { Transaction } from "../lib/estimate-service";
import { invalidateMaterialRequirementReadiness } from "../lib/material-requirements";

const router: IRouter = Router();
async function validateProduct(tx: Transaction, data: { productId?: string | null; unit?: string; quantity?: number }) {
  if (data.quantity !== undefined && (!Number.isFinite(data.quantity) || data.quantity <= 0)) throw new DomainError(400, "Quantity must be greater than zero.");
  if (!data.productId) return;
  const [product] = await tx.select().from(productsTable).where(eq(productsTable.id, data.productId));
  if (!product) throw new DomainError(400, "Product not found.");
  if (data.unit !== product.unit) throw new DomainError(400, "Use the catalog product’s unit when recording a linked material.");
}

router.get("/jobs/:id/materials", async (req, res): Promise<void> => {
  const params = ListJobMaterialsParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const rows = await db
    .select()
    .from(jobMaterialsTable)
    .where(eq(jobMaterialsTable.jobId, params.data.id));

  res.json(ListJobMaterialsResponse.parse(rows));
});

router.post("/jobs/:id/materials", domainRoute(async (req, res) => {
  const params = CreateJobMaterialParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const parsed = CreateJobMaterialBody.safeParse(req.body);
  if (!parsed.success) {
    req.log.warn({ diagnostic: "request_validation_failed" }, "Invalid job material body");
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const values: JobMaterialInsert = {
    id: randomUUID(),
    jobId: params.data.id,
    name: parsed.data.name,
    productId: parsed.data.productId,
    quantity: parsed.data.quantity,
    unit: parsed.data.unit,
    createdAt: new Date().toISOString(),
  };
  const row = await db.transaction(async tx => {
    const [job] = await tx.select().from(jobsTable).where(eq(jobsTable.id, params.data.id)).for("update");
    if (!job) throw new DomainError(404, "Job not found");
    await validateProduct(tx, values);
    const [row] = await tx.insert(jobMaterialsTable).values(values).returning();
    await invalidateMaterialRequirementReadiness(tx, job, req.auth!.userId, "added");
    return row;
  });
  res.status(201).json(row);
}));

router.patch(
  "/jobs/:id/materials/:materialId",
  domainRoute(async (req, res) => {
    const params = UpdateJobMaterialParams.safeParse(req.params);
    if (!params.success) {
      res.status(400).json({ error: params.error.message });
      return;
    }

    const parsed = UpdateJobMaterialBody.safeParse(req.body);
    if (!parsed.success) {
      req.log.warn(
        { diagnostic: "request_validation_failed" },
        "Invalid job material update body",
      );
      res.status(400).json({ error: parsed.error.message });
      return;
    }

    const row = await db.transaction(async tx => {
      const [job] = await tx.select().from(jobsTable).where(eq(jobsTable.id, params.data.id)).for("update");
      if (!job) throw new DomainError(404, "Job not found");
      const [existing] = await tx.select().from(jobMaterialsTable).where(and(eq(jobMaterialsTable.id, params.data.materialId), eq(jobMaterialsTable.jobId, params.data.id))).for("update");
      if (!existing) throw new DomainError(404, "Job material not found");
      await validateProduct(tx, { ...existing, ...parsed.data });
      const [saved] = await tx
      .update(jobMaterialsTable)
      .set(parsed.data)
      .where(
        and(
          eq(jobMaterialsTable.id, params.data.materialId),
          eq(jobMaterialsTable.jobId, params.data.id),
        ),
      )
      .returning();
      if (Object.entries(parsed.data).some(([key, value]) => value !== existing[key as keyof typeof existing]))
        await invalidateMaterialRequirementReadiness(tx, job, req.auth!.userId, "changed");
      return saved;
    });

    res.json(row);
  }),
);

router.delete(
  "/jobs/:id/materials/:materialId",
  domainRoute(async (req, res): Promise<void> => {
    const params = DeleteJobMaterialParams.safeParse(req.params);
    if (!params.success) {
      res.status(400).json({ error: params.error.message });
      return;
    }

    const row = await db.transaction(async tx => {
      const [job] = await tx.select().from(jobsTable).where(eq(jobsTable.id, params.data.id)).for("update");
      if (!job) throw new DomainError(404, "Job not found");
      const [removed] = await tx
      .delete(jobMaterialsTable)
      .where(
        and(
          eq(jobMaterialsTable.id, params.data.materialId),
          eq(jobMaterialsTable.jobId, params.data.id),
        ),
      )
      .returning();
      if (!removed) throw new DomainError(404, "Job material not found");
      await invalidateMaterialRequirementReadiness(tx, job, req.auth!.userId, "removed");
      return removed;
    });

    res.sendStatus(204);
  }),
);

export default router;
