import { Router, type IRouter, type Request, type RequestHandler } from "express";
import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, ne, sql } from "drizzle-orm";
import {
  db,
  demoBaselinesTable,
  demoOutboxTable,
  estimateDraftsTable,
  leadsTable,
  proposalsTable,
  tourProgressTable,
  trainingAudioCacheTable,
  trainingPreferencesTable,
  trainingRunsTable,
} from "@workspace/db";
import { currentWorkspace, workspaceEnvironment } from "@workspace/db/workspace";
import { audit } from "../lib/auth";
import { domainRoute } from "../lib/domain-http";
import { DomainError } from "../lib/operations-rules";
import { PAGE_GUIDES, TRAINING_MANIFEST_VERSION, TRAINING_MISSIONS, canCompleteTrainingStep, findTrainingStep, type TrainingStep } from "../lib/training";
import { hasMeasuredRoom, practiceCustomerName, trainingPracticeAccess } from "../lib/training-practice";
import { generateTutorialNarration, getTutorialNarrationStatus } from "../lib/tutorial-narration";
import { createTrainingAudioHandler } from "../lib/training-audio-handler";

const router: IRouter = Router();

function canUseMission(req: Express.Request, role: string) {
  return req.auth?.role === role;
}

function practiceAccess(req: Request) {
  return trainingPracticeAccess(workspaceEnvironment(), req.get("host") ?? "", !currentWorkspace());
}

const requirePractice: RequestHandler = (req, res, next) => {
  if (!practiceAccess(req).enabled) {
    res.status(403).json({ error: "Interactive training is available in the separate practice workspace." });
    return;
  }
  next();
};

const requireTrainingResetAccess: RequestHandler = async (req, res, next) => {
  const reason = req.auth?.actualRole !== "owner" ? "owner_required"
    : req.auth.previewRole ? "exit_role_preview"
    : !practiceAccess(req).enabled ? "practice_workspace_required" : null;
  if (reason) {
    await audit("training.reset.denied", { userId: req.auth?.userId, entityType: "training", ip: req.ip, details: { reason } });
    res.status(403).json({ error: reason === "exit_role_preview" ? "Exit role preview to use owner controls"
      : reason === "owner_required" ? "Owner access is required to use these controls"
      : "Training resets are available only in the separate practice workspace." });
    return;
  }
  next();
};

type TrainingRun = typeof trainingRunsTable.$inferSelect;
type TrainingTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

function inTrainingTransaction<T>(userId: string, task: (tx: TrainingTransaction) => Promise<T>) {
  return db.transaction(async (tx) => {
    // Reset, preferences and every mission share this lock. A stale checkpoint
    // cannot recreate progress after a committed reset of the same account.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["training.user", userId])}, 0))`);
    return task(tx);
  });
}

async function getMissionRun(tx: TrainingTransaction, userId: string, missionKey: string, runId: string) {
  const [run] = await tx.select().from(trainingRunsTable).where(and(
    eq(trainingRunsTable.id, runId), eq(trainingRunsTable.userId, userId), eq(trainingRunsTable.missionKey, missionKey),
  )).limit(1);
  if (!run) throw new DomainError(404, "Training run not found");
  return run;
}

async function getRunVoicePreference(tx: TrainingTransaction, run: TrainingRun) {
  const [preferences] = await tx.select({ voiceEnabled: trainingPreferencesTable.voiceEnabled })
    .from(trainingPreferencesTable).where(eq(trainingPreferencesTable.userId, run.userId)).limit(1);
  return preferences?.voiceEnabled ?? run.voiceEnabled;
}

async function deactivateOtherRuns(tx: TrainingTransaction, userId: string, missionKey: string, now: string, status: "paused" | "dismissed", keepRun?: string) {
  await tx.update(trainingRunsTable).set({ status, updatedAt: now }).where(and(
    eq(trainingRunsTable.userId, userId), eq(trainingRunsTable.missionKey, missionKey), eq(trainingRunsTable.status, "active"),
    keepRun ? ne(trainingRunsTable.id, keepRun) : undefined,
  ));
}

function publicRun(run: TrainingRun) {
  const { practiceData: _private, ...values } = run;
  return { ...values, practiceCustomerName: practiceCustomerName(run) };
}

