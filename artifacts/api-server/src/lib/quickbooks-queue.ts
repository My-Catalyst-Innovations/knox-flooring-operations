import { createHash, randomUUID } from "node:crypto";
import { db, jobsTable, quickbooksSyncJobsTable } from "@workspace/db";
import { eq } from "drizzle-orm";

export function quickBooksReviewRow(entityType: string, localId: string, action: string, payload: Record<string, unknown>, warnings: string[] = [], now = new Date().toISOString()): typeof quickbooksSyncJobsTable.$inferInsert {
  const version = createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 20);
  return { id: randomUUID(), idempotencyKey: `${entityType}:${localId}:${action}:${version}`, entityType, localId, action, status: "pending_approval", payload, warnings, nextAttemptAt: now, createdAt: now, updatedAt: now };
}

export async function queueQuickBooksReview(entityType: string, localId: string, action: string, payload: Record<string, unknown>, warnings: string[] = []) {
  if (entityType === "customer" || entityType === "project") {
    // Serialize automatic job suggestions with draft deletion and approvals.
    // A PATCH finishing after deletion cannot recreate an orphan suggestion.
    await db.transaction(async tx => {
      const [job] = await tx.select({ id: jobsTable.id }).from(jobsTable).where(eq(jobsTable.id, localId)).for("update");
      if (!job) return;
      await tx.insert(quickbooksSyncJobsTable).values(quickBooksReviewRow(entityType, localId, action, payload, warnings)).onConflictDoNothing();
    });
    return;
  }
  await db.insert(quickbooksSyncJobsTable).values(quickBooksReviewRow(entityType, localId, action, payload, warnings)).onConflictDoNothing();
}
