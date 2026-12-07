import { Router } from "express";
import { and, desc, eq, inArray } from "drizzle-orm";
import { db, auditEventsTable, usersTable } from "@workspace/db";
import { z } from "zod";
import { requireOwner } from "../middlewares/auth";
import { domainRoute } from "../lib/domain-http";
import { DomainError } from "../lib/operations-rules";

const router=Router();
const querySchema=z.object({ entityType: z.enum(["job", "proposal", "invoice"]).optional(), entityId: z.string().trim().min(1).max(150).optional() });
const actions=["job.updated", "job.transitioned", "job.transition_overridden", "proposal.updated", "invoice.updated"];
router.get("/record-history", requireOwner, domainRoute(async (req,res) => {
  const parsed=querySchema.safeParse(req.query);
  if (!parsed.success) throw new DomainError(400, "Choose a job, proposal or invoice history filter.");
  const { entityType, entityId }=parsed.data;
  const rows=await db.select({ id: auditEventsTable.id, actor: usersTable.name, action: auditEventsTable.action, entityType: auditEventsTable.entityType, entityId: auditEventsTable.entityId, details: auditEventsTable.details, createdAt: auditEventsTable.createdAt })
    .from(auditEventsTable).leftJoin(usersTable, eq(usersTable.id,auditEventsTable.actorUserId))
    .where(and(inArray(auditEventsTable.action,actions), entityType ? eq(auditEventsTable.entityType,entityType) : undefined, entityId ? eq(auditEventsTable.entityId,entityId) : undefined))
    .orderBy(desc(auditEventsTable.createdAt),desc(auditEventsTable.id)).limit(50);
  res.json({ events: rows, limit: 50 });
}));
export default router;
