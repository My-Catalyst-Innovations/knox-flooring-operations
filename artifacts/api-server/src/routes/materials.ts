import { Router, type IRouter } from "express";
import { db, materialsTable, jobsTable, auditEventsTable } from "@workspace/db";
import { eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { requireRole } from "../middlewares/auth";
import { domainRoute, parse, id } from "../lib/domain-http";
import { DomainError } from "../lib/operations-rules";
import { ListMaterialsResponse } from "@workspace/api-zod";
import { stripNulls } from "../lib/strip-nulls";
import { assertMaterialSnapshot, materialFingerprint, resolveMaterialReadiness, validateMaterialDates } from "../lib/material-readiness";

const router: IRouter = Router();

router.get("/materials", async (_req, res): Promise<void> => {
  const materials = await db.select({ material: materialsTable, jobRevision: jobsTable.revision }).from(materialsTable).innerJoin(jobsTable, eq(materialsTable.jobId, jobsTable.id));
  res.json(ListMaterialsResponse.parse(materials.map(({ material, jobRevision }) => ({ ...stripNulls(material), fingerprint: materialFingerprint(material, jobRevision) }))));
});

const readinessInput = z.object({ expectedFingerprint: z.string().regex(/^[a-f0-9]{64}$/).nullable(), jobRevision: z.number().int().positive().optional(), received: z.boolean().optional(), damaged: z.boolean().optional(), missingItems: z.string().max(2000).optional(), status: z.enum(["Not Ordered", "Ordered", "In Transit", "Received", "Delayed", "Damaged", "Missing Items"]).optional(), supplier: z.string().max(200).optional(), orderedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(), expectedDeliveryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(), actualDeliveryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(), notes: z.string().max(10000).optional() });
const saveReadiness = (create: boolean) => domainRoute(async (req, res) => {
  const data = parse(readinessInput, req.body);
  const result = await db.transaction(async tx => {
    if (create) await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"material-readiness:" + id(req)}))`);
    const [lookup] = create ? [] : await tx.select().from(materialsTable).where(eq(materialsTable.id, id(req)));
    // Lock the job before its material row, matching requirement editing.
    const [job] = await tx.select().from(jobsTable).where(eq(jobsTable.id, create ? id(req) : lookup?.jobId ?? "")).for("update");
    const [existing] = create ? await tx.select().from(materialsTable).where(eq(materialsTable.jobId, id(req))).for("update") : await tx.select().from(materialsTable).where(eq(materialsTable.id, id(req))).for("update");
    if (!job || (!create && !existing)) throw new DomainError(404, "Material readiness record not found");
    assertMaterialSnapshot(existing, job.revision, data.expectedFingerprint, data.jobRevision);
    const { expectedFingerprint: _fingerprint, jobRevision: _revision, ...change } = data;
    const { received, damaged, missingItems, status } = resolveMaterialReadiness(existing, change);
    const values = { ...change, received, damaged, missingItems, status };
    validateMaterialDates({ orderedDate: existing?.orderedDate ?? null, expectedDeliveryDate: existing?.expectedDeliveryDate ?? null, actualDeliveryDate: existing?.actualDeliveryDate ?? null, ...values });
    const [row] = existing ? await tx.update(materialsTable).set(values).where(eq(materialsTable.id, existing.id)).returning() : await tx.insert(materialsTable).values({ id: randomUUID(), jobId: job.id, jobNumber: job.jobNumber, customer: job.customerName, city: job.city, flooringType: job.flooringType, ...values }).returning();
    const now = new Date().toISOString();
    await tx.update(jobsTable).set({ materialStatus: status, revision: job.revision + 1, updatedAt: now }).where(eq(jobsTable.id, job.id));
    await tx.insert(auditEventsTable).values({ id: randomUUID(), actorUserId: req.auth!.userId, action: "material.readiness_recorded", entityType: "job", entityId: job.id, details: { received, damaged, missingItems, status }, createdAt: now }); return { ...row, fingerprint: materialFingerprint(row, job.revision + 1) };
  }); res.status(create ? 201 : 200).json(stripNulls(result));
});
router.patch("/materials/:id", requireRole("owner", "operations"), saveReadiness(false));
router.post("/jobs/:id/material-readiness", requireRole("owner", "operations"), saveReadiness(true));

export default router;