async function hasPracticeOutcome(tx: TrainingTransaction, step: TrainingStep, run: TrainingRun) {
  if (!step.outcome) return false;
  const name = practiceCustomerName(run);
  if (step.outcome === "lead") {
    const [lead] = await tx.select({ id: leadsTable.id }).from(leadsTable).where(and(
      eq(leadsTable.customerName, name), eq(leadsTable.phone, ""), eq(leadsTable.email, ""),
      gte(leadsTable.createdAt, run.startedAt),
    )).limit(1);
    return Boolean(lead);
  }

  const drafts = await tx.select({ inputs: estimateDraftsTable.inputs, proposalId: proposalsTable.id })
    .from(estimateDraftsTable).leftJoin(proposalsTable, and(
      eq(proposalsTable.id, estimateDraftsTable.convertedProposalId),
      eq(proposalsTable.customerName, name), gte(proposalsTable.createdAt, run.startedAt),
    )).where(and(
      eq(estimateDraftsTable.ownerUserId, run.userId), gte(estimateDraftsTable.createdAt, run.startedAt),
      sql`${estimateDraftsTable.inputs}->>'customerName' = ${name}`,
    ));
  return drafts.some((draft) => hasMeasuredRoom(draft.inputs) && (step.outcome !== "proposal" || Boolean(draft.proposalId)));
}

async function saveLegacyProgress(tx: TrainingTransaction, run: TrainingRun) {
  const { userId, missionKey, currentStep, status, checkpoints, startedAt, completedAt, updatedAt } = run;
  const [existing] = await tx.select().from(tourProgressTable)
    .where(and(eq(tourProgressTable.userId, userId), eq(tourProgressTable.missionKey, missionKey))).limit(1);
  const values = { currentStep, status, checkpoints, startedAt, completedAt, updatedAt };
  if (existing) await tx.update(tourProgressTable).set(values).where(eq(tourProgressTable.id, existing.id));
  else await tx.insert(tourProgressTable).values({ id: randomUUID(), userId, missionKey, ...values });
}

const trainingStatus: RequestHandler = async (req, res) => {
  const trainingOnly = req.path === "/demo/training/status";
  const practice = practiceAccess(req);
  const recentRuns: Promise<TrainingRun[]> = practice.enabled
    ? db.select().from(trainingRunsTable).where(eq(trainingRunsTable.userId, req.auth!.userId)).orderBy(desc(trainingRunsTable.updatedAt))
    : Promise.resolve([]);
  const recentProgress: Promise<(typeof tourProgressTable.$inferSelect)[]> = practice.enabled
    ? db.select().from(tourProgressTable).where(eq(tourProgressTable.userId, req.auth!.userId))
    : Promise.resolve([]);
  const [[baseline], progress, runs, [savedPreferences]] = await Promise.all([
    practice.enabled && !trainingOnly ? db.select().from(demoBaselinesTable).where(eq(demoBaselinesTable.active, true)).limit(1) : [],
    recentProgress,
    recentRuns,
    db.select().from(trainingPreferencesTable).where(eq(trainingPreferencesTable.userId, req.auth!.userId)).limit(1),
  ]);
  const role = req.auth!.role;
  const missions = TRAINING_MISSIONS.filter((mission) => (!trainingOnly && req.auth!.actualRole === "owner") || mission.role === role);
  const missionKeys = new Set(missions.map((mission) => mission.key));
  const pageGuides = PAGE_GUIDES.filter((guide) => guide.role.includes(role) && (role !== "installer" || ["installer-work", "profile"].includes(guide.key)));
  res.json({
    enabled: true,
    practice,
    manifestVersion: TRAINING_MANIFEST_VERSION,
    baseline: baseline ?? null,
    missions: practice.enabled ? missions : [],
    lessons: practice.enabled ? [] : missions.map((mission) => ({
      ...mission, steps: mission.steps.map(({ id, title, explanation }) => ({ id, title, explanation })),
    })),
    pageGuides,
    progress: progress.filter((run) => missionKeys.has(run.missionKey)),
    runs: runs.filter((run) => missionKeys.has(run.missionKey) && run.manifestVersion === TRAINING_MANIFEST_VERSION).map(publicRun),
    preferences: savedPreferences ?? { userId: req.auth!.userId, voiceEnabled: false, captionsEnabled: true, welcomeDismissed: false },
    narration: getTutorialNarrationStatus(),
  });
};
router.get("/demo/status", trainingStatus);
router.get("/demo/training/status", trainingStatus);

