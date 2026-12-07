import { workspaceEnvironment } from "@workspace/db/workspace";
import { Router, type IRouter } from "express";
import { and, desc, eq, gte, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { aiRequestAuditsTable, auditEventsTable, crewBookingsTable, db, outlookBookingReviewsTable, outlookBookingSyncTable, outlookCalendarConnectionTable, quickbooksConnectionsTable, quickbooksEntityMappingsTable, quickbooksJobCostExportsTable, quickbooksSyncJobsTable, quickbooksWebhookEventsTable, settingsTable } from "@workspace/db";
import type { IntegrationHealthItem, IntegrationHealthReport } from "@workspace/domain";
import { getOpenAIModel, hasOpenAI } from "../lib/openai";
import { getTutorialNarrationStatus } from "../lib/tutorial-narration";
import { getOutlookConfig, hasOutlookMailScope } from "../lib/outlook-graph";
import { emailDeliveryCapability, smsDeliveryCapability } from "../lib/comms";
import { requireRole } from "../middlewares/auth";
import { healthDate, healthEvidenceLimit, outlookHealth, quickBooksHealth } from "../lib/integration-health";

const router: IRouter = Router();
router.get("/integrations/health", requireRole("owner", "operations"), async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const env = workspaceEnvironment(); const now = Date.now(); const owner = req.auth!.role === "owner";
    const cutoff = new Date(now - 30 * 24 * 60 * 60_000).toISOString();
    // Select metadata only: never tokens, customer documents, audio, provider
    // response bodies or arbitrary stored error messages.
    const [connections, outlookConnections, aiRows, googleRows] = await Promise.all([
      db.select({ id: quickbooksConnectionsTable.id, realmId: quickbooksConnectionsTable.realmId, companyName: quickbooksConnectionsTable.companyName, environment: quickbooksConnectionsTable.environment, status: quickbooksConnectionsTable.status, readinessStatus: quickbooksConnectionsTable.readinessStatus, lastSyncAt: quickbooksConnectionsTable.lastSyncAt, lastCdcAt: quickbooksConnectionsTable.lastCdcAt, createdAt: quickbooksConnectionsTable.createdAt }).from(quickbooksConnectionsTable).limit(2),
      db.select({ accountId: outlookCalendarConnectionTable.accountId, accountName: outlookCalendarConnectionTable.accountName, calendarId: outlookCalendarConnectionTable.calendarId, calendarName: outlookCalendarConnectionTable.calendarName, status: outlookCalendarConnectionTable.status, grantedScopes: outlookCalendarConnectionTable.grantedScopes, hasTokens: sql<boolean>`${outlookCalendarConnectionTable.accessToken} is not null and ${outlookCalendarConnectionTable.refreshToken} is not null` }).from(outlookCalendarConnectionTable).where(eq(outlookCalendarConnectionTable.id, 1)).limit(1),
      db.select({ model: aiRequestAuditsTable.model, status: aiRequestAuditsTable.status, createdAt: aiRequestAuditsTable.createdAt }).from(aiRequestAuditsTable).where(gte(aiRequestAuditsTable.createdAt, cutoff)).orderBy(desc(aiRequestAuditsTable.createdAt)).limit(healthEvidenceLimit),
      db.select({ lastSyncedAt: settingsTable.googleCalendarLastSyncedAt }).from(settingsTable).where(eq(settingsTable.id, 1)).limit(1),
    ]);
    const company = connections.length === 1 ? connections[0] : null;
    const account = outlookConnections[0] ?? null;
    const [pollRows, mappingErrors, webhooks, outlookRows, reviews, genericExportErrors, jobCostExportErrors] = await Promise.all([
      company ? db.select({ action: auditEventsTable.action, createdAt: auditEventsTable.createdAt, errorCategory: sql<string | null>`${auditEventsTable.details}->>'errorCategory'` }).from(auditEventsTable).where(and(
        eq(auditEventsTable.entityType, "quickbooks_connection"), eq(auditEventsTable.entityId, company.id), inArray(auditEventsTable.action, ["quickbooks.poll_succeeded", "quickbooks.poll_failed"]),
        sql`${auditEventsTable.details}->>'realmId' = ${company.realmId}`, sql`${auditEventsTable.details}->>'environment' = ${company.environment}`, gte(auditEventsTable.createdAt, company.createdAt),
      )).orderBy(desc(auditEventsTable.createdAt)).limit(1) : [],
      company ? db.select({ id: quickbooksEntityMappingsTable.id }).from(quickbooksEntityMappingsTable).where(and(eq(quickbooksEntityMappingsTable.realmId, company.realmId), eq(quickbooksEntityMappingsTable.environment, company.environment), isNotNull(quickbooksEntityMappingsTable.lastError), ne(quickbooksEntityMappingsTable.lastError, ""), gte(quickbooksEntityMappingsTable.updatedAt, cutoff))).limit(healthEvidenceLimit) : [],
      company ? db.select({ status: quickbooksWebhookEventsTable.status, receivedAt: quickbooksWebhookEventsTable.receivedAt, processedAt: quickbooksWebhookEventsTable.processedAt, hasError: sql<boolean>`${quickbooksWebhookEventsTable.lastError} is not null` }).from(quickbooksWebhookEventsTable).where(and(eq(quickbooksWebhookEventsTable.realmId, company.realmId), gte(quickbooksWebhookEventsTable.receivedAt, company.createdAt))).orderBy(desc(quickbooksWebhookEventsTable.receivedAt)).limit(1) : [],
      account?.calendarId ? db.select({ lastSyncedAt: outlookBookingSyncTable.lastSyncedAt, externalCheckedAt: outlookBookingSyncTable.externalCheckedAt, hasError: sql<boolean>`${outlookBookingSyncTable.lastError} is not null`, updatedAt: outlookBookingSyncTable.updatedAt, pending: sql<boolean>`${crewBookingsTable.revision} > ${outlookBookingSyncTable.syncedRevision}` }).from(outlookBookingSyncTable).innerJoin(crewBookingsTable, eq(crewBookingsTable.id, outlookBookingSyncTable.bookingId)).where(and(eq(outlookBookingSyncTable.accountId, account.accountId), eq(outlookBookingSyncTable.calendarId, account.calendarId))).orderBy(desc(outlookBookingSyncTable.updatedAt)).limit(healthEvidenceLimit) : [],
      account?.calendarId ? db.select({ bookingId: outlookBookingReviewsTable.bookingId }).from(outlookBookingReviewsTable).innerJoin(outlookBookingSyncTable, eq(outlookBookingSyncTable.bookingId, outlookBookingReviewsTable.bookingId)).where(and(eq(outlookBookingSyncTable.accountId, account.accountId), eq(outlookBookingSyncTable.calendarId, account.calendarId), eq(outlookBookingReviewsTable.status, "pending"))).orderBy(desc(outlookBookingReviewsTable.detectedAt)).limit(healthEvidenceLimit) : [],
      // Only reserved, server-written attempt metadata can scope generic exports.
      // Ordinary invoice/legacy payloads have no equivalent reliable identity.
      company ? db.select({ id: quickbooksSyncJobsTable.id }).from(quickbooksSyncJobsTable).where(and(
        inArray(quickbooksSyncJobsTable.entityType, ["customer", "estimate"]), inArray(quickbooksSyncJobsTable.status, ["failed", "retry", "pending_approval"]), isNotNull(quickbooksSyncJobsTable.lastError), ne(quickbooksSyncJobsTable.lastError, ""),
        sql`${quickbooksSyncJobsTable.payload}->'quickBooksGenericExportAttempt'->>'connectionId' = ${company.id}`,
        sql`${quickbooksSyncJobsTable.payload}->'quickBooksGenericExportAttempt'->>'realmId' = ${company.realmId}`,
        sql`${quickbooksSyncJobsTable.payload}->'quickBooksGenericExportAttempt'->>'environment' = ${company.environment}`,
      )).limit(healthEvidenceLimit) : [],
      company ? db.select({ id: quickbooksSyncJobsTable.id }).from(quickbooksJobCostExportsTable).innerJoin(quickbooksSyncJobsTable, eq(quickbooksSyncJobsTable.id, quickbooksJobCostExportsTable.queueId)).where(and(
        eq(quickbooksJobCostExportsTable.connectionId, company.id), eq(quickbooksJobCostExportsTable.realmId, company.realmId), eq(quickbooksJobCostExportsTable.environment, company.environment),
        inArray(quickbooksSyncJobsTable.status, ["failed", "retry", "pending_approval"]), isNotNull(quickbooksSyncJobsTable.lastError), ne(quickbooksSyncJobsTable.lastError, ""),
      )).limit(healthEvidenceLimit) : [],
    ]);
    const qbo = quickBooksHealth({ connection: company, ambiguous: connections.length > 1, configured: Boolean(env.QUICKBOOKS_CLIENT_ID && env.QUICKBOOKS_CLIENT_SECRET && env.QUICKBOOKS_REDIRECT_URI && env.QUICKBOOKS_ENCRYPTION_KEY), demo: env.DEMO_MODE === "true", now, owner, poll: pollRows[0] ?? null, mappingErrors: mappingErrors.length, exportErrors: { generic: genericExportErrors.length, jobCost: jobCostExportErrors.length }, webhook: webhooks[0] ?? null });
    const outlook = outlookHealth({ connection: account ? { ...account, mailGranted: hasOutlookMailScope(account.grantedScopes) } : null, configured: Boolean(getOutlookConfig()), rows: outlookRows, reviewCount: reviews.length, now, owner });
    const email = emailDeliveryCapability(); const sms = smsDeliveryCapability(); const narration = getTutorialNarrationStatus();
    const outlookMail = Boolean(getOutlookConfig() && account?.status === "connected" && account.hasTokens && hasOutlookMailScope(account.grantedScopes));
    const aiLatest = aiRows.find(row => row.model === getOpenAIModel());
    const settingsAction = owner ? [{ label: "Review integration settings", href: "/settings" }] : [];
    const integrations: IntegrationHealthItem[] = [
      { key: "openai", name: "OpenAI Copilots", status: hasOpenAI() ? "Configured" : "Simulated", mode: hasOpenAI() ? "provider configured" : "deterministic fallback", detail: hasOpenAI() ? `Responses API model: ${getOpenAIModel()}. A configured key is not proof that the current credentials work.` : "Deterministic fallback is active; no real AI request is claimed.", observations: [{ label: "Latest current-model observation", value: aiLatest ? `${aiLatest.status}; historic requests are not tied to the current API key, so they do not verify it` : "No matching-model observation in the latest 50 requests from the last 30 days", at: healthDate(aiLatest?.createdAt) }], actions: settingsAction },
      { key: "tutorial_voice", name: "Tutorial Narration", status: narration.provider === "Unavailable" ? "Disconnected" : "Configured", mode: narration.provider, detail: `${narration.voice} · ${narration.model}. Provider configuration has not been tested by this page.`, observations: [{ label: "Narration verification", value: "Cached audio and configured keys do not prove current provider availability. Play a training step to verify its selected voice." }], actions: [{ label: "Open Training", href: "/work-guides" }] },
      qbo, outlook,
      { key: "calendar", name: "Google Calendar", status: env.REPLIT_CONNECTORS_HOSTNAME && (env.REPL_IDENTITY || env.WEB_REPL_RENEWAL) ? "Configured" : "Disconnected", mode: "optional connector", detail: "No current Google account check was made. Historical sync alone does not verify the selected account.", observations: [{ label: "Last recorded sync", value: googleRows[0]?.lastSyncedAt ? "Historical checkpoint; account scope is not stored" : "No sync checkpoint recorded", at: healthDate(googleRows[0]?.lastSyncedAt) }], actions: [{ label: "Open calendar", href: "/calendar" }] },
      { key: "measure_square", name: "Measure Square", status: env.MEASURE_SQUARE_API_KEY ? "Configured" : "Simulated", mode: env.MEASURE_SQUARE_API_KEY ? "provider configured" : "fixture imports", detail: env.MEASURE_SQUARE_API_KEY ? "The API key is configured. Its current access and synchronization have not been verified here." : "Fixture imports are available; no provider synchronization is claimed.", observations: [], actions: settingsAction },
      { key: "communications", name: "Email & SMS", status: email.mode === "capture" && sms.mode === "capture" ? "Simulated" : (email.configured || outlookMail || Boolean(sms.provider)) ? "Configured" : "Disconnected", mode: `Email: ${email.mode}; SMS: ${sms.mode}`, detail: `${email.mode === "capture" ? "Email stays in the Demo Outbox." : `Email ${email.mode === "allowlist" ? "is limited to approved recipients" : "external delivery is enabled"}.`} ${sms.detail}`, observations: [{ label: "Email providers", value: [email.configured && "Resend configured", outlookMail && "Outlook mailbox authorized"].filter(Boolean).join("; ") || "No delivery provider configured" }, { label: "Delivery verification", value: "Provider configuration and queued/captured messages do not prove external delivery." }], actions: [{ label: "Review captured messages", href: "/demo-outbox" }, ...settingsAction] },
    ];
    const report: IntegrationHealthReport = { generatedAt: new Date(now).toISOString(), evidenceNote: "Stored observations only. Refresh reads this workspace's saved metadata; it does not contact providers. Verified means a successful scoped observation within 24 hours, not full integration acceptance. Outlook summaries cover at most the latest 50 linked records.", controls: { workspaceDemo: env.DEMO_MODE === "true", emailMode: email.mode, smsMode: sms.mode, quickbooksMode: qbo.mode, outlookMode: outlook.mode }, integrations };
    res.json(report);
  } catch {
    req.log.error({ diagnostic: "http_request_failed" }, "Integration health metadata could not be loaded");
    res.status(503).json({ error: "Integration status could not be loaded. Retry to read the latest saved observations; no provider action was performed." });
  }
});
export default router;
