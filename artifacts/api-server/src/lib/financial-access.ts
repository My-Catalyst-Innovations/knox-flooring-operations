import type { Request } from "express";
import { db, jobsTable, salespeopleTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { salesPerformanceScope } from "./sales-performance-scope";
import { DomainError } from "./operations-rules";

export type FinancialScope = { role: string; salespersonId: string | null };
const requestScopes = new WeakMap<Request, Promise<FinancialScope>>();

/** Resolve once per authenticated request, using the current workspace database. */
export function financialScope(req: Request): Promise<FinancialScope> {
  let scope = requestScopes.get(req);
  if (!scope) {
    scope = (async () => {
      const role = req.auth?.role ?? "unauthenticated";
      if (role !== "sales") return { role, salespersonId: null };
      const reps = await db.select({ id: salespeopleTable.id, email: salespeopleTable.email }).from(salespeopleTable);
      const assigned = salesPerformanceScope(req.auth!, reps);
      return { role, salespersonId: assigned.scope === "assigned" ? assigned.salespeople[0].id : null };
    })();
    requestScopes.set(req, scope);
  }
  return scope;
}

export function canReadInternalFinancials(scope: FinancialScope, record: { salespersonId?: unknown }) {
  return scope.role === "owner" || (scope.role === "sales" && scope.salespersonId !== null && record.salespersonId === scope.salespersonId);
}

export const privateJobFinancialFields = [
  "laborEstimate", "materialEstimate", "estGrossProfit", "grossMarginPct",
  "actualRevenue", "actualLaborCost", "actualMaterialCost", "actualAddOnCost",
  "trackedMaterialCost", "trackedLaborCost", "trackedExpenseCost",
] as const;
const operationalJobFields = [
  "id", "customerId", "siteId", "soldAt", "completedAt", "eventDateSource", "completionChecklist", "revision",
  "jobNumber", "customerName", "phone", "email", "address", "city", "flooringType", "rooms", "scopeOfWork",
  "squareFootage", "crewAssigned", "salespersonId", "estStartDate", "estCompletionDate", "committedCompletionDate",
  "committedCompletionRecordedAt", "materialStatus", "estLaborHours", "estRevenue", "notes", "priorityLevel",
  "riskLevel", "status", "stageHistory", "shareToken", "createdAt", "updatedAt", "unpricedLaborCount",
] as const;
const operationalProposalFields = [
  "id", "customerId", "siteId", "revision", "jobId", "customerName", "projectLocation", "flooringType", "roomList",
  "lineItems", "salespersonId", "totalSqFt", "scopeOfWork", "estimatedPrice", "expectedTimeline", "materialAssumptions",
  "exclusions", "warrantyNote", "depositType", "depositValue", "paymentTerms", "status", "shareToken", "sentAt",
  "viewedAt", "acceptedAt", "declinedAt", "signature", "convertedJobId", "convertedInvoiceId", "createdAt",
] as const;
const object = (value: unknown): Record<string, unknown> | null => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const pick = (value: Record<string, unknown>, keys: readonly string[]) => Object.fromEntries(keys.filter(key => key in value).map(key => [key, value[key]]));

function restrictedSnapshot(snapshot: unknown) {
  // Keeping a non-null marker preserves snapshot/accepted document locks. Do not
  // send inputs, lines, summaries or future keys that can contain internal costs.
  return snapshot == null ? null : { financialAccess: "restricted" };
}
function safeCutover(value: unknown, includeForecast: boolean) {
  const cutover = object(value);
  if (!cutover) return null;
  const source = object(cutover.source) ?? {};
  return {
    ...pick(cutover, ["revision", "operational", "actualProfitReportsEligible", "commissionReportsEligible", "blockedActions"]),
    source: { ...pick(source, ["recordId", "batchId", "sourceSystem", "sourceId", "sourceJobNumber", "sourceStatus", "sourceCreatedAt", "sourceStageAt", "soldAt"]), sourceDownloadUrl: "" },
    financial: includeForecast ? cutover.financial : { status: "unknown", current: false, fullJobRevenueCents: null, fullJobLaborForecastCents: null, fullJobMaterialForecastCents: null, fullJobOtherForecastCents: null, evidenceDocumentIds: [], note: null },
    billing: { status: "unknown", current: false, ceilingCents: null, consumedCents: null, remainingCents: null, evidenceDocumentIds: [], note: null },
    forecastReportsEligible: includeForecast && cutover.forecastReportsEligible === true,
    financialAccess: includeForecast ? "assigned" : "restricted",
  };
}

export function presentJobFinancials(job: Record<string, any>, scope: FinancialScope): Record<string, any> {
  const allowed = canReadInternalFinancials(scope, job);
  if (scope.role === "owner") return { ...job, financialAccess: "full" };
  if (allowed) return { ...job, financialAccess: "full", ...(job.migrationCutover ? { migrationCutover: safeCutover(job.migrationCutover, true) } : {}) };
  return {
    ...pick(job, operationalJobFields),
    rooms: Array.isArray(job.rooms) ? job.rooms.map((room: unknown) => pick(object(room) ?? {}, ["id", "name", "length", "width", "scope"])) : [],
    stageHistory: Array.isArray(job.stageHistory) ? job.stageHistory.map((event: unknown) => pick(object(event) ?? {}, ["stage", "at"])) : [],
    ...Object.fromEntries(privateJobFinancialFields.map(key => [key, null])),
    estimateSnapshot: restrictedSnapshot(job.estimateSnapshot),
    ...(job.migrationCutover ? { migrationCutover: safeCutover(job.migrationCutover, false) } : {}),
    financialAccess: "restricted",
  };
}

export function presentProposalFinancials(proposal: Record<string, any>, scope: FinancialScope): Record<string, any> {
  if (canReadInternalFinancials(scope, proposal)) return { ...proposal, financialAccess: "full" };
  return {
    ...pick(proposal, operationalProposalFields),
    roomList: Array.isArray(proposal.roomList) ? proposal.roomList.map((room: unknown) => pick(object(room) ?? {}, ["id", "name", "length", "width", "scope"])) : [],
    // Nested JSON is allowlisted, too; product cost extensions are not quote prices.
    lineItems: Array.isArray(proposal.lineItems) ? proposal.lineItems.map((line: unknown) => pick(object(line) ?? {}, ["id", "productId", "name", "category", "sku", "unit", "quantity", "unitPrice", "lineTotal"])) : [],
    estimateSnapshot: restrictedSnapshot(proposal.estimateSnapshot),
    financialAccess: "restricted",
  };
}

export function presentConversionInvoice(invoice: Record<string, any>, scope: FinancialScope) {
  return scope.role === "owner" ? invoice : { id: invoice.id, financialAccess: "restricted" };
}

/** Reassigning a record is a financial access grant, not a preview filter. */
export function assertFinancialAssignmentChange(scope: FinancialScope, current: { salespersonId?: unknown }, updates: Record<string, unknown>) {
  if (scope.role !== "owner" && "salespersonId" in updates && (updates.salespersonId ?? null) !== (current.salespersonId ?? null)) {
    throw new DomainError(403, "Only the owner can change an existing sales assignment.");
  }
}
export function assertJobFinancialEdit(scope: FinancialScope, current: { salespersonId?: unknown }, updates: Record<string, unknown>) {
  assertFinancialAssignmentChange(scope, current, updates);
  if (!canReadInternalFinancials(scope, current) && [...privateJobFinancialFields, "estimateSnapshot"].some(key => key in updates)) {
    throw new DomainError(403, "Internal job costs and margins are restricted. Save operational details without financial fields.");
  }
}

export async function jobFinancialAccess(req: Request, jobId: string) {
  const scope = await financialScope(req);
  if (scope.role !== "sales") return { scope, allowed: scope.role === "owner" };
  const [job] = await db.select({ salespersonId: jobsTable.salespersonId }).from(jobsTable).where(eq(jobsTable.id, jobId));
  return { scope, allowed: Boolean(job && canReadInternalFinancials(scope, job)) };
}
export function presentLaborFinancials(entry: Record<string, any>, allowed: boolean) {
  return allowed ? { ...entry, financialAccess: "full" } : {
    ...pick(entry, ["id", "jobId", "crewId", "bookingId", "callbackId", "date", "crew", "hours", "notes", "revision", "createdAt"]),
    financialAccess: "restricted",
  };
}
export function presentMaterialFinancials(entry: Record<string, any>, allowed: boolean) {
  return allowed ? { ...entry, financialAccess: "full" } : {
    ...pick(entry, ["id", "jobId", "productId", "movementId", "callbackId", "material", "quantity", "notes", "createdAt"]),
    cost: null, financialAccess: "restricted",
  };
}