router.get("/demo/outbox", async (_req, res) => {
  res.json(await db.select().from(demoOutboxTable).orderBy(desc(demoOutboxTable.createdAt)).limit(100));
});

router.post("/demo/training/reset", requireTrainingResetAccess, async (req, res) => {
  await inTrainingTransaction(req.auth!.userId, async (tx) => {
    await tx.delete(trainingRunsTable).where(eq(trainingRunsTable.userId, req.auth!.userId));
    await tx.delete(tourProgressTable).where(eq(tourProgressTable.userId, req.auth!.userId));
    await tx.delete(trainingPreferencesTable).where(eq(trainingPreferencesTable.userId, req.auth!.userId));
    await audit("training.reset", { userId: req.auth!.userId, entityType: "training", entityId: req.auth!.userId, ip: req.ip,
      details: { scope: "self", invitationRestored: true, businessRecordsPreserved: true } }, tx);
  });
  res.json({ ok: true, scope: "self", invitationRestored: true, businessRecordsPreserved: true });
});

router.put("/demo/preferences", async (req, res) => {
  const values = await inTrainingTransaction(req.auth!.userId, async (tx) => {
  const now = new Date().toISOString();
  const [existing] = await tx.select().from(trainingPreferencesTable)
    .where(eq(trainingPreferencesTable.userId, req.auth!.userId)).limit(1);
  const values = {
    voiceEnabled: typeof req.body?.voiceEnabled === "boolean" ? req.body.voiceEnabled : existing?.voiceEnabled ?? false,
    captionsEnabled: true,
    welcomeDismissed: typeof req.body?.welcomeDismissed === "boolean" ? req.body.welcomeDismissed : existing?.welcomeDismissed ?? false,
    updatedAt: now,
  };
  if (existing) await tx.update(trainingPreferencesTable).set(values).where(eq(trainingPreferencesTable.userId, req.auth!.userId));
  else await tx.insert(trainingPreferencesTable).values({ userId: req.auth!.userId, ...values });
  await audit("training.preferences.updated", { userId: req.auth!.userId, entityType: "training_preferences", entityId: req.auth!.userId, ip: req.ip, details: values }, tx);
  return values;
  });
  res.json({ userId: req.auth!.userId, ...values });
});

router.use("/demo/missions", requirePractice);

router.post("/demo/missions/:key/start", domainRoute(async (req, res) => {
  const mission = TRAINING_MISSIONS.find((item) => item.key === req.params.key);
  if (!mission) { res.status(404).json({ error: "Mission not found" }); return; }
  if (!canUseMission(req, mission.role)) { res.status(403).json({ error: `Switch to the ${mission.role} perspective to start this mission` }); return; }
  const userId = req.auth!.userId;
  const voiceEnabled = req.body?.voiceEnabled === true;
  const run = await inTrainingTransaction(userId, async (tx) => {
    const now = new Date().toISOString();
    await deactivateOtherRuns(tx, userId, mission.key, now, "dismissed");
    const [created] = await tx.insert(trainingRunsTable).values({
      id: randomUUID(),
      userId,
      missionKey: mission.key,
      manifestVersion: TRAINING_MANIFEST_VERSION,
      status: "active",
      currentStep: 0,
      voiceEnabled,
      checkpoints: [],
      practiceData: { environment: "practice" },
      startedAt: now,
      updatedAt: now,
    }).returning();
    const nextPreferences = { voiceEnabled, captionsEnabled: true, welcomeDismissed: true, updatedAt: now };
    await tx.insert(trainingPreferencesTable).values({ userId, ...nextPreferences })
      .onConflictDoUpdate({ target: trainingPreferencesTable.userId, set: nextPreferences });
    await saveLegacyProgress(tx, created);
    return created;
  });
  await audit("training.mission.started", { userId, entityType: "training_run", entityId: run.id, ip: req.ip, details: { missionKey: mission.key, voiceEnabled, manifestVersion: TRAINING_MANIFEST_VERSION } });
  res.status(201).json(publicRun(run));
}));

