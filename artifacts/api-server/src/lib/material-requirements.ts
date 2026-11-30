import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { auditEventsTable, jobsTable, materialsTable, type JobInsert } from "@workspace/db";
import type { Transaction } from "./estimate-service";
import { resolveMaterialReadiness } from "./material-readiness";

/** Caller holds the job row lock. Requirement edits cannot reuse an earlier whole-job receipt confirmation. */
export async function invalidateMaterialRequirementReadiness(tx: Transaction, job: { id: string; revision: number; materialStatus: string }, actorUserId: string, action: "added" | "changed" | "removed") {
  const records = await tx.select().from(materialsTable).where(eq(materialsTable.jobId, job.id)).for("update");
  const statuses: string[] = [];
  for (const record of records) {
    const next = resolveMaterialReadiness(record, { received: false });
    await tx.update(materialsTable).set(next).where(eq(materialsTable.id, record.id));
    statuses.push(next.status);
  }
  const status = statuses.includes("Damaged") ? "Damaged" : statuses.includes("Missing Items") ? "Missing Items"
    : statuses.includes("Delayed") ? "Delayed" : statuses.includes("In Transit") ? "In Transit"
      : statuses.includes("Ordered") ? "Ordered" : "Not Ordered";
  const now = new Date().toISOString();
  await tx.update(jobsTable).set({ materialStatus: status as JobInsert["materialStatus"], revision: job.revision + 1, updatedAt: now }).where(eq(jobsTable.id, job.id));
  await tx.insert(auditEventsTable).values({
    id: randomUUID(), actorUserId, action: "material.requirements_changed", entityType: "job", entityId: job.id,
    details: { action, previousMaterialStatus: job.materialStatus, materialStatus: status, receiptConfirmationWithdrawn: records.some(record => record.received), reason: "Review receipt and condition for the changed requirements before scheduling installation." }, createdAt: now,
  });
}
