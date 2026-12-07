import { eq, sql } from "drizzle-orm";
import { db, DEFAULT_LEAD_STAGES, settingsTable } from "@workspace/db";
import { DomainError } from "./operations-rules";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Database-scoped advisory lock also covers an unconfigured workspace where
 * there is no settings row yet. Stage removal takes the matching exclusive lock. */
export async function lockLeadStagePolicy(tx: Transaction, exclusive = false) {
  await tx.execute(exclusive ? sql`select pg_advisory_xact_lock(173021, 1)` : sql`select pg_advisory_xact_lock_shared(173021, 1)`);
}

export async function assertLeadStageAvailable(tx: Transaction, stage: string) {
  await lockLeadStagePolicy(tx);
  const [settings] = await tx.select({ leadStages: settingsTable.leadStages }).from(settingsTable).where(eq(settingsTable.id, 1));
  if (![...(settings?.leadStages ?? DEFAULT_LEAD_STAGES), "Won", "Lost"].includes(stage)) {
    throw new DomainError(409, "This pipeline stage is no longer available. Reload the stage list and choose an existing stage; your draft has not been saved.");
  }
}