router.put("/demo/missions/:key", domainRoute(async (req, res) => {
  const mission = TRAINING_MISSIONS.find((item) => item.key === req.params.key);
  if (!mission) { res.status(404).json({ error: "Mission not found" }); return; }
  if (!canUseMission(req, mission.role)) { res.status(403).json({ error: "Switch to the mission's role to continue." }); return; }
  const userId = req.auth!.userId;
  const resumed = await inTrainingTransaction(userId, async (tx) => {
    const run = await getMissionRun(tx, userId, mission.key, String(req.body?.runId ?? ""));
    const currentStep = req.body?.currentStep ?? run.currentStep;
    if (run.manifestVersion !== TRAINING_MANIFEST_VERSION || !["active", "paused"].includes(run.status) ||
      req.body?.status !== "active" || !Number.isInteger(currentStep) || currentStep < Math.max(0, run.currentStep - 1) || currentStep > run.currentStep) {
      throw new DomainError(409, "Resume this mission or verify its current checkpoint to advance.");
    }
    const now = new Date().toISOString();
    await deactivateOtherRuns(tx, userId, mission.key, now, "paused", run.id);
    const voiceEnabled = await getRunVoicePreference(tx, run);
    const [updated] = await tx.update(trainingRunsTable).set({ status: "active", currentStep, voiceEnabled, updatedAt: now })
      .where(eq(trainingRunsTable.id, run.id)).returning();
    await saveLegacyProgress(tx, updated);
    return updated;
  });
  res.json(publicRun(resumed));
}));

router.post("/demo/missions/:key/verify", domainRoute(async (req, res) => {
  const mission = TRAINING_MISSIONS.find((item) => item.key === req.params.key);
  if (!mission) { res.status(404).json({ error: "Mission not found" }); return; }
  if (!canUseMission(req, mission.role)) { res.status(403).json({ error: "Switch to the mission's role to continue." }); return; }
  const userId = req.auth!.userId;
  const runId = String(req.body?.runId ?? "");
  const skipped = req.body?.skipped === true;
  const result = await inTrainingTransaction(userId, async (tx) => {
    const run = await getMissionRun(tx, userId, mission.key, runId);
    if (run.manifestVersion !== TRAINING_MANIFEST_VERSION) throw new DomainError(409, "Training content changed. Restart this mission to continue.");
    if (run.status !== "active") throw new DomainError(409, "Resume this mission before verifying a checkpoint.");
    const step = mission.steps[run.currentStep];
    if (!step || step.id !== req.body?.stepId) throw new DomainError(409, "This is not the active training step");
    const persistedOutcome = step.kind === "action" && !skipped && (run.checkpoints.includes(step.id) || await hasPracticeOutcome(tx, step, run));
    if (!canCompleteTrainingStep(step, persistedOutcome, skipped)) return { stepId: step.id, run: null };
    const checkpoint = skipped ? `${step.id}:skipped` : step.id;
    const checkpoints = Array.from(new Set([...run.checkpoints.filter((item) => item !== `${step.id}:skipped`), run.checkpoints.includes(step.id) ? step.id : checkpoint]));
    const lastStep = run.currentStep >= mission.steps.length - 1;
    const now = new Date().toISOString();
    const [updated] = await tx.update(trainingRunsTable).set({
      checkpoints, currentStep: lastStep ? run.currentStep : run.currentStep + 1,
      status: lastStep ? "completed" : "active", completedAt: lastStep ? now : null, updatedAt: now,
    }).where(eq(trainingRunsTable.id, run.id)).returning();
    await saveLegacyProgress(tx, updated);
    return { stepId: step.id, run: updated };
  });
  if (!result.run) {
    await audit("training.step.validation_failed", { userId, entityType: "training_run", entityId: runId, ip: req.ip, details: { missionKey: mission.key, stepId: result.stepId, reason: "practice_record_missing" } });
    res.status(422).json({ error: "The expected practice record is missing. Save it using the exact practice customer name and try again." });
    return;
  }
  const complete = result.run.status === "completed";
  await audit(complete ? "training.mission.completed" : "training.step.verified", { userId, entityType: "training_run", entityId: runId, ip: req.ip, details: { missionKey: mission.key, stepId: result.stepId, skipped } });
  res.json({ ...publicRun(result.run), verifiedStepId: skipped ? null : result.stepId, complete });
}));

