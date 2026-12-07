import { Router, type IRouter } from "express";
import { count, eq } from "drizzle-orm";
import { db, leadsTable, settingsTable } from "@workspace/db";
import {
  GetSettingsResponse,
  UpdateSettingsBody,
  UpdateSettingsResponse,
} from "@workspace/api-zod";
import { z } from "zod";
import { domainRoute } from "../lib/domain-http";
import { assertOwnedFile, externalImageUrl, storedFilePath } from "../lib/file-store";
import { requireOwner } from "../middlewares/auth";
import { companyProfileError, leadStageSettingsError } from "@workspace/domain";
import { DomainError } from "../lib/operations-rules";
import { audit } from "../lib/auth";
import { lockLeadStagePolicy } from "../lib/lead-stage-policy";

const SETTINGS_ID = 1;

const router: IRouter = Router();

router.get("/settings", async (_req, res): Promise<void> => {
  if (process.env.READ_ONLY_RECOVERY !== "true") await db.insert(settingsTable).values({ id: SETTINGS_ID }).onConflictDoNothing();
  const [settings] = await db
    .select()
    .from(settingsTable)
    .where(eq(settingsTable.id, SETTINGS_ID));

  if (!settings) {
    res.status(404).json({ error: "Settings not found" });
    return;
  }

  res.json(GetSettingsResponse.parse(settings));
});

router.patch("/settings", requireOwner, domainRoute(async (req, res) => {
  const parsed = UpdateSettingsBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const profileError = companyProfileError(parsed.data);
  if (profileError) { res.status(400).json({ error: profileError }); return; }
  for (const field of ["companyName", "phone", "email", "website", "customerReviewUrl", "address"] as const) {
    if (parsed.data[field] !== undefined) parsed.data[field] = parsed.data[field]!.trim();
  }
  if (parsed.data.leadStages !== undefined) {
    const error = leadStageSettingsError(parsed.data.leadStages);
    if (error) { res.status(400).json({ error }); return; }
    parsed.data.leadStages = parsed.data.leadStages.map(stage => stage.trim());
  }
  if (["estimatePolicy", "transitionPolicy", "companyLogoUrl", "customerAccentColor", "customerReviewUrl"].some(key => key in parsed.data) && (req.auth?.actualRole !== "owner" || req.auth.previewRole)) {
    res.status(403).json({ error: "Only the owner outside role preview can change company branding and operating policies." }); return;
  }
  if (parsed.data.estimatePolicy) {
    const policy = z.object({ version: z.number().int().positive(), targetMarginPercent: z.number().finite().min(0).lt(100), reviewed: z.boolean().optional(), laborRates: z.record(z.string(), z.number().finite().nonnegative().nullable()), productivitySqFtPerHour: z.record(z.string(), z.number().finite().positive().nullable()).optional() }).safeParse(parsed.data.estimatePolicy);
    if (!policy.success) { res.status(400).json({ error: "Enter a valid estimate policy with finite rates and a margin below 100%." }); return; }
    parsed.data.estimatePolicy = policy.data;
  }
  if (parsed.data.transitionPolicy) {
    const policy = z.object({ requireReceivedMaterials: z.boolean().optional(), requiredCompletionChecks: z.array(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,80}$/)).max(30).optional() }).safeParse(parsed.data.transitionPolicy);
    if (!policy.success) { res.status(400).json({ error: "Enter valid completion checklist keys." }); return; }
    parsed.data.transitionPolicy = policy.data;
  }
  const logo = parsed.data.companyLogoUrl;
  if (logo && !externalImageUrl(logo)) {
    const [current] = await db.select({ logo: settingsTable.companyLogoUrl }).from(settingsTable).where(eq(settingsTable.id, SETTINGS_ID));
    if (logo !== current?.logo) await assertOwnedFile(storedFilePath(logo), ["company-logo"], req.auth!.userId, "");
  }
  await db.insert(settingsTable).values({ id: SETTINGS_ID }).onConflictDoNothing();

  const settings = parsed.data.leadStages !== undefined
    ? await db.transaction(async tx => {
      await lockLeadStagePolicy(tx, true);
      const [before] = await tx.select({ leadStages: settingsTable.leadStages }).from(settingsTable).where(eq(settingsTable.id, SETTINGS_ID)).for("update");
      const allowed = new Set([...parsed.data.leadStages!, "Won", "Lost"]);
      const occupied = await tx.select({ stage: leadsTable.stage, count: count() }).from(leadsTable).groupBy(leadsTable.stage);
      const removed = occupied.filter(row => !allowed.has(row.stage));
      if (removed.length) throw new DomainError(409, `Move existing leads before removing or renaming these stages: ${removed.map(row => `${row.stage} (${row.count})`).join(", ")}. No leads or settings were changed.`);
      const [saved] = await tx.update(settingsTable).set(parsed.data).where(eq(settingsTable.id, SETTINGS_ID)).returning();
      await audit("settings.pipeline_stages_updated", { userId: req.auth!.userId, entityType: "settings", entityId: String(SETTINGS_ID), details: { before: before?.leadStages, after: parsed.data.leadStages } }, tx);
      return saved;
    })
    : (await db.update(settingsTable).set(parsed.data).where(eq(settingsTable.id, SETTINGS_ID)).returning())[0];

  if (!settings) {
    res.status(404).json({ error: "Settings not found" });
    return;
  }

  res.json(UpdateSettingsResponse.parse(settings));
}));

export default router;
