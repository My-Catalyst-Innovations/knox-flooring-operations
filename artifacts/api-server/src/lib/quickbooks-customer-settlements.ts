import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import { auditEventsTable, db, invoicesTable, jobsTable, quickbooksConnectionsTable as connections, quickbooksEntityMappingsTable as mappings, quickbooksRefundReviewsTable as reviews, quickbooksSettlementSourcesTable as sources, quickbooksSettlementVersionsTable as versions } from "@workspace/db";
import { getConnection, qboQuery, qboRequest } from "./quickbooks";
import { audit } from "./auth";
import { cutoverHash } from "./cutover-hash";
import { invoiceEditVersion } from "./invoice-edit-version";
import { DomainError } from "./operations-rules";
import { invoiceRefundSourceWarning, quickBooksCurrencyCents, quickBooksSingleCurrency, quickBooksStoredCurrencyCents, quickBooksTransactionId } from "./quickbooks-payment-evidence";
import { assertRefundCapacity, latestRefundReviews, settlementFingerprint, settlementProjection, type SettlementEntity, type SettlementProjection } from "./quickbooks-refund-evidence";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type SettlementCompany = NonNullable<Awaited<ReturnType<typeof getConnection>>>;
type Source = typeof sources.$inferSelect;
type Version = typeof versions.$inferSelect;
type Review = typeof reviews.$inferSelect;
export const refundAttributionNotice = "This is a reviewed association inside Works. QuickBooks has not linked this refund to the invoice. The amount due comes from the QuickBooks invoice; this does not issue money or prove bank clearance.";
const missing = () => new DomainError(404, "This accounting source is unavailable in this company.");
const scope = (company: Pick<SettlementCompany, "realmId" | "environment">) => and(eq(sources.realmId, company.realmId), eq(sources.environment, company.environment));
async function currentCompany(connected = false) { const company = await getConnection(); if (!company || connected && company.status !== "connected") throw new DomainError(409, "Reconnect the intended QuickBooks company before refreshing or reviewing its accounting sources."); return company; }
async function lockCompany(tx: Tx, expected: SettlementCompany) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(1959031411)`);
  const [current] = await tx.select().from(connections).where(eq(connections.id, expected.id));
  if (!current || current.status !== "connected" || current.realmId !== expected.realmId || current.environment !== expected.environment) throw new DomainError(409, "The QuickBooks company changed. Saved financial evidence was retained; refresh this company before retrying.");
}
async function sourceRows(writer: Tx | typeof db, id: string, company?: Pick<SettlementCompany, "realmId" | "environment">) {
  const [row] = await writer.select({ source: sources, version: versions }).from(sources).innerJoin(versions, and(eq(versions.id, sources.currentVersionId), eq(versions.sourceId, sources.id)))
    .where(and(eq(sources.id, id), company ? scope(company) : undefined)).limit(1);
  if (!row) throw missing(); return row;
}
async function sourceReviews(writer: Tx | typeof db, ids: string[]) {
  if (!ids.length) return [];
  const rows = await writer.select().from(reviews).where(inArray(reviews.sourceId, ids)).orderBy(desc(reviews.sourceRevision)).limit(5001);
  if (rows.length > 5000) throw new DomainError(409, "This accounting history exceeds the current review page. Narrow the source selection before continuing.");
  return rows;
}
function view(source: Source, version: Version, decisions: Review[]) {
  const latest = latestRefundReviews(decisions), allocatedCents = latest.filter(row => row.decision === "associate").reduce((sum, row) => sum + row.amountCents, 0);
  return { id: source.id, environment: source.environment, realmId: source.realmId, entityType: source.entityType, providerId: source.providerId, revision: source.revision,
    version: { id: version.id, fingerprint: version.fingerprint, syncToken: version.syncToken, customerId: version.customerId, currency: version.currency, totalCents: version.totalCents,
      transactionDate: version.transactionDate, reference: version.reference, status: version.status, observedAt: version.observedAt, sourceModifiedAt: version.sourceModifiedAt, financialEvidence: version.financialEvidence },
    allocatedCents, unallocatedCents: source.entityType === "RefundReceipt" && version.status === "recorded" ? Math.max(0, version.totalCents - allocatedCents) : null,
    reviewRequired: latest.some(row => row.decision === "associate" && (row.sourceVersionId !== version.id || version.status !== "recorded")), notice: refundAttributionNotice };
}
export async function listCustomerSettlements(input: { limit: number; offset: number; realmId?: string; environment?: string }) {
  const connection = await getConnection();
  const selected = input.realmId && input.environment ? { realmId: input.realmId, environment: input.environment } : connection;
  if (!selected) return { connection: null, rows: [], hasMore: false, coverageSince: null };
  const rows = await db.select({ source: sources, version: versions }).from(sources).innerJoin(versions, and(eq(versions.id, sources.currentVersionId), eq(versions.sourceId, sources.id)))
    .where(scope(selected)).orderBy(desc(sources.updatedAt), asc(sources.id)).limit(input.limit + 1).offset(input.offset);
  const page = rows.slice(0, input.limit), decisions = await sourceReviews(db, page.map(row => row.source.id));
  return { connection: connection ? { id: connection.id, realmId: connection.realmId, environment: connection.environment, connected: connection.status === "connected" } : null,
    rows: page.map(row => view(row.source, row.version, decisions.filter(item => item.sourceId === row.source.id))), hasMore: rows.length > input.limit,
    coverageSince: connection?.lastSettlementCdcAt ?? null, coverageNotice: "Recent-change import is bounded. An older source can be imported by its exact QuickBooks ID; this is not an all-history completeness claim." };
}
export async function readCustomerSettlement(id: string, invoiceSearch = "") {
  const row = await sourceRows(db, id), decisions = await sourceReviews(db, [id]);
  const history = await db.select().from(versions).where(eq(versions.sourceId, id)).orderBy(desc(versions.observedAt), desc(versions.id)).limit(101);
  const choices = row.version.customerId ? await db.select({ invoice: invoicesTable }).from(invoicesTable).innerJoin(mappings,
    and(eq(mappings.entityType, "customer"), eq(mappings.localId, invoicesTable.jobId), eq(mappings.status, "linked"), eq(mappings.realmId, row.source.realmId), eq(mappings.environment, row.source.environment), eq(mappings.quickbooksId, row.version.customerId)))
    .where(invoiceSearch ? or(ilike(invoicesTable.invoiceNumber, `%${invoiceSearch.replace(/[\\%_]/g, "\\$&")}%`), ilike(invoicesTable.jobNumber, `%${invoiceSearch.replace(/[\\%_]/g, "\\$&")}%`)) : undefined)
    .orderBy(desc(invoicesTable.createdAt), asc(invoicesTable.id)).limit(101) : [];
  const retainedIds = latestRefundReviews(decisions).filter(item => item.decision === "associate").map(item => item.invoiceId);
  const retained = retainedIds.length ? await db.select().from(invoicesTable).where(and(inArray(invoicesTable.id, retainedIds), invoiceSearch ? or(ilike(invoicesTable.invoiceNumber, `%${invoiceSearch.replace(/[\\%_]/g, "\\$&")}%`), ilike(invoicesTable.jobNumber, `%${invoiceSearch.replace(/[\\%_]/g, "\\$&")}%`)) : undefined)).orderBy(desc(invoicesTable.createdAt), asc(invoicesTable.id)).limit(101) : [];
  const byId = new Map(retained.map(invoice => [invoice.id, { invoice, previouslyAssociated: true }]));
  for (const choice of choices) if (!byId.has(choice.invoice.id)) byId.set(choice.invoice.id, { ...choice, previouslyAssociated: false });
  const available = [...byId.values()];
  return { ...view(row.source, row.version, decisions), versions: history.slice(0, 100), versionsHasMore: history.length > 100,
    reviews: decisions, invoiceChoicesHasMore: available.length > 100, invoiceChoices: available.slice(0, 100).map(({ invoice, previouslyAssociated }) => ({ id: invoice.id, invoiceNumber: invoice.invoiceNumber, jobNumber: invoice.jobNumber, customerName: invoice.customerName, balanceAmount: invoice.balanceAmount, previouslyAssociated })) };
}
async function readProjection(type: SettlementEntity, id: string, company: SettlementCompany): Promise<SettlementProjection> {
  try {
  const response = await qboRequest(`/${type.toLowerCase()}/${id}`, {}, company.id), value = response[type];
  let singleCurrency: string | null = null;
  let currencyProof: { multiCurrencyEnabled: false; homeCurrency: string | null; customerCurrency: string | null } | undefined;
  if (!value?.CurrencyRef?.value) {
    const preferences = (await qboRequest("/preferences", {}, company.id)).Preferences;
    const customerId = value?.CustomerRef?.value;
    let currency: string | undefined;
    if (quickBooksTransactionId.safeParse(customerId).success) {
      const customer = (await qboRequest(`/customer/${customerId}`, {}, company.id)).Customer;
      if (customer?.Id !== customerId) throw new DomainError(409, "QuickBooks returned a different customer. No refund association was changed.");
      currency = customer.CurrencyRef?.value;
    }
    singleCurrency = quickBooksSingleCurrency(preferences, currency);
    if (singleCurrency) currencyProof = { multiCurrencyEnabled: false, homeCurrency: preferences.CurrencyPrefs.HomeCurrency?.value ?? null, customerCurrency: currency ?? null };
  }
  return settlementProjection(type, id, value, singleCurrency, currencyProof);
  } catch (error) { if (error instanceof DomainError) throw error; throw new DomainError(409, "The current QuickBooks refund or credit could not be verified. Saved evidence was retained; refresh the connection and retry this read."); }
}
export async function importCustomerSettlement(type: SettlementEntity, id: string, company: SettlementCompany, input: { deleted?: boolean; observation?: string; actorId?: string } = {}) {
  let projection: SettlementProjection | null = null;
  if (input.deleted) {
    // A delayed signed delete is not allowed to erase a record that still exists.
    const result = await qboQuery(`select * from ${type} where Id = '${id}'`, company.id);
    if (!result?.QueryResponse || typeof result.QueryResponse !== "object" || Array.isArray(result.QueryResponse)) throw new DomainError(409, "QuickBooks did not return a deletion lookup. The saved source was retained.");
    const found = result?.QueryResponse?.[type] ?? [];
    if (!Array.isArray(found) || found.length > 1) throw new DomainError(409, "QuickBooks did not confirm this deletion. Retain the saved source and review it again.");
    if (found.length) projection = await readProjection(type, id, company);
  } else projection = await readProjection(type, id, company);
  return db.transaction(async tx => {
    await lockCompany(tx, company);
    const [prior] = await tx.select().from(sources).where(and(scope(company), eq(sources.entityType, type), eq(sources.providerId, id))).limit(1);
    const decisions = prior ? await sourceReviews(tx, [prior.id]) : [];
    // Same order as ordinary invoice edits. No provider I/O occurs under these locks.
    const invoiceIds = [...new Set(decisions.map(row => row.invoiceId))].sort();
    const affected = invoiceIds.length ? await tx.select().from(invoicesTable).where(inArray(invoicesTable.id, invoiceIds)) : [];
    for (const jobId of [...new Set(affected.map(row => row.jobId))].sort()) await tx.select({ id: jobsTable.id }).from(jobsTable).where(eq(jobsTable.id, jobId)).for("update");
    for (const invoiceId of invoiceIds) await tx.select({ id: invoicesTable.id }).from(invoicesTable).where(eq(invoicesTable.id, invoiceId)).for("update");
    const now = new Date().toISOString();
    const [source] = prior ? await tx.select().from(sources).where(eq(sources.id, prior.id)).for("update") : await tx.insert(sources).values({ id: randomUUID(), realmId: company.realmId, environment: company.environment, entityType: type, providerId: id, createdAt: now, updatedAt: now }).returning();
    const previous = source.currentVersionId ? (await tx.select().from(versions).where(and(eq(versions.id, source.currentVersionId), eq(versions.sourceId, source.id))).limit(1))[0] : null;
    if (previous?.status === "deleted" && projection) return view(source, previous, decisions);
    if (projection && previous?.syncToken && BigInt(projection.syncToken!) < BigInt(previous.syncToken)) return view(source, previous, decisions);
    const observed = projection ?? { ...(previous?.financialEvidence as SettlementProjection | undefined ?? { entityType: type, providerId: id, syncToken: null, sourceModifiedAt: null, customerId: null, currency: null, totalCents: 0, transactionDate: null, reference: "", accountId: null, remainingCreditCents: null, lines: [], currencyEvidence: { basis: "unverified" as const } }), status: "deleted" as const };
    const fingerprint = settlementFingerprint(observed);
    if (previous?.fingerprint === fingerprint) return view(source, previous, decisions);
    if (projection && previous?.syncToken === projection.syncToken) {
      const priorFinancial = previous.financialEvidence as SettlementProjection;
      const stable = (value: SettlementProjection) => ({ customerId: value.customerId, totalCents: value.totalCents, transactionDate: value.transactionDate, reference: value.reference, accountId: value.accountId, remainingCreditCents: value.remainingCreditCents, lines: value.lines, sourceModifiedAt: value.sourceModifiedAt });
      if (cutoverHash(stable(priorFinancial)) !== cutoverHash(stable(projection)) || priorFinancial.currency && priorFinancial.currency !== projection.currency)
        throw new DomainError(409, "QuickBooks returned different financial evidence with the same source version. The previous confirmed source was retained for review.");
      if (priorFinancial.currency === projection.currency && priorFinancial.status === projection.status) return view(source, previous, decisions);
    }
    const [version] = await tx.insert(versions).values({ id: randomUUID(), sourceId: source.id, fingerprint, syncToken: observed.syncToken, sourceModifiedAt: observed.sourceModifiedAt,
      connectionId: company.id, customerId: observed.customerId, currency: observed.currency, totalCents: observed.totalCents, transactionDate: observed.transactionDate, reference: observed.reference,
      status: observed.status, financialEvidence: observed, observedAt: now, observation: input.observation ?? "exact_source_read" }).returning();
    const [updated] = await tx.update(sources).set({ currentVersionId: version.id, revision: source.revision + 1, updatedAt: now }).where(eq(sources.id, source.id)).returning();
    for (const invoiceId of new Set(latestRefundReviews(decisions).filter(row => row.decision === "associate").map(row => row.invoiceId))) {
      await tx.update(mappings).set({ lastError: invoiceRefundSourceWarning, updatedAt: now }).where(and(eq(mappings.entityType, "invoice"), eq(mappings.localId, invoiceId), eq(mappings.realmId, company.realmId), eq(mappings.environment, company.environment)));
    }
    await audit("quickbooks.customer_settlement_observed", { userId: input.actorId, entityType: "quickbooks_settlement", entityId: source.id, details: { realmId: company.realmId, environment: company.environment, entityType: type, providerId: id, beforeVersionId: previous?.id ?? null, versionId: version.id, fingerprint, status: version.status } }, tx);
    return view(updated, version, decisions);
  });
}
export async function managedInvoiceRefundState(writer: Tx | typeof db, invoiceId: string, company: Pick<SettlementCompany, "realmId" | "environment">) {
  const rows = await writer.select({ review: reviews, versionId: sources.currentVersionId, status: versions.status }).from(reviews).innerJoin(sources, and(eq(sources.id, reviews.sourceId), scope(company)))
    .innerJoin(versions, and(eq(versions.id, sources.currentVersionId), eq(versions.sourceId, sources.id))).where(eq(reviews.invoiceId, invoiceId)).limit(5001);
  if (rows.length > 5000) throw new DomainError(409, "This invoice refund history needs a narrower accounting review.");
  const latest = latestRefundReviews(rows.map(row => row.review));
  return { managed: latest.length > 0, amountCents: latest.filter(row => row.decision === "associate").reduce((sum, row) => sum + row.amountCents, 0),
    reviewRequired: latest.some(row => row.decision === "associate" && rows.some(found => found.review.id === row.id && (found.versionId !== row.sourceVersionId || found.status !== "recorded"))) };
}
export type RefundReviewInput = { connectionId: string; invoiceId: string; amountCents: number; decision: "associate" | "revoke"; reason: string; requestKey: string };
async function invoiceEvidence(writer: Tx | typeof db, invoiceId: string, company: SettlementCompany) {
  const [invoice] = await writer.select().from(invoicesTable).where(eq(invoicesTable.id, invoiceId)).limit(1); if (!invoice) throw missing();
  const [link] = await writer.select().from(mappings).where(and(eq(mappings.entityType, "invoice"), eq(mappings.localId, invoiceId), eq(mappings.status, "linked"), eq(mappings.realmId, company.realmId), eq(mappings.environment, company.environment))).limit(1);
  const [customer] = await writer.select().from(mappings).where(and(eq(mappings.entityType, "customer"), eq(mappings.localId, invoice.jobId), eq(mappings.status, "linked"), eq(mappings.realmId, company.realmId), eq(mappings.environment, company.environment))).limit(1);
  if (!link || !customer) throw new DomainError(409, "Review this invoice and customer link in the intended QuickBooks company first.");
  return { invoice, link, customer };
}
export async function previewRefundReview(id: string, input: RefundReviewInput) {
  const company = await currentCompany(true); if (input.connectionId !== company.id) throw new DomainError(409, "The connected company changed. Refresh before reviewing this source.");
  const original = await sourceRows(db, id, company);
  if (original.source.entityType !== "RefundReceipt") throw new DomainError(409, "A credit memo is not cash returned. Review its application through the native payment source.");
  if (original.version.status !== "deleted") await importCustomerSettlement("RefundReceipt", original.source.providerId, company, { observation: "owner_review_refresh" });
  const before = await invoiceEvidence(db, input.invoiceId, company);
  // The existing importer verifies all Payment/CreditMemo amounts before its projection.
  const { importInvoice } = await import("./quickbooks-worker");
  let imported: Awaited<ReturnType<typeof importInvoice>>;
  try { imported = await importInvoice(before.link.quickbooksId, company); }
  catch { throw new DomainError(409, "The invoice changed or could not be verified during this review. Your saved amounts were retained; refresh the source and review again."); }
  if (!imported?.verified) throw new DomainError(409, "This invoice still needs source reconciliation. Review its accounting history before associating a refund.");
  const row = await sourceRows(db, id, company), local = await invoiceEvidence(db, input.invoiceId, company);
  const decisions = latestRefundReviews(await sourceReviews(db, [id]));
  const existing = decisions.find(item => item.invoiceId === input.invoiceId && item.decision === "associate");
  if (input.decision === "revoke" && !existing) throw new DomainError(409, "There is no saved refund association to remove for this invoice.");
  const sourceParty = input.decision === "revoke" ? (await db.select().from(versions).where(and(eq(versions.id, existing!.sourceVersionId), eq(versions.sourceId, id))).limit(1))[0] : row.version;
  const remote = (await qboRequest(`/invoice/${local.link.quickbooksId}`, {}, company.id)).Invoice;
  const sourceBalanceCents = quickBooksCurrencyCents(remote?.Balance);
  if (!sourceParty || remote?.Id !== local.link.quickbooksId || imported.remoteFingerprint !== cutoverHash(remote) || !quickBooksTransactionId.safeParse(remote.SyncToken).success || quickBooksCurrencyCents(remote.TotalAmt) !== quickBooksStoredCurrencyCents(local.invoice.total) || quickBooksCurrencyCents(remote.Deposit ?? 0) !== quickBooksStoredCurrencyCents(local.invoice.depositAmount) || imported.cashCents !== quickBooksStoredCurrencyCents(local.invoice.paidAmount) || imported.creditCents !== quickBooksStoredCurrencyCents(local.invoice.creditedAmount) || remote.CustomerRef?.value !== local.customer.quickbooksId || sourceBalanceCents === null || remote.CurrencyRef?.value !== "USD" || sourceParty.currency !== "USD" || sourceParty.customerId !== local.customer.quickbooksId)
    throw new DomainError(409, "The invoice, refund customer or exact currency could not be verified together. Leave this source unallocated.");
  if (sourceBalanceCents !== quickBooksStoredCurrencyCents(local.invoice.balanceAmount)) throw new DomainError(409, "The current invoice balance still needs source reconciliation. Review its accounting warning before associating a refund.");
  const owned = await managedInvoiceRefundState(db, input.invoiceId, company);
  if (local.link.lastError && !(owned.reviewRequired && local.link.lastError === invoiceRefundSourceWarning)) throw new DomainError(409, "This invoice still has an unresolved accounting warning. Reconcile its cash, credits and source terms before reviewing a refund association.");
  if (["Refunded", "Credited", "Voided"].includes(local.invoice.status) || local.invoice.refundedAmount > 0 && (!owned.managed || owned.amountCents !== quickBooksStoredCurrencyCents(local.invoice.refundedAmount))) throw new DomainError(409, "This invoice has a legacy manual settlement. Keep that history and review it separately before adding a provider refund association.");
  if (input.decision === "associate" && row.version.status !== "recorded") throw new DomainError(409, "Only a current recorded refund with confirmed customer and currency can be associated. Its prior history remains available.");
  const otherSourceCents = decisions.filter(item => item.invoiceId !== input.invoiceId && item.decision === "associate").reduce((sum, item) => sum + item.amountCents, 0);
  const otherInvoiceCents = owned.amountCents - (existing?.amountCents ?? 0);
  const invoiceGrossCashCents = (quickBooksStoredCurrencyCents(local.invoice.depositAmount) ?? NaN) + (quickBooksStoredCurrencyCents(local.invoice.paidAmount) ?? NaN);
  assertRefundCapacity({ sourceTotalCents: row.version.totalCents, invoiceGrossCashCents, amountCents: input.amountCents, otherSourceCents, otherInvoiceCents, decision: input.decision });
  const payload = { sourceId: id, sourceVersionId: row.version.id, sourceRevision: row.source.revision, realmId: company.realmId, environment: company.environment,
    ...input, invoiceEditVersion: invoiceEditVersion(local.invoice), invoiceProviderId: local.link.quickbooksId, customerId: local.customer.quickbooksId, invoiceMappingId: local.link.id, customerMappingId: local.customer.id,
    nativeInvoiceSyncToken: String(remote.SyncToken), settlementEvidenceFingerprint: imported.evidenceFingerprint, sourceBalanceCents, invoiceGrossCashCents, creditedCents: quickBooksStoredCurrencyCents(local.invoice.creditedAmount), previousRefundCents: owned.amountCents,
    invoiceTotalCents: quickBooksStoredCurrencyCents(local.invoice.total)!, depositCents: quickBooksStoredCurrencyCents(local.invoice.depositAmount)!, cashReceivedCents: quickBooksStoredCurrencyCents(local.invoice.paidAmount)!,
    nextRefundCents: otherInvoiceCents + input.amountCents, notice: refundAttributionNotice };
  return { ...payload, fingerprint: cutoverHash(payload), source: view(row.source, row.version, decisions), invoiceNumber: local.invoice.invoiceNumber };
}
export async function saveRefundReview(id: string, input: RefundReviewInput & { fingerprint: string }, actorId: string) {
  const company = await currentCompany(true);
  const body = { ...input }; delete (body as Partial<typeof input>).fingerprint;
  const requestFingerprint = cutoverHash({ sourceId: id, ...input });
  const [receipt] = await db.select().from(reviews).where(eq(reviews.requestKey, input.requestKey)).limit(1);
  if (receipt) {
    const row = await sourceRows(db, id, company);
    if (receipt.sourceId !== id || receipt.requestFingerprint !== requestFingerprint) throw new DomainError(409, "This request key already belongs to a different refund review.");
    const latest = latestRefundReviews(await sourceReviews(db, [id])).find(item => item.invoiceId === receipt.invoiceId);
    return { ...receipt, replayed: true, currentlyEffective: latest?.id === receipt.id && (receipt.decision === "revoke" || row.version.id === receipt.sourceVersionId && row.version.status === "recorded"), notice: refundAttributionNotice };
  }
  const preview = await previewRefundReview(id, body);
  if (preview.fingerprint !== input.fingerprint) throw new DomainError(409, "The source, invoice or review capacity changed. Your draft was retained; refresh the review before saving.");
  return db.transaction(async tx => {
    await lockCompany(tx, company);
    const [saved] = await tx.select().from(reviews).where(eq(reviews.requestKey, input.requestKey)).limit(1);
    if (saved) { if (saved.sourceId !== id || saved.requestFingerprint !== requestFingerprint) throw new DomainError(409, "This request key already belongs to a different refund review."); const row = await sourceRows(tx, id, company), latest = latestRefundReviews(await sourceReviews(tx, [id])).find(item => item.invoiceId === saved.invoiceId); return { ...saved, replayed: true, currentlyEffective: latest?.id === saved.id && (saved.decision === "revoke" || row.version.id === saved.sourceVersionId && row.version.status === "recorded"), notice: refundAttributionNotice }; }
    const current = await invoiceEvidence(tx, input.invoiceId, company);
    await tx.select({ id: jobsTable.id }).from(jobsTable).where(eq(jobsTable.id, current.invoice.jobId)).for("update");
    const [invoice] = await tx.select().from(invoicesTable).where(eq(invoicesTable.id, input.invoiceId)).for("update");
    const locked = await invoiceEvidence(tx, input.invoiceId, company);
    const [head] = await tx.select().from(sources).where(and(eq(sources.id, id), scope(company))).for("update");
    if (!head || !invoice || head.currentVersionId !== preview.sourceVersionId || head.revision !== preview.sourceRevision || invoiceEditVersion(invoice) !== preview.invoiceEditVersion || locked.link.id !== preview.invoiceMappingId || locked.customer.id !== preview.customerMappingId || locked.link.quickbooksId !== preview.invoiceProviderId || locked.customer.quickbooksId !== preview.customerId)
      throw new DomainError(409, "This invoice, customer link or refund changed while saving. Refresh the review; no financial values were overwritten.");
    const revision = head.revision + 1, now = new Date().toISOString();
    const [review] = await tx.insert(reviews).values({ id: randomUUID(), sourceId: id, sourceVersionId: preview.sourceVersionId, sourceRevision: revision, invoiceId: invoice.id,
      invoiceEditVersion: preview.invoiceEditVersion, amountCents: input.amountCents, decision: input.decision, reason: input.reason, reviewedBy: actorId, reviewedAt: now, requestKey: input.requestKey,
      requestFingerprint, reviewEvidence: preview }).returning();
    await tx.update(sources).set({ revision, updatedAt: now }).where(eq(sources.id, id));
    await tx.update(invoicesTable).set({ refundedAmount: preview.nextRefundCents / 100, balanceAmount: preview.sourceBalanceCents / 100, updatedAt: now }).where(eq(invoicesTable.id, invoice.id));
    const owned = await managedInvoiceRefundState(tx, invoice.id, company);
    await tx.update(mappings).set({ lastError: owned.reviewRequired ? invoiceRefundSourceWarning : null, lastSyncedAt: now, syncToken: preview.nativeInvoiceSyncToken, updatedAt: now }).where(eq(mappings.id, locked.link.id));
    await audit("quickbooks.refund_association_reviewed", { userId: actorId, entityType: "invoice", entityId: invoice.id, details: { sourceId: id, sourceVersionId: preview.sourceVersionId, realmId: company.realmId, environment: company.environment, reviewId: review.id, amountCents: input.amountCents, decision: input.decision, nativeInvoiceBalanceCents: preview.sourceBalanceCents, localAttributionOnly: true } }, tx);
    return { ...review, replayed: false, currentlyEffective: true, notice: refundAttributionNotice };
  });
}
export async function invoiceSettlementHistory(invoiceId: string) {
  const [invoice] = await db.select({ id: invoicesTable.id }).from(invoicesTable).where(eq(invoicesTable.id, invoiceId)); if (!invoice) throw missing();
  const events = await db.select({ id: auditEventsTable.id, createdAt: auditEventsTable.createdAt, details: auditEventsTable.details }).from(auditEventsTable)
    .where(and(eq(auditEventsTable.action, "quickbooks.invoice_payment_imported"), eq(auditEventsTable.entityId, invoiceId))).orderBy(desc(auditEventsTable.createdAt)).limit(101);
  const refundReviews = await db.select().from(reviews).where(eq(reviews.invoiceId, invoiceId)).orderBy(desc(reviews.reviewedAt)).limit(101);
  return { invoiceId, paymentHistory: events.slice(0, 100).map(row => ({ id: row.id, observedAt: row.createdAt, realmId: row.details?.realmId, environment: row.details?.environment, settlements: row.details?.settlements ?? [], currency: row.details?.currency ?? null })),
    refundReviews: refundReviews.slice(0, 100), hasMore: events.length > 100 || refundReviews.length > 100, notice: refundAttributionNotice };
}