router.post("/demo/missions/:key/exit", domainRoute(async (req, res) => {
  const userId = req.auth!.userId;
  const missionKey = String(req.params.key ?? "");
  const runId = String(req.body?.runId ?? "");
  const status = req.body?.discard === true ? "dismissed" : "paused";
  const exited = await inTrainingTransaction(userId, async (tx) => {
    const run = await getMissionRun(tx, userId, missionKey, runId);
    if (run.status === "completed" || run.status === "dismissed" || run.status === status) return run;
    const [updated] = await tx.update(trainingRunsTable).set({ status, updatedAt: new Date().toISOString() })
      .where(eq(trainingRunsTable.id, run.id)).returning();
    if (run.status === "active") await saveLegacyProgress(tx, updated);
    return updated;
  });
  if (exited.status === status) await audit(status === "paused" ? "training.mission.paused" : "training.mission.exited", { userId, entityType: "training_run", entityId: runId, ip: req.ip, details: { missionKey } });
  res.json(publicRun(exited));
}));

router.post("/demo/missions/:key/restart", domainRoute(async (req, res) => {
  const mission = TRAINING_MISSIONS.find((item) => item.key === req.params.key);
  if (!mission) { res.status(404).json({ error: "Mission not found" }); return; }
  if (!canUseMission(req, mission.role)) { res.status(403).json({ error: "Switch to the mission's role to restart." }); return; }
  const userId = req.auth!.userId;
  const restarted = await inTrainingTransaction(userId, async (tx) => {
    const run = await getMissionRun(tx, userId, mission.key, String(req.body?.runId ?? ""));
    const now = new Date().toISOString();
    await deactivateOtherRuns(tx, userId, mission.key, now, "paused", run.id);
    const voiceEnabled = await getRunVoicePreference(tx, run);
    const [updated] = await tx.update(trainingRunsTable).set({
      manifestVersion: TRAINING_MANIFEST_VERSION, status: "active", currentStep: 0, checkpoints: [], voiceEnabled,
      practiceData: { environment: "practice" }, startedAt: now, completedAt: null, updatedAt: now,
    }).where(eq(trainingRunsTable.id, run.id)).returning();
    await saveLegacyProgress(tx, updated);
    return updated;
  });
  await audit("training.mission.restarted", { userId, entityType: "training_run", entityId: restarted.id, ip: req.ip, details: { missionKey: mission.key } });
  res.json(publicRun(restarted));
}));

router.get("/demo/audio/:stepId", createTrainingAudioHandler({
  manifestVersion: TRAINING_MANIFEST_VERSION,
  findScript: (stepId) => findTrainingStep(stepId)?.step.narration,
  getStatus: getTutorialNarrationStatus,
  generate: generateTutorialNarration,
  readCache: async (scriptHash) => {
    const [cached] = await db.select().from(trainingAudioCacheTable).where(eq(trainingAudioCacheTable.scriptHash, scriptHash)).limit(1);
    return cached;
  },
  writeCache: async (audio) => {
    await db.insert(trainingAudioCacheTable).values({ ...audio, id: randomUUID(), createdAt: new Date().toISOString() }).onConflictDoNothing();
  },
  auditGenerated: async (req, stepId, details) => {
    await audit("training.narration.generated", { userId: req.auth!.userId, entityType: "training_audio", entityId: stepId, ip: req.ip, details });
  },
}));

// The old seed arrays are not a complete restorable business graph. Never use
// them to delete/recreate rows, even when an isolated seed flag is enabled.
const restorationUnavailable = {
  available: false,
  code: "baseline_restore_unavailable",
  reason: "Scenario and factory restoration are not available. Complete related-record restoration has not been implemented; no business data will be changed.",
};
router.get("/demo/reset/preview", requireTrainingResetAccess, async (_req, res) => {
  res.json({ progressReset: { available: true, scope: "self", entrypoint: "training_center" }, restoration: restorationUnavailable });
});
router.post("/demo/reset", requireTrainingResetAccess, async (req, res) => {
  await audit("demo.reset.unavailable", { userId: req.auth!.userId, entityType: "demo", ip: req.ip,
    details: { reason: restorationUnavailable.code } });
  res.status(409).json({ error: restorationUnavailable.reason, code: restorationUnavailable.code });
});

export default router;