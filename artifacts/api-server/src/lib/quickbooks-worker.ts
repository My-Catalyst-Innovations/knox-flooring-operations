import { safeDiagnostic } from "./safe-logging";
import { workspaceScopeKey } from "@workspace/db/workspace";
import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, inArray, lte, or, sql } from "drizzle-orm";
import { auditEventsTable, db, withWorkspaceConnection, invoicesTable, jobsTable, productsTable, proposalsTable, quickbooksConnectionsTable, quickbooksConflictsTable, quickbooksEntityMappingsTable, quickbooksSyncJobsTable, quickbooksWebhookEventsTable, type InvoiceLineCategory } from "@workspace/db";
import { audit } from "./auth";
import { getConnection, qboQuery, qboRequest, QuickBooksRequestError, requireQuickBooksProjects } from "./quickbooks";
import { logger } from "./logger";
import { assertQuickBooksCompanyLink, invoiceServiceEntity, invoiceServiceMappingKey, quickBooksInvoiceLines, quickBooksInvoicePaymentState } from "./quickbooks-invoice";
import { quickBooksWebhookChanges } from "./quickbooks-webhooks";
import { invoiceCreateAttempt, invoiceCreateRecord, invoiceCreateStateRecord, invoiceRetryDispositionRecord, prepareQuickBooksInvoiceCreate, QuickBooksInvoiceRecoveryHold, QuickBooksInvoiceValidationError, reconcileQuickBooksInvoiceCreate, sameInvoice, type InvoiceRetryDisposition } from "./quickbooks-invoice-create";
import { quickBooksCdcInvoiceChanges, quickBooksPaymentInvoiceIds } from "./quickbooks-cdc";
import { invoiceHasMigrationCutover, invoiceReviewFingerprint, isReviewedInvoiceAmount, requiresInvoiceReview, reviewedInvoiceApproval, reviewedInvoiceRecord, reviewedInvoicesAvailable, verifyClassicInvoiceTax, verifyExistingInvoice, verifyInvoiceDiscountAccount, verifyInvoiceReviewCompany, verifyNontaxableInvoiceCode, type InvoiceReviewInput } from "./quickbooks-invoice-review";
import { assertGenericExportCompany, genericExportAttempt, genericExportRecord, GenericExportReviewRequired, prepareGenericExport, reconcileGenericExport } from "./quickbooks-generic-export";
import { costEntities, processQueuedJobCost } from "./job-accounting";
import { verifiedProjectForJob } from "./quickbooks-projects";
import { assertCutoverInvoiceSubmission } from "./job-cutover-invoices";
import { assertCutoverProviderJobAllowed } from "./job-cutover";
import { cutoverHash } from "./cutover-hash";
import { hasConcurrentQuickBooksInvoiceChanges, invoiceAllocationWarning, invoiceAmountWarning, invoiceCurrencyWarning, invoiceDeletedWarning, invoiceRefundSourceWarning, invoiceReversalWarning, isStaleQuickBooksInvoiceVersion, quickBooksCurrencyCents, quickBooksStoredCurrencyCents, quickBooksInvoicePaymentLinks, quickBooksSettlementEvidence, quickBooksSingleCurrency, quickBooksTransactionId } from "./quickbooks-payment-evidence";
import { importCustomerSettlement, managedInvoiceRefundState } from "./quickbooks-customer-settlements";
import { invoiceFinancialEditTime } from "./invoice-settlement-notes";
import { quickBooksSettlementCdcChanges } from "./quickbooks-refund-evidence";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type QueueJob = typeof quickbooksSyncJobsTable.$inferSelect;

function sameQueueClaim(current: QueueJob | undefined, expected: QueueJob): current is QueueJob {
  return current?.status === "processing" && typeof expected.startedAt === "string" &&
    current.startedAt === expected.startedAt && current.attempts === expected.attempts;
}

function queueClaimCondition(job: QueueJob) {
  const queue = quickbooksSyncJobsTable;
  return and(eq(queue.id, job.id), eq(queue.status, "processing"),
    eq(queue.startedAt, job.startedAt!), eq(queue.attempts, job.attempts));
}

export async function prepareGenericExportApproval(tx: Transaction, job: Pick<QueueJob, "id" | "entityType" | "localId" | "payload">, company: NonNullable<Awaited<ReturnType<typeof getConnection>>>) {
  const findLink = async (entity: string, localId: string) => {
    const [link] = await tx.select().from(quickbooksEntityMappingsTable).where(and(eq(quickbooksEntityMappingsTable.entityType, entity), eq(quickbooksEntityMappingsTable.localId, localId))).limit(1);
    if (link && (link.status !== "linked" || link.realmId !== company.realmId || link.environment !== company.environment))
      throw new GenericExportReviewRequired("Reconcile the existing mapping in the selected QuickBooks company before approving this export.");
    return link;
  };
  let document: Record<string, unknown>;
  if (job.entityType === "customer") {
    await assertCutoverProviderJobAllowed(tx,job.localId);
    const [source] = await tx.select().from(jobsTable).where(eq(jobsTable.id, job.localId)).for("update");
    if (!source || !source.customerName.trim()) throw new GenericExportReviewRequired("Review the customer name before approving this export.");
    document = { DisplayName: source.customerName, PrimaryEmailAddr: source.email ? { Address: source.email } : undefined,
      PrimaryPhone: source.phone ? { FreeFormNumber: source.phone } : undefined, BillAddr: { Line1: source.address, City: source.city } };
  } else if (job.entityType === "estimate") {
    const [source] = await tx.select().from(proposalsTable).where(eq(proposalsTable.id, job.localId)).for("update");
    if (!source || !Number.isFinite(source.estimatedPrice) || source.estimatedPrice <= 0) throw new GenericExportReviewRequired("Review the estimate amount before approving this export.");
    const customer = await findLink("customer", source.convertedJobId ?? source.id);
    if (!customer) throw new GenericExportReviewRequired("Reconcile the estimate customer before approving this export.");
    const category = job.payload.estimateServiceCategory;
    if (category !== "Labor" && category !== "Add-on" && category !== "Materials")
      throw new GenericExportReviewRequired("Select the estimateServiceCategory (Materials, Labor, or Add-on) and its approved sales item before queueing this estimate.");
    const service = await findLink(invoiceServiceEntity, invoiceServiceMappingKey(company, category));
    if (!service) throw new GenericExportReviewRequired("Map the selected estimate category to an active QuickBooks service item before approving it.");
    const amount = Math.round(source.estimatedPrice * 100) / 100;
    document = { CustomerRef: { value: customer.quickbooksId }, PrivateNote: source.scopeOfWork,
      Line: [{ Amount: amount, DetailType: "SalesItemLineDetail", Description: source.flooringType,
        SalesItemLineDetail: { Qty: 1, UnitPrice: amount, ItemRef: { value: service.quickbooksId } } }] };
  } else return null;
  const existing = await findLink(job.entityType, job.localId);
  if (existing) Object.assign(document, { Id: existing.quickbooksId, SyncToken: existing.syncToken, ...(job.entityType === "customer" ? { sparse: true } : {}) });
  return prepareGenericExport(job.id, job.entityType, job.localId, company, document);
}

async function exportGenericJob(job: QueueJob) {
  if(job.payload[invoiceRetryDispositionRecord]==="hold")
    throw new GenericExportReviewRequired("This export remains held for review of the original QuickBooks document.");
  const parsed = genericExportAttempt.safeParse(job.payload[genericExportRecord]);
  if (!parsed.success || parsed.data.entityType !== job.entityType || parsed.data.localId !== job.localId)
    throw new GenericExportReviewRequired("This customer or estimate needs a fresh owner approval with a frozen QuickBooks document.", true);
  const attempt = parsed.data;
  const connection = await getConnection();
  if (!connection) throw new GenericExportReviewRequired("Restore the approved QuickBooks connection before exporting.");
  assertGenericExportCompany(attempt, connection);
  const provider = { query: (statement: string) => qboQuery(statement, attempt.connectionId),
    request: (path: string, init?: RequestInit) => qboRequest(path, init, attempt.connectionId) };
  async function lockSource(tx:Transaction) {
    if(job.entityType==="customer"){
      const [source]=await tx.select({id:jobsTable.id}).from(jobsTable).where(eq(jobsTable.id,job.localId)).for("update");
      if(!source)throw new GenericExportReviewRequired("The original customer job no longer exists. Review the approved export.");
      await assertCutoverProviderJobAllowed(tx,job.localId);
    }else{
      const [source]=await tx.select({id:proposalsTable.id}).from(proposalsTable).where(eq(proposalsTable.id,job.localId)).for("update");
      if(!source)throw new GenericExportReviewRequired("The original estimate no longer exists. Review the approved export.");
    }
  }
  async function lockCompany(tx:Transaction) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(1959031411)`);
    const [company]=await tx.select().from(quickbooksConnectionsTable).where(eq(quickbooksConnectionsTable.id,attempt.connectionId)).for("share");
    if(!company)throw new GenericExportReviewRequired("The approved QuickBooks connection changed. Review its original company.");
    assertGenericExportCompany(attempt,company);
    await lockSource(tx);
  }
  async function lockLink(tx:Transaction) {
    const links=quickbooksEntityMappingsTable;
    const [link]=await tx.select().from(links).where(and(eq(links.entityType,attempt.entityType),eq(links.localId,attempt.localId))).for("update");
    return link;
  }
  await reconcileGenericExport(attempt, provider, async () => {
    await db.transaction(async tx => {
      await lockCompany(tx);
      const link=await lockLink(tx);
      if(attempt.document.Id ? !link||link.quickbooksId!==String(attempt.document.Id)||link.syncToken!==String(attempt.document.SyncToken)||
        link.realmId!==attempt.realmId||link.environment!==attempt.environment||link.status!=="linked" : Boolean(link))
        throw new GenericExportReviewRequired("The existing accounting link changed before this approved submission.");
      const [current] = await tx.select().from(quickbooksSyncJobsTable).where(eq(quickbooksSyncJobsTable.id, job.id)).for("update");
      const saved = genericExportAttempt.safeParse(current?.payload[genericExportRecord]);
      if (!saved.success || !sameQueueClaim(current,job) || saved.data.state !== "prepared" || cutoverHash(saved.data) !== cutoverHash(attempt))
        throw new GenericExportReviewRequired("Another attempt already claimed this approved QuickBooks document. Reconcile it before retrying.");
      await tx.update(quickbooksSyncJobsTable).set({ payload: { ...current.payload, [genericExportRecord]: { ...attempt, state: "submitting" } }, updatedAt: new Date().toISOString() }).where(queueClaimCondition(job));
    });
  }, async remote => {
    await db.transaction(async tx => {
      await lockCompany(tx);
      const link=await lockLink(tx);
      const [current] = await tx.select().from(quickbooksSyncJobsTable).where(eq(quickbooksSyncJobsTable.id, job.id)).for("update");
      const parsed=genericExportAttempt.safeParse(current?.payload[genericExportRecord]);
      if(!sameQueueClaim(current,job)||!parsed.success)throw new GenericExportReviewRequired("A newer attempt owns this approved QuickBooks request. Its saved state was preserved.");
      const saved=parsed.data;
      if (saved.requestId !== attempt.requestId || saved.connectionId !== attempt.connectionId || cutoverHash(saved.document)!==cutoverHash(attempt.document))
        throw new GenericExportReviewRequired("The approved export changed during submission. Reconcile it before proceeding.");
      const token=String(remote.SyncToken??"0");
      if((attempt.document.Id!==undefined&&(!link||String(attempt.document.Id)!==String(remote.Id)))||(attempt.remoteId&&attempt.remoteId!==String(remote.Id))||!/^\d{1,30}$/.test(token)||
        link&&(link.quickbooksId!==String(remote.Id)||link.realmId!==attempt.realmId||link.environment!==attempt.environment||link.status!=="linked"||
          !/^\d{1,30}$/.test(link.syncToken)||BigInt(token)<BigInt(link.syncToken)))
        throw new GenericExportReviewRequired("The local mapping changed after submission. Reconcile the original QuickBooks document.");
      const now = new Date().toISOString();
      const fields = { quickbooksId: String(remote.Id), syncToken: token, fingerprint: fingerprint(remote), realmId: attempt.realmId, environment: attempt.environment, status: "linked", lastSyncedAt: now, updatedAt: now };
      if (link) await tx.update(quickbooksEntityMappingsTable).set(fields).where(eq(quickbooksEntityMappingsTable.id, link.id));
      else await tx.insert(quickbooksEntityMappingsTable).values({ id: randomUUID(), entityType: attempt.entityType, localId: attempt.localId, createdAt: now, ...fields });
      await tx.update(quickbooksSyncJobsTable).set({ payload: { ...current.payload, [genericExportRecord]: { ...saved, state: "confirmed", remoteId: String(remote.Id) } }, updatedAt: now }).where(queueClaimCondition(job));
    });
  });
}

const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
async function mapping(entityType: string, localId: string) { const [row] = await db.select().from(quickbooksEntityMappingsTable).where(and(eq(quickbooksEntityMappingsTable.entityType, entityType), eq(quickbooksEntityMappingsTable.localId, localId))).limit(1); return row; }

async function holdInvoiceCreateAttempt(
  job: typeof quickbooksSyncJobsTable.$inferSelect,
  source: typeof invoicesTable.$inferSelect,
  desired: ReturnType<typeof prepareQuickBooksInvoiceCreate>,
) {
  return db.transaction(async (tx) => {
    await tx.select({id:jobsTable.id}).from(jobsTable).where(eq(jobsTable.id,source.jobId)).for("update");
    const [current] = await tx.select().from(invoicesTable)
      .where(eq(invoicesTable.id, source.id)).for("update");
    if (!current || cutoverHash(current) !== cutoverHash(source)) throw new Error("The invoice changed before export. Review it and retry.");

    const queue = quickbooksSyncJobsTable;
    const [claimed] = await tx.select().from(queue).where(eq(queue.id, job.id)).for("update");
    if (!sameQueueClaim(claimed, job))
      throw new QuickBooksInvoiceRecoveryHold("The invoice export is no longer being processed by this request. Review the queue and retry.");
    const [prior] = await tx.select({ id: queue.id, payload: queue.payload }).from(queue).where(and(
      eq(queue.entityType, "invoice"), eq(queue.localId, source.id), sql`${queue.payload} ? ${invoiceCreateRecord}`,
    )).limit(1);
    if (prior) {
      const saved = invoiceCreateAttempt.safeParse(prior.payload[invoiceCreateRecord]);
      if (!saved.success) throw new QuickBooksInvoiceRecoveryHold("The saved invoice export is incomplete. Reconcile it in QuickBooks before retrying; no invoice was sent.");
      const attempt = saved.data;
      if (attempt.requestId !== desired.requestId) throw new QuickBooksInvoiceRecoveryHold("The first invoice export belongs to a different QuickBooks company. Reconcile before exporting.");
      // Only a known never-submitted attempt on this exact queue row may write.
      // Legacy attempts have no durable send boundary and must reconcile only.
      return { attempt, mayCreate: prior.id === job.id && prior.payload[invoiceCreateStateRecord] === "prepared" };
    }

    const [held] = await tx.update(queue).set({ payload: { ...claimed.payload, [invoiceCreateRecord]: desired, [invoiceCreateStateRecord]: "prepared" } })
      .where(queueClaimCondition(job)).returning({ id: queue.id });
    if (!held) throw new QuickBooksInvoiceRecoveryHold("The invoice export is no longer being processed. Review the queue and retry.");
    return { attempt: desired, mayCreate: true };
  });
}

type InvoiceSource = typeof invoicesTable.$inferSelect;
type ConnectedCompany = NonNullable<Awaited<ReturnType<typeof getConnection>>>;
type InvoiceMapping = typeof quickbooksEntityMappingsTable.$inferSelect;
type CreateAttempt = ReturnType<typeof prepareQuickBooksInvoiceCreate>;

// Every response-side write uses the same lock order as invoice approval and
// the pre-dispatch boundary. A late response cannot mutate a newer claim.
async function lockOwnedInvoiceResponse(
  tx:Transaction, job:QueueJob, source:InvoiceSource, company:ConnectedCompany,
  quickbooksId:string, expectedLink?:InvoiceMapping,
) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(1959031411)`);
  const [currentCompany]=await tx.select().from(quickbooksConnectionsTable).where(eq(quickbooksConnectionsTable.id,company.id)).for("share");
  if(!currentCompany||currentCompany.status!=="connected"||currentCompany.realmId!==company.realmId||currentCompany.environment!==company.environment)
    throw new QuickBooksInvoiceRecoveryHold("The approved QuickBooks company changed after the request. Review the original record; no local link was changed.");
  const [currentJob]=await tx.select({id:jobsTable.id}).from(jobsTable).where(eq(jobsTable.id,source.jobId)).for("update");
  const [currentSource]=await tx.select().from(invoicesTable).where(eq(invoicesTable.id,source.id)).for("update");
  if(!currentJob||!currentSource||cutoverHash(currentSource)!==cutoverHash(source))
    throw new QuickBooksInvoiceRecoveryHold("The local invoice changed after the request. Review its saved terms; no local link was changed.");
  const key=JSON.stringify(["invoice",company.environment,company.realmId,quickbooksId]);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  const links=quickbooksEntityMappingsTable;
  const mapped=await tx.select().from(links).where(and(eq(links.entityType,"invoice"),or(eq(links.localId,source.id),
    and(eq(links.realmId,company.realmId),eq(links.environment,company.environment),eq(links.quickbooksId,quickbooksId))))).for("update");
  if(mapped.some(link=>link.localId!==source.id||link.quickbooksId!==quickbooksId||link.realmId!==company.realmId||
    link.environment!==company.environment||link.status!=="linked"))
    throw new QuickBooksInvoiceRecoveryHold("The invoice mapping changed after the request. Review its original link.");
  const link=mapped[0];
  const queue=quickbooksSyncJobsTable;
  const [claimed]=await tx.select().from(queue).where(eq(queue.id,job.id)).for("update");
  if(!sameQueueClaim(claimed,job)||cutoverHash({review:claimed.payload[reviewedInvoiceRecord]})!==cutoverHash({review:job.payload[reviewedInvoiceRecord]}))
    throw new QuickBooksInvoiceRecoveryHold("Another invoice attempt now owns the request. Its saved accounting state was preserved.");
  if(expectedLink&&(!link||cutoverHash(link)!==cutoverHash(expectedLink)))
    throw new QuickBooksInvoiceRecoveryHold("The existing invoice link changed after the request. Its current version was preserved.");
  return {link,claimed};
}

async function saveOwnedInvoiceMapping(
  job:QueueJob, source:InvoiceSource, entity:any, company:ConnectedCompany,
  expectedLink?:InvoiceMapping, attempt?:CreateAttempt,
) {
  const quickbooksId=entity?.Id,syncToken=entity?.SyncToken;
  if(!quickBooksTransactionId.safeParse(quickbooksId).success||typeof syncToken!=="string"||!/^\d{1,30}$/.test(syncToken)||
    expectedLink&&(quickbooksId!==expectedLink.quickbooksId||!/^\d{1,30}$/.test(expectedLink.syncToken)||BigInt(syncToken)<=BigInt(expectedLink.syncToken)))
    throw new QuickBooksInvoiceRecoveryHold("QuickBooks did not confirm the exact invoice ID and current version. Review its original record.");
  await db.transaction(async tx=>{
    const {link,claimed}=await lockOwnedInvoiceResponse(tx,job,source,company,quickbooksId,expectedLink);
    if(expectedLink&&claimed.payload[invoiceCreateStateRecord]!=="unconfirmed")
      throw new QuickBooksInvoiceRecoveryHold("The saved invoice send boundary changed. No local link was changed.");
    if(attempt) {
      const queue=quickbooksSyncJobsTable;
      const saved=invoiceCreateAttempt.safeParse(claimed.payload[invoiceCreateRecord]);
      if(saved.success&&cutoverHash(saved.data)!==cutoverHash(attempt))throw new QuickBooksInvoiceRecoveryHold("The retained invoice attempt changed before linking.");
      if(!saved.success) {
        const [retained]=await tx.select({id:queue.id}).from(queue).where(and(eq(queue.entityType,"invoice"),eq(queue.localId,source.id),
          sql`${queue.payload} -> ${invoiceCreateRecord} = ${JSON.stringify(attempt)}::jsonb`)).limit(1);
        if(!retained)throw new QuickBooksInvoiceRecoveryHold("The original invoice attempt is no longer retained. Review the provider record.");
      }
      // A separate query-first claim may already have linked the same exact
      // invoice. Never replace its later confirmed token or warning.
      if(link)return;
    }
    const now=new Date().toISOString(),links=quickbooksEntityMappingsTable;
    const values={quickbooksId,syncToken,realmId:company.realmId,environment:company.environment,
      status:"linked",fingerprint:fingerprint(entity),lastSyncedAt:now,lastError:null,updatedAt:now};
    if(link)await tx.update(links).set(values).where(eq(links.id,link.id));
    else await tx.insert(links).values({id:randomUUID(),entityType:"invoice",localId:source.id,createdAt:now,...values});
  });
}
type ConflictReconciliation = {
  connectionId:string; realmId:string; environment:string; mappingId:string; quickbooksId:string;
  mappingSyncToken:string; conflicts:{id:string;version:string}[];
};

function conflictScope(company: ConnectedCompany, link: InvoiceMapping) {
  return { connectionId:company.id, realmId:company.realmId, environment:company.environment, mappingId:link.id };
}

function sameConflictScope(snapshot: Record<string, unknown>, scope: ReturnType<typeof conflictScope>) {
  return snapshot._worksConflictScope === undefined || cutoverHash(snapshot._worksConflictScope) === cutoverHash(scope);
}

async function activeInvoiceConflicts(writer: Pick<typeof db,"select">, sourceId:string, company:ConnectedCompany, link:InvoiceMapping) {
  const table = quickbooksConflictsTable;
  const rows = await writer.select().from(table).where(and(eq(table.entityType,"invoice"),eq(table.localId,sourceId),
    eq(table.quickbooksId,link.quickbooksId),inArray(table.status,["open","resolved"])));
  return rows.filter(row => sameConflictScope(row.quickbooksSnapshot,conflictScope(company,link)));
}

async function recordInvoiceConflict(
  tx: Transaction,
  source: InvoiceSource,
  company: ConnectedCompany,
  link: InvoiceMapping,
  remote: Record<string, unknown>,
  now: string,
  reason: "stale_update" | "concurrent_import",
) {
  const scope = conflictScope(company,link);
  if (remote.Id !== link.quickbooksId || !/^\d{1,30}$/.test(String(remote.SyncToken ?? "")) || Object.hasOwn(remote, "_worksConflictScope"))
    throw new QuickBooksInvoiceRecoveryHold("The exact QuickBooks conflict snapshot could not be verified. Review the invoice before another export.");
  const conflicts = quickbooksConflictsTable;
  const prior = await tx.select().from(conflicts).where(and(
    eq(conflicts.entityType,"invoice"),eq(conflicts.localId,source.id),eq(conflicts.quickbooksId,link.quickbooksId),
    inArray(conflicts.status,["open","resolved"]),
  )).for("update");
  const comparable = prior.filter(row => sameConflictScope(row.quickbooksSnapshot,scope));
  if (comparable.some(row => {
    const { _worksConflictScope: _scope, ...savedRemote } = row.quickbooksSnapshot;
    return cutoverHash(row.localSnapshot) === cutoverHash(source) && cutoverHash(savedRemote) === cutoverHash(remote);
  })) return;
  for (const old of comparable.filter(row => row.status === "open")) {
    await tx.update(conflicts).set({status:"superseded"}).where(and(eq(conflicts.id,old.id),eq(conflicts.status,"open")));
  }
  const conflictId = randomUUID();
  await tx.insert(conflicts).values({ id: conflictId, entityType: "invoice", localId: source.id,
    quickbooksId: link.quickbooksId, localSnapshot: source, quickbooksSnapshot: {...remote,_worksConflictScope:scope}, createdAt: now });
  await audit(reason === "stale_update" ? "quickbooks.invoice_update_conflict" : "quickbooks.invoice_import_conflict",
    { entityType:"invoice",entityId:source.id,details:{conflictId,...scope,reason} },tx);
}

async function recordStaleInvoiceUpdate(
  job:QueueJob, source: InvoiceSource, company: ConnectedCompany, link: InvoiceMapping,
) {
  if (!quickBooksTransactionId.safeParse(link.quickbooksId).success)
    throw new QuickBooksInvoiceRecoveryHold("The exact linked QuickBooks invoice could not be verified. Review the original record.");
  const remote = (await qboRequest(`/invoice/${link.quickbooksId}`, {}, company.id)).Invoice;
  if (!remote || remote.Id !== link.quickbooksId || !/^\d{1,30}$/.test(String(remote.SyncToken ?? "")) ||
    String(remote.SyncToken) === link.syncToken)
    throw new QuickBooksInvoiceRecoveryHold("QuickBooks reported a stale invoice but its current version could not be verified. Review the original record; no update was repeated.");
  await db.transaction(async tx => {
    const {link:currentLink,claimed}=await lockOwnedInvoiceResponse(tx,job,source,company,link.quickbooksId,link);
    if(!currentLink||claimed.payload[invoiceCreateStateRecord]!=="unconfirmed")
      throw new QuickBooksInvoiceRecoveryHold("The invoice request changed while checking its conflict. The current record was preserved.");
    await recordInvoiceConflict(tx,source,company,currentLink,remote,new Date().toISOString(),"stale_update");
  });
}

async function compileInvoice(
  source: InvoiceSource,
  connection: ConnectedCompany,
  allowDiscount: boolean,
  taxSelection?: ReadonlySet<string> | "existing",
  allowExistingDeposit = false,
) {
  if ((source.creditedAmount ?? 0) !== 0 || (source.refundedAmount ?? 0) !== 0)
    throw new Error("This invoice has an applied credit or refund. Review changes in QuickBooks; its confirmed settlement records cannot be replaced by an invoice export.");
  const retainedInvoice = await mapping("invoice", source.id);
  if (retainedInvoice?.lastError)
    throw new Error("This invoice has an unresolved accounting update. Review it in QuickBooks settings before approving another invoice export. Its confirmed cash and credits were retained.");
  const productIds = [...new Set(source.lineItems.flatMap(({ productId }) => productId ? [productId] : []))];
  const categories = [...new Set(source.lineItems.flatMap(({ productId, category }) => productId ? [] : [category]))];
  const categoriesByKey = new Map(categories.map((category) => [invoiceServiceMappingKey(connection, category), category]));
  const items = quickbooksEntityMappingsTable;
  const links = await db.select({ entityType: items.entityType, localId: items.localId, itemId: items.quickbooksId })
    .from(items).where(and(
      eq(items.status, "linked"), eq(items.realmId, connection.realmId), eq(items.environment, connection.environment),
      or(and(eq(items.entityType, "item"), inArray(items.localId, productIds)),
        and(eq(items.entityType, invoiceServiceEntity), inArray(items.localId, [...categoriesByKey.keys()]))),
    ));
  const itemIds = new Map<string, string>();
  const serviceIds = new Map<InvoiceLineCategory, string>();
  for (const link of links) {
    if (link.entityType === "item") itemIds.set(link.localId, link.itemId);
    const category = categoriesByKey.get(link.localId);
    if (link.entityType === invoiceServiceEntity && category) serviceIds.set(category, link.itemId);
  }
  const customer = await mapping("customer", source.jobId);
  if (!customer) throw new Error("Customer mapping is required");
  assertQuickBooksCompanyLink("customer", customer, connection);
  const project = await verifiedProjectForJob(source.jobId, customer.quickbooksId, connection);
  return {
    CustomerRef: { value: customer.quickbooksId }, DocNumber: source.invoiceNumber,
    ...(project ? { ProjectRef: { value: project.projectId } } : {}),
    TxnDate: source.issueDate || undefined, DueDate: source.dueDate || undefined, PrivateNote: source.notes || undefined,
    Line: quickBooksInvoiceLines(source, itemIds, serviceIds, allowDiscount, taxSelection, allowExistingDeposit),
  };
}

export async function prepareReviewedInvoice(
  source: InvoiceSource,
  connection: ConnectedCompany,
  choice: InvoiceReviewInput,
  queueCreatedAt?: string,
) {
  const cutoverEvidence=await db.transaction(tx=>assertCutoverInvoiceSubmission(tx,source,false));
  const existing = await mapping("invoice",source.id);
  if (existing) assertQuickBooksCompanyLink("invoice",existing,connection);
  const conflicts = existing ? await activeInvoiceConflicts(db,source.id,connection,existing) : [];
  let conflictReconciliation: ConflictReconciliation | undefined;
  if (existing && conflicts.length) {
    if (!queueCreatedAt || conflicts.some(row => row.status !== "resolved" || !row.resolvedAt || row.resolvedAt >= queueCreatedAt) ||
      choice.existingInvoiceId !== existing.quickbooksId)
      throw new QuickBooksInvoiceRecoveryHold("Review the invoice conflict first, then approve a fresh exact-existing invoice reconciliation.");
    conflictReconciliation = {...conflictScope(connection, existing),quickbooksId:existing.quickbooksId,mappingSyncToken:existing.syncToken,
      conflicts:conflicts.map(row=>({id:row.id,version:cutoverHash(row)})).sort((a,b)=>a.id.localeCompare(b.id))};
  }
  if (!reviewedInvoicesAvailable(connection) || !requiresInvoiceReview(source, Boolean(cutoverEvidence)) && !conflictReconciliation)
    throw new Error("Reviewed invoice accounting is unavailable for this invoice and QuickBooks company.");
  if (["Credited", "Refunded", "Voided"].includes(source.status) || source.refundedAmount !== 0 || (source.creditedAmount ?? 0) !== 0 ||
    !source.issueDate || !source.dueDate)
    throw new Error("Review an active invoice with an issue date and a due date.");
  if (![source.taxAmount, source.discountAmount, source.depositAmount, source.paidAmount, source.total, source.balanceAmount].every(isReviewedInvoiceAmount) ||
    Math.round(source.total * 100) - Math.round(source.depositAmount * 100) - Math.round(source.paidAmount * 100) !== Math.round(source.balanceAmount * 100))
    throw new Error("Review the exact invoice amounts. The invoice, deposit, payments, and open balance must reconcile to the cent.");
  if ((choice.existingInvoiceId || !source.taxAmount) && (choice.taxCodeId || choice.taxableLineIds.length))
    throw new Error("Select taxable lines and a tax code only when creating a new taxed invoice.");
  if (choice.discountAccountId && (choice.existingInvoiceId || !source.discountAmount))
    throw new Error("Select a sales discount account only when creating a new discounted invoice.");
  if (!choice.existingInvoiceId && (source.depositAmount || source.paidAmount))
    throw new Error("A paid invoice or deposit needs an existing matching QuickBooks invoice. No cash entry is created.");
  if (existing) {
    if (choice.existingInvoiceId !== existing.quickbooksId)
      throw new Error("Review the existing QuickBooks invoice ID attached to this invoice.");
  }

  const selection = choice.existingInvoiceId ? "existing" : new Set(choice.taxableLineIds);
  const local = await compileInvoice(source, connection, true, selection, !!choice.existingInvoiceId);
  if (!/^\d{1,30}$/.test(local.CustomerRef.value)) throw new Error("Reconcile the mapped QuickBooks customer before reviewing the invoice.");
  const request = (path: string) => qboRequest(path, {}, connection.id);
  const company = await verifyInvoiceReviewCompany(local.CustomerRef.value, request);
  if (!choice.existingInvoiceId && (company.preferences.SalesFormsPrefs?.CustomTxnNumbers !== true ||
    (source.discountAmount > 0 && company.preferences.SalesFormsPrefs.AllowDiscount !== true)))
    throw new Error("Enable custom transaction numbers and the applicable discount preference in QuickBooks before exporting.");
  if (!choice.existingInvoiceId) {
    const products = new Map<string, boolean>();
    local.Line.forEach((line, index) => {
      if (line.DetailType !== "SalesItemLineDetail") return;
      const id = line.SalesItemLineDetail.ItemRef.value;
      products.set(id, products.get(id) === true || !source.lineItems[index].productId);
    });
    await Promise.all([...products].map(async ([id, forService]) => {
      const { Item: item } = await qboRequest(`/item/${id}`, {}, connection.id);
      if (item?.Id !== id || item.Active !== true || !(forService ? item.Type === "Service" : ["Inventory", "NonInventory", "Service"].includes(item.Type)))
        throw new Error(`QuickBooks sales item ${id} no longer matches its active mapping.`);
    }));
  }

  const nontaxableTaxCode = cutoverEvidence && source.taxAmount === 0 && !choice.existingInvoiceId
    ? await verifyNontaxableInvoiceCode((statement) => qboQuery(statement, connection.id))
    : undefined;
  const tax = source.taxAmount && !choice.existingInvoiceId
    ? await verifyClassicInvoiceTax(source, choice, connection.realmId, company, request) : undefined;
  const discountAccount = source.discountAmount && !choice.existingInvoiceId
    ? await verifyInvoiceDiscountAccount(choice.discountAccountId, request) : undefined;
  const attempt = prepareQuickBooksInvoiceCreate(connection, source.id, {
    ...local,
    Line: local.Line.map((line) => line.DetailType === "DiscountLineDetail" && discountAccount
      ? { ...line, DiscountLineDetail: { ...line.DiscountLineDetail, DiscountAccountRef: { value: discountAccount.id } } } : line),
    ...(!choice.existingInvoiceId && company.preferences.CurrencyPrefs.MultiCurrencyEnabled === true ? { CurrencyRef: { value: "USD" as const } } : {}),
    ...(tax ? { TxnTaxDetail: { TxnTaxCodeRef: { value: tax.id }, TotalTax: Math.round(source.taxAmount * 100) / 100 },
      ...(source.discountAmount > 0 ? { ApplyTaxAfterDiscount: true as const } : {}) } : {}),
  });
  const reconciliation = choice.existingInvoiceId ? await verifyExistingInvoice(source, choice.existingInvoiceId, attempt.document, request) : undefined;
  if (conflictReconciliation && (!reconciliation || !/^\d{1,30}$/.test(reconciliation.syncToken)))
    throw new QuickBooksInvoiceRecoveryHold("The current QuickBooks invoice version could not be verified for reconciliation.");
  const evidence = {
    customer: company.customer,
    discountAccount,
    tax,
    reconciliation,
    ...(conflictReconciliation ? {conflictReconciliation} : {}),
    ...(cutoverEvidence ? { migrationCutover: cutoverEvidence } : {}),
    ...(nontaxableTaxCode ? { nontaxableTaxCode, taxPreferences: company.preferences.TaxPrefs } : {}),
  };
  const fingerprint = invoiceReviewFingerprint(connection, source, choice, attempt.document, evidence);
  return { fingerprint, attempt, evidence, companyName: connection.companyName, realmId: connection.realmId,
    total: source.total, discount: source.discountAmount, tax: source.taxAmount, deposit: source.depositAmount, balance: source.balanceAmount };
}

async function reconcileReviewedInvoice(job:QueueJob,source: InvoiceSource, company: ConnectedCompany, invoice: { invoiceId: string; syncToken: string },
  expectedLink?:InvoiceMapping,conflict?: ConflictReconciliation) {
  if(!quickBooksTransactionId.safeParse(invoice.invoiceId).success||!/^\d{1,30}$/.test(invoice.syncToken))
    throw new QuickBooksInvoiceRecoveryHold("The exact existing QuickBooks invoice version could not be verified.");
  await db.transaction(async (tx) => {
    const {link:currentLink}=await lockOwnedInvoiceResponse(tx,job,source,company,invoice.invoiceId,expectedLink);
    if(!expectedLink&&currentLink||currentLink&&(!/^\d{1,30}$/.test(currentLink.syncToken)||BigInt(invoice.syncToken)<BigInt(currentLink.syncToken)))
      throw new QuickBooksInvoiceRecoveryHold("The existing invoice link changed before reconciliation. Its newer version was retained.");
    const links = quickbooksEntityMappingsTable;
    if (conflict) {
      if (!currentLink || conflict.mappingId!==currentLink.id || conflict.quickbooksId!==invoice.invoiceId ||
        conflict.mappingSyncToken!==currentLink.syncToken || conflict.connectionId!==company.id || conflict.realmId!==company.realmId ||
        conflict.environment!==company.environment)
        throw new QuickBooksInvoiceRecoveryHold("The invoice link changed during conflict reconciliation. Review its current record again.");
      const table = quickbooksConflictsTable;
      const rows = (await tx.select().from(table).where(and(eq(table.entityType,"invoice"),eq(table.localId,source.id),
        eq(table.quickbooksId,currentLink.quickbooksId),inArray(table.status,["open","resolved"]))).for("update"))
        .filter(row=>sameConflictScope(row.quickbooksSnapshot,conflictScope(company,currentLink)));
      if (rows.some(row=>row.status!=="resolved") ||
        cutoverHash(rows.map(row=>({id:row.id,version:cutoverHash(row)})).sort((a,b)=>a.id.localeCompare(b.id)))!==cutoverHash(conflict.conflicts))
        throw new QuickBooksInvoiceRecoveryHold("The invoice conflict changed during reconciliation. Review the current snapshots again.");
    }
    const now = new Date().toISOString();
    const values = { quickbooksId: invoice.invoiceId, syncToken: invoice.syncToken, realmId: company.realmId,
      environment: company.environment, status: "linked", lastSyncedAt: now, updatedAt: now };
    if (currentLink) await tx.update(links).set(values).where(eq(links.id, currentLink.id));
    else await tx.insert(links).values({ id: randomUUID(), localId: source.id, entityType: "invoice", createdAt: now, ...values });
    if (conflict) {
      const table = quickbooksConflictsTable;
      await tx.update(table).set({status:"reconciled"}).where(and(inArray(table.id,conflict.conflicts.map(row=>row.id)),eq(table.status,"resolved")));
      await audit("quickbooks.invoice_conflict_reconciled",{entityType:"invoice",entityId:source.id,
        details:{connectionId:company.id,realmId:company.realmId,environment:company.environment,mappingId:conflict.mappingId,
          conflictIds:conflict.conflicts.map(row=>row.id),quickbooksId:invoice.invoiceId,syncToken:invoice.syncToken}},tx);
    }
  });
}

async function exportJob(job: typeof quickbooksSyncJobsTable.$inferSelect) {
  if(costEntities.includes(job.entityType)) {
    if(typeof job.payload.jobCostExportId!=="string")throw new Error("This cost requires a dedicated owner review.");
    const result=await processQueuedJobCost(job);
    if(result.outcome!=="confirmed")throw new Error("This cost submission remains unconfirmed. Use Reconcile; no write was repeated.");
    return;
  }
  if(job.entityType==="project")requireQuickBooksProjects();
  if (job.entityType === "customer" || job.entityType === "estimate") {
    await exportGenericJob(job);
  } else if (job.entityType === "invoice") {
    const [invoice] = await db.select({ source: invoicesTable, hasMigrationCutover: invoiceHasMigrationCutover() })
      .from(invoicesTable).where(eq(invoicesTable.id, job.localId)).limit(1);
    if (!invoice) throw new Error("Local invoice not found");
    const { source, hasMigrationCutover } = invoice;
    const accountingReview = reviewedInvoiceApproval.safeParse(job.payload[reviewedInvoiceRecord]);
    if (requiresInvoiceReview(source, hasMigrationCutover) && !accountingReview.success)
      throw new Error("Review this invoice in QuickBooks accounting before exporting it.");
    if (job.payload[reviewedInvoiceRecord] && !accountingReview.success)
      throw new Error("The invoice needs an updated owner accounting review.");
    const connection = await getConnection();
    if (connection?.status !== "connected") throw new Error("QuickBooks is not connected");
    let approvedCutover:unknown=job.payload.migrationCutoverApproval;
    const invoiceRequest=async(path:string,init?:RequestInit)=>{
      if(init?.method?.toUpperCase()==="POST") {
        const document = JSON.parse(String(init.body));
        await db.transaction(async tx=>{
          await tx.execute(sql`SELECT pg_advisory_xact_lock(1959031411)`);
          const [currentCompany]=await tx.select().from(quickbooksConnectionsTable).where(eq(quickbooksConnectionsTable.id,connection.id)).for("share");
          if(currentCompany?.status!=="connected"||currentCompany.realmId!==connection.realmId||currentCompany.environment!==connection.environment)throw new Error("The approved QuickBooks company changed before invoice submission.");
          const proof=await assertCutoverInvoiceSubmission(tx,source,false);
          if (proof && !accountingReview.success) throw new Error("Review this imported-job invoice before any accounting write.");
          if(proof&&(approvedCutover===undefined||cutoverHash({...proof,company:{connectionId:connection.id,realmId:connection.realmId,environment:connection.environment}})!==cutoverHash(approvedCutover)))throw new Error("The imported-job billing scope or connected company changed after invoice approval. Review the current invoice before any accounting write.");
          const [currentSource] = await tx.select().from(invoicesTable).where(eq(invoicesTable.id, source.id)).for("update");
          if (!currentSource || cutoverHash(currentSource) !== cutoverHash(source))
            throw new Error("The invoice changed before submission. Review its saved details and retry.");
          const links = quickbooksEntityMappingsTable;
          const [currentLink] = await tx.select().from(links).where(and(eq(links.entityType,"invoice"),eq(links.localId,source.id))).for("update");
          if (existing ? !currentLink || currentLink.id !== existing.id || currentLink.quickbooksId !== existing.quickbooksId ||
            currentLink.syncToken !== existing.syncToken || currentLink.status !== "linked" || currentLink.realmId !== connection.realmId ||
            currentLink.environment !== connection.environment : Boolean(currentLink))
            throw new QuickBooksInvoiceRecoveryHold("The QuickBooks invoice link changed before submission. Review the existing invoice before another export; no write was repeated.");
          if (existing && currentLink) {
            if ((await activeInvoiceConflicts(tx,source.id,connection,currentLink)).length)
              throw new QuickBooksInvoiceRecoveryHold("The saved QuickBooks invoice conflict still requires reconciliation before another update.");
          }
          const queue = quickbooksSyncJobsTable;
          const [current] = await tx.select().from(queue).where(eq(queue.id, job.id)).for("update");
          if (!sameQueueClaim(current, job) || current.payload[invoiceCreateStateRecord] === "unconfirmed")
            throw new QuickBooksInvoiceRecoveryHold("The earlier invoice submission is unconfirmed. Reconcile the original QuickBooks invoice; no write was repeated.");
          if (!existing) {
            const held = invoiceCreateAttempt.safeParse(current.payload[invoiceCreateRecord]);
            if (!held.success || current.payload[invoiceCreateStateRecord] !== "prepared" ||
              path !== `/invoice?requestid=${held.data.requestId}` || JSON.stringify(held.data.document) !== JSON.stringify(document))
              throw new QuickBooksInvoiceRecoveryHold("The saved invoice approval changed before submission. Reconcile its original details; no invoice was sent.");
          }
          await assertCutoverInvoiceSubmission(tx,source,true);
          // Persist before the network call. A crash, timeout or lost reply must
          // never turn a possibly accepted write into an automatic second POST.
          await tx.update(queue).set({ payload: { ...current.payload, [invoiceCreateStateRecord]: "unconfirmed" } })
            .where(queueClaimCondition(job));
        });
      }
      return qboRequest(path,init,connection.id);
    };
    const existing = await mapping("invoice", source.id);
    const createState = job.payload[invoiceCreateStateRecord];
    if (createState !== undefined && createState !== "prepared" && createState !== "unconfirmed")
      throw new QuickBooksInvoiceRecoveryHold("The saved invoice recovery state is invalid. Reconcile it in QuickBooks; no invoice was sent.");
    const savedCreate = invoiceCreateAttempt.safeParse(job.payload[invoiceCreateRecord]);
    if (job.payload[invoiceRetryDispositionRecord] === "hold")
      throw new QuickBooksInvoiceRecoveryHold("This invoice remains held for accounting review. Review the original record before another export.");
    if (Object.hasOwn(job.payload,invoiceCreateRecord) && !savedCreate.success)
      throw new QuickBooksInvoiceRecoveryHold("The saved invoice export is incomplete. Reconcile it in QuickBooks before retrying; no invoice was sent.");
    if (job.attempts > 1 && createState === undefined && !savedCreate.success && job.payload[invoiceRetryDispositionRecord] !== "corrected_validation")
      throw new QuickBooksInvoiceRecoveryHold("The earlier invoice attempt has no verified send boundary. Review the original QuickBooks invoice; no write was repeated.");
    if (savedCreate.success && prepareQuickBooksInvoiceCreate(connection,source.id,{...savedCreate.data.document,PrivateNote:undefined}).requestId !== savedCreate.data.requestId)
      throw new QuickBooksInvoiceRecoveryHold("The first invoice export belongs to a different QuickBooks company. Reconcile before exporting.");
    // Queue API upserts can create too. The durable attempt, not an action
    // label, establishes whether an interrupted request was a first create.
    if (createState === "unconfirmed" && !savedCreate.success && (existing || job.action === "update"))
      throw new QuickBooksInvoiceRecoveryHold("The earlier invoice update is unconfirmed. Review the existing invoice in QuickBooks before approving another update; no write was repeated.");
    if (createState !== undefined && !savedCreate.success)
      throw new QuickBooksInvoiceRecoveryHold("The interrupted invoice has no valid saved create attempt. Reconcile the original record in QuickBooks before making another export; no write was repeated.");
    if (existing && accountingReview.success && !accountingReview.data.request.existingInvoiceId) {
      if (!reviewedInvoicesAvailable(connection)) throw new Error("Reviewed invoice accounting is disabled for this QuickBooks company.");
      assertQuickBooksCompanyLink("invoice", existing, connection);
      const savedAttempt = invoiceCreateAttempt.safeParse(job.payload[invoiceCreateRecord]);
      if (!savedAttempt.success) throw new Error("The invoice already has a QuickBooks link. Review that existing invoice.");
      const recovered = await reconcileQuickBooksInvoiceCreate(savedAttempt.data, {
        query: (statement) => qboQuery(statement, connection.id), request: (path, init) => qboRequest(path, init, connection.id),
      }, false);
      if (!recovered || typeof recovered !== "object" || !("Id" in recovered) || recovered.Id !== existing.quickbooksId)
        throw new Error("The saved QuickBooks invoice differs from the approved export. Reconcile it before retrying.");
      return;
    }
    if (existing && !accountingReview.success && (await activeInvoiceConflicts(db,source.id,connection,existing)).length)
      throw new QuickBooksInvoiceRecoveryHold("The saved QuickBooks conflict needs a fresh approved exact-existing reconciliation before another update.");
    const reviewed = accountingReview.success ? await prepareReviewedInvoice(source, connection, accountingReview.data.request, job.createdAt) : undefined;
    if (accountingReview.success && reviewed?.fingerprint !== accountingReview.data.fingerprint)
      throw new Error("The invoice or QuickBooks accounting details changed after approval. Review them again.");
    if(reviewed?.evidence&&"migrationCutover"in reviewed.evidence)approvedCutover={...reviewed.evidence.migrationCutover,company:{connectionId:connection.id,realmId:connection.realmId,environment:connection.environment}};
    if (reviewed?.evidence.reconciliation) {
      await reconcileReviewedInvoice(job,source, connection, reviewed.evidence.reconciliation,existing,
        "conflictReconciliation" in reviewed.evidence ? reviewed.evidence.conflictReconciliation : undefined);
      return;
    }
    if (existing) {
      assertQuickBooksCompanyLink("invoice", existing, connection);
      if (savedCreate.success) {
        const recovered = await reconcileQuickBooksInvoiceCreate(savedCreate.data, {
          query: statement => qboQuery(statement,connection.id),
          request: (path,init) => qboRequest(path,init,connection.id),
        }, false);
        if (!recovered || typeof recovered !== "object" || !("Id" in recovered) || recovered.Id !== existing.quickbooksId)
          throw new QuickBooksInvoiceRecoveryHold("The linked QuickBooks invoice differs from the saved original export. Review the existing record.");
        return;
      }
      if (job.action === "create") return;
    }
    if (existing) {
      const payload = { ...await compileInvoice(source, connection, false), Id: existing.quickbooksId, SyncToken: existing.syncToken, sparse: false };
      let result;
      try {
        result = await invoiceRequest("/invoice", { method: "POST", body: JSON.stringify(payload) });
      } catch (error) {
        if (error instanceof QuickBooksRequestError && error.faultCode === "5010") {
          try { await recordStaleInvoiceUpdate(job,source,connection,existing); }
          catch (cause) {
            if (cause instanceof QuickBooksInvoiceRecoveryHold) throw cause;
            throw new QuickBooksInvoiceRecoveryHold("QuickBooks reported a stale invoice. Its latest snapshot could not be read. Review the original record; no update was repeated.");
          }
          throw new QuickBooksInvoiceRecoveryHold("The QuickBooks invoice changed before this update. Review the saved invoice conflict; no update was repeated.");
        }
        if (error instanceof QuickBooksRequestError && error.status === 400 && error.faultType === "ValidationFault" &&
          error.faultCode !== "600" && error.faultCode !== "6140") {
          await db.update(quickbooksSyncJobsTable).set({payload:sql`${quickbooksSyncJobsTable.payload} - ${invoiceCreateStateRecord}`})
            .where(queueClaimCondition(job));
          throw new QuickBooksInvoiceValidationError(error.message);
        }
        throw error;
      }
      const expected = prepareQuickBooksInvoiceCreate(connection,source.id,payload).document;
      if(!sameInvoice(expected,result.Invoice,{id:existing.quickbooksId,taxAmount:source.taxAmount,depositAmount:source.depositAmount,balanceAmount:source.balanceAmount}))
        throw new QuickBooksInvoiceRecoveryHold("QuickBooks returned an invoice that differs from the approved update. Review its original record.");
      await saveOwnedInvoiceMapping(job,source,result.Invoice,connection,existing);
    } else {
      const desired = reviewed?.attempt ?? prepareQuickBooksInvoiceCreate(connection, source.id, await compileInvoice(source, connection, connection.environment === "sandbox"));
      const held = await holdInvoiceCreateAttempt(job, source, desired);
      const attempt = held.attempt;
      const matchesApproval = JSON.stringify(attempt.document) === JSON.stringify(desired.document);
      let posted: unknown;
      try {
        posted = await reconcileQuickBooksInvoiceCreate(attempt, {
          query: (statement) => qboQuery(statement, connection.id),
          request: invoiceRequest,
        }, matchesApproval && held.mayCreate, reviewed?.evidence.nontaxableTaxCode ? Math.round(source.balanceAmount * 100) : undefined);
      } catch (error) {
        if (error instanceof QuickBooksInvoiceValidationError) {
          const queue = quickbooksSyncJobsTable;
          await db.update(queue).set({ payload: sql`${queue.payload} - ${invoiceCreateRecord} - ${invoiceCreateStateRecord}` }).where(and(
            queueClaimCondition(job),eq(queue.entityType, "invoice"), eq(queue.localId, source.id),
            sql`${queue.payload} -> ${invoiceCreateRecord} = ${JSON.stringify(attempt)}::jsonb`,
          ));
        }
        throw error;
      }
      await saveOwnedInvoiceMapping(job,source,posted,connection,undefined,attempt);
      if (!matchesApproval) throw new Error("Recovered the original QuickBooks invoice link. Review the latest changes before retrying this export.");
    }
  } else if (job.entityType === "item") {
    const [source] = await db.select().from(productsTable).where(eq(productsTable.id, job.localId)).limit(1); if (!source) throw new Error("Local product not found");
    throw new Error(`Product ${source.name} needs an approved income-account mapping`);
  } else throw new Error(`Unsupported export entity: ${job.entityType}`);
}

export async function processQuickBooksQueue(reviewedInvoiceQueueId?: string) {
  if ((await getConnection())?.status !== "connected") return;
  const queue = quickbooksSyncJobsTable;
  const now = new Date().toISOString();
  const isGlobalRun = reviewedInvoiceQueueId === undefined;
  if (isGlobalRun) {
    const staleBefore = new Date(Date.now() - 120_000).toISOString();
    // An interrupted create may already exist at the provider. Hold it for reconciliation.
    const staleGeneric=await db.select().from(queue).where(and(
      inArray(queue.entityType, ["customer", "estimate"]),
      eq(queue.status, "processing"),
      lte(queue.startedAt, staleBefore),
    ));
    for(const stale of staleGeneric){
      const saved=genericExportAttempt.safeParse(stale.payload[genericExportRecord]);
      const exact=saved.success&&saved.data.entityType===stale.entityType&&saved.data.localId===stale.localId;
      await db.update(queue).set({status:"failed",
        lastError:exact ? "An earlier export was interrupted. Retry to verify the original approved QuickBooks document."
          : "The interrupted export has no verified accounting approval. Review the source before another export.",
        payload:{...stale.payload,[invoiceRetryDispositionRecord]:exact?"reconcile":"hold"},updatedAt:now,
      }).where(and(queueClaimCondition(stale),sql`${queue.payload} = ${JSON.stringify(stale.payload)}::jsonb`));
    }
    const staleInvoices = await db.select().from(queue).where(and(
      eq(queue.entityType, "invoice"), eq(queue.status, "processing"), lte(queue.startedAt, staleBefore),
    ));
    for (const stale of staleInvoices) {
      const saved = invoiceCreateAttempt.safeParse(stale.payload[invoiceCreateRecord]);
      const prior = stale.payload[invoiceCreateStateRecord];
      const canReconcile = saved.success && (prior === undefined || prior === "prepared" || prior === "unconfirmed");
      const neverSubmitted = canReconcile && prior === "prepared";
      await db.update(queue).set({
        status: "failed",
        lastError: neverSubmitted
          ? "This invoice export stopped before submission. Retry the saved approved invoice; its details will be checked before sending."
          : canReconcile
            ? "This invoice export was interrupted. Retry to check for the original invoice in QuickBooks. An uncertain write will not be repeated."
            : "This interrupted invoice has no verified original create attempt. Review the invoice in QuickBooks before another export; no write was repeated.",
        payload: { ...stale.payload, [invoiceCreateStateRecord]: neverSubmitted ? "prepared" : "unconfirmed",
          [invoiceRetryDispositionRecord]: canReconcile ? "reconcile" : "hold" },
        updatedAt: now,
      }).where(and(
        queueClaimCondition(stale),
        sql`${queue.payload} = ${JSON.stringify(stale.payload)}::jsonb`,
      ));
    }
  }
  const eligible = and(
    inArray(queue.status, ["approved", "retry"]),
    lte(queue.nextAttemptAt, now),
    isGlobalRun ? undefined : and(
      eq(queue.id, reviewedInvoiceQueueId),
      eq(queue.entityType, "invoice"),
      sql`${queue.payload} ? ${reviewedInvoiceRecord}`,
    ),
  );
  const rows = await db.select().from(queue).where(eligible).orderBy(asc(queue.createdAt)).limit(isGlobalRun ? 10 : 1);
  for (const row of rows) {
    const [started] = await db.update(queue).set({
      status: "processing", startedAt: now, attempts: row.attempts + 1, updatedAt: now,
    }).where(and(
      eligible,
      eq(queue.id, row.id),
      eq(queue.status, row.status),
      eq(queue.attempts, row.attempts),
      eq(queue.updatedAt, row.updatedAt),
    )).returning();
    if (!started) continue;
    try {
      await exportJob(started);
      const done = new Date().toISOString();
      const completed = { status: "completed", completedAt: done, lastError: null, updatedAt: done };
      if (["invoice","customer","estimate"].includes(started.entityType)) {
        const [confirmed] = await db.update(queue).set({...completed,payload:sql`${queue.payload} - ${invoiceRetryDispositionRecord}`})
          .where(queueClaimCondition(started)).returning({id:queue.id});
        if (!confirmed) continue;
      } else await db.update(queue).set(completed).where(eq(queue.id, started.id));
      await audit("quickbooks.sync_completed", { entityType: started.entityType, entityId: started.localId });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const retryable = error instanceof GenericExportReviewRequired || error instanceof QuickBooksInvoiceRecoveryHold ? false
        : error instanceof QuickBooksRequestError ? error.status === 429 || error.status >= 500
          : /429|timeout|temporar|network|fetch/i.test(message);
      const status = error instanceof GenericExportReviewRequired && error.approvalRequired ? "pending_approval"
        : retryable && started.attempts <= 5 ? "retry" : "failed";
      const delay = Math.min(60, 2 ** started.attempts) * 60_000;
      const failure = { status, lastError: message, nextAttemptAt: new Date(Date.now() + delay).toISOString(), updatedAt: new Date().toISOString() };
      if (started.entityType === "invoice") {
        await db.transaction(async tx => {
          const [current] = await tx.select().from(queue).where(eq(queue.id,started.id)).for("update");
          if (!sameQueueClaim(current,started)) return;
          const state = current.payload[invoiceCreateStateRecord];
          const saved = invoiceCreateAttempt.safeParse(current.payload[invoiceCreateRecord]);
          let disposition: InvoiceRetryDisposition;
          if (error instanceof QuickBooksInvoiceRecoveryHold || state === "unconfirmed" && !saved.success ||
            state !== undefined && state !== "prepared" && state !== "unconfirmed" ||
            Object.hasOwn(current.payload,invoiceCreateRecord) && !saved.success) disposition = "hold";
          else if (state === "unconfirmed" || saved.success && state === undefined)
            disposition = retryable ? "reconcile" : "hold";
          else disposition = "corrected_validation";
          await tx.update(queue).set({...failure,status:disposition==="hold"?"failed":status,
            payload:{...current.payload,[invoiceRetryDispositionRecord]:disposition}}).where(queueClaimCondition(started));
        });
      } else if (started.entityType==="customer"||started.entityType==="estimate") {
        await db.transaction(async tx=>{
          const [current]=await tx.select().from(queue).where(eq(queue.id,started.id)).for("update");
          if(!sameQueueClaim(current,started))return;
          const saved=genericExportAttempt.safeParse(current.payload[genericExportRecord]);
          const initial=genericExportAttempt.safeParse(started.payload[genericExportRecord]);
          let disposition:InvoiceRetryDisposition="hold";
          if(saved.success&&saved.data.entityType===started.entityType&&saved.data.localId===started.localId) {
            if(saved.data.state==="prepared")disposition="corrected_validation";
            else if(retryable||saved.data.state==="submitting"&&initial.success&&initial.data.state==="prepared")disposition="reconcile";
          }
          await tx.update(queue).set({...failure,status:disposition==="hold"&&status==="retry"?"failed":status,
            payload:{...current.payload,[invoiceRetryDispositionRecord]:disposition}}).where(queueClaimCondition(started));
        });
      } else await db.update(queue).set(failure).where(eq(queue.id, started.id));
      logger.error(safeDiagnostic("qbo_sync_failed", error), "QuickBooks sync failed");
    }
  }
}

export async function importInvoice(quickbooksId: string, connection: ConnectedCompany, context: { deleted?: boolean; payments?: ReadonlyMap<string, unknown> } = {}) {
  const mappings = quickbooksEntityMappingsTable;
  const [link] = await db.select().from(mappings).where(and(
    eq(mappings.entityType, "invoice"), eq(mappings.quickbooksId, quickbooksId), eq(mappings.status, "linked"),
    eq(mappings.realmId, connection.realmId), eq(mappings.environment, connection.environment),
  )).limit(1);
  if (!link) return;
  if (!context.deleted && link.lastError === invoiceDeletedWarning) return;
  const [local] = await db.select().from(invoicesTable).where(eq(invoicesTable.id, link.localId)).limit(1);
  if (!local) return;
  const remote = context.deleted ? null : (await qboRequest(`/invoice/${quickbooksId}`, {}, connection.id)).Invoice;
  if (!context.deleted && remote?.Id !== quickbooksId) throw new Error("QuickBooks returned a different invoice. Local values were preserved.");
  const importedAt = new Date();
  const managedRefund = local.refundedAmount > 0 ? await managedInvoiceRefundState(db, local.id, connection) : null;
  const providerManaged = managedRefund?.managed && managedRefund.amountCents === quickBooksStoredCurrencyCents(local.refundedAmount);
  // Only the immutable reviewed provider path can continue a refund projection.
  // Legacy manually settled/refunded rows keep their original conservative rail.
  const payment = remote ? quickBooksInvoicePaymentState(providerManaged ? { ...local, refundedAmount: 0 } : local, remote, importedAt) : undefined;
  const linked = remote ? quickBooksInvoicePaymentLinks(remote.LinkedTxn) : null;
  let warning: string | null = context.deleted ? invoiceDeletedWarning : linked?.reversal ? invoiceReversalWarning : null;
  if (remote && !/^\d{1,30}$/.test(String(remote.SyncToken ?? ""))) warning = invoiceAllocationWarning;
  let evidence: ReturnType<typeof quickBooksSettlementEvidence> | undefined;
  let currencyBasis: "explicit_transaction_currencies" | "single_currency_preferences_and_explicit_source" | null = null;
  const customer = remote ? await mapping("customer", local.jobId) : undefined;
  if (remote && (!customer || customer.status !== "linked" || customer.realmId !== connection.realmId || customer.environment !== connection.environment || customer.quickbooksId !== remote.CustomerRef?.value)) warning = invoiceAllocationWarning;
  if (remote?.CurrencyRef?.value && remote.CurrencyRef.value !== "USD") warning = invoiceCurrencyWarning;
  if (payment && !warning && payment.status !== "Voided") {
    if (quickBooksStoredCurrencyCents(local.total) !== quickBooksCurrencyCents(remote.TotalAmt)) warning = invoiceAmountWarning;
    else if (!linked) warning = invoiceAllocationWarning;
    else {
      const payments = new Map<string, any>(), credits = new Map<string, any>();
      for (const id of linked.ids) payments.set(id, context.payments?.get(id) ?? (await qboRequest(`/payment/${id}`, {}, connection.id)).Payment);
      for (const candidate of payments.values()) for (const line of candidate?.Line ?? []) for (const ref of line.LinkedTxn ?? []) {
        if (ref.TxnType === "CreditMemo" && quickBooksTransactionId.safeParse(ref.TxnId).success && !credits.has(ref.TxnId))
          credits.set(ref.TxnId, (await qboRequest(`/creditmemo/${ref.TxnId}`, {}, connection.id)).CreditMemo);
      }
      const missingCurrency = !remote.CurrencyRef?.value || [...payments.values(), ...credits.values()].some(row => !row?.CurrencyRef?.value);
      let singleCurrency: string | null = null;
      if (missingCurrency) {
        const preferences = (await qboRequest("/preferences", {}, connection.id)).Preferences;
        let explicitCurrency = remote.CurrencyRef?.value;
        if (!explicitCurrency && preferences?.CurrencyPrefs?.MultiCurrencyEnabled === false && quickBooksTransactionId.safeParse(remote.CustomerRef?.value).success) {
          const freshCustomer = (await qboRequest(`/customer/${remote.CustomerRef.value}`, {}, connection.id)).Customer;
          if (freshCustomer?.Id === remote.CustomerRef.value) explicitCurrency = freshCustomer.CurrencyRef?.value;
        }
        singleCurrency = quickBooksSingleCurrency(preferences, explicitCurrency);
      }
      // Works invoices are USD amounts; they have no per-invoice foreign-currency model.
      evidence = quickBooksSettlementEvidence({ invoice: remote, payments, credits, singleCurrency, expectedCurrency: "USD" });
      currencyBasis = missingCurrency ? "single_currency_preferences_and_explicit_source" : "explicit_transaction_currencies";
      if (evidence.warning) warning = evidence.warning;
    }
  }
  if (!warning && !payment) return;
  const now = importedAt.toISOString();
  return db.transaction(async tx=>{
    await tx.execute(sql`SELECT pg_advisory_xact_lock(1959031411)`);
    const [current]=await tx.select().from(quickbooksConnectionsTable).where(eq(quickbooksConnectionsTable.id,connection.id)).for("update");
    if(!current||current.status!=="connected"||current.realmId!==connection.realmId||current.environment!==connection.environment)throw new Error("The QuickBooks company changed during payment reconciliation. Local values were preserved.");
    // Match the ordinary edit order: job then invoice. The canonical projection,
    // rather than a millisecond timestamp alone, detects every intervening writer.
    const [currentJob] = await tx.select({ id: jobsTable.id }).from(jobsTable).where(eq(jobsTable.id, local.jobId)).for("update");
    const [currentInvoice] = await tx.select().from(invoicesTable).where(eq(invoicesTable.id, local.id)).for("update");
    if (!currentJob || !currentInvoice || cutoverHash(currentInvoice) !== cutoverHash(local))
      throw new Error("The local invoice changed during payment reconciliation. Its saved values were preserved; refresh the accounting source.");
    const [currentLink]=await tx.select().from(mappings).where(eq(mappings.id,link.id)).for("update");
    if(!currentLink||currentLink.localId!==local.id||currentLink.quickbooksId!==quickbooksId||currentLink.realmId!==connection.realmId||currentLink.environment!==connection.environment||currentLink.status!=="linked")throw new Error("The invoice mapping changed during payment reconciliation. Review the link before importing.");
    if (customer && !warning) {
      const [currentCustomer] = await tx.select().from(mappings).where(eq(mappings.id, customer.id)).for("update");
      if (!currentCustomer || currentCustomer.entityType !== "customer" || currentCustomer.localId !== local.jobId || currentCustomer.status !== "linked" || currentCustomer.realmId !== connection.realmId || currentCustomer.environment !== connection.environment || currentCustomer.quickbooksId !== remote?.CustomerRef?.value)
        throw new Error("The customer mapping changed during payment reconciliation. Review the link before importing.");
    }
    if (!context.deleted && (currentLink.lastError === invoiceDeletedWarning || isStaleQuickBooksInvoiceVersion(remote?.SyncToken, currentLink.syncToken))) return;
    const scope = { quickbooksId, realmId: connection.realmId, environment: connection.environment };
    if (warning) {
      if (currentLink.lastError === warning) return;
      await tx.update(mappings).set({ lastError: warning, updatedAt: now }).where(eq(mappings.id, currentLink.id));
      await audit("quickbooks.invoice_outcome_needs_review", { entityType: "invoice", entityId: local.id, details: { ...scope, reason: warning } }, tx);
      return;
    }
    if (!payment || !remote || payment.status !== "Voided" && (!evidence || evidence.warning)) return;
    // Only a durable proof of the exact locked row can distinguish a local Notes
    // save from a financial edit after synchronization.
    if (hasConcurrentQuickBooksInvoiceChanges(local.updatedAt, currentLink.lastSyncedAt, remote.MetaData?.LastUpdatedTime) &&
      hasConcurrentQuickBooksInvoiceChanges(await invoiceFinancialEditTime(tx, currentInvoice), currentLink.lastSyncedAt, remote.MetaData?.LastUpdatedTime)) {
      await recordInvoiceConflict(tx, currentInvoice, connection, currentLink, remote, now, "concurrent_import");
      return;
    }
    const projection = payment.status === "Voided"
      ? { status: "Voided", paidAmount: 0, creditedAmount: 0, balanceAmount: 0, paidAt: null, paymentReference: local.paymentReference }
      : { ...payment, paidAmount: evidence!.cashCents! / 100, creditedAmount: evidence!.creditCents! / 100,
        paidAt: evidence!.paidAt ?? null, paymentReference: evidence!.paymentReference! };
    const settlements = evidence?.settlements ?? [];
    const evidenceFingerprint = fingerprint({ scope, projection, currency: evidence?.currency ?? null, settlements });
    const log = auditEventsTable;
    const [saved] = await tx.select({ id: log.id }).from(log).where(and(eq(log.action, "quickbooks.invoice_payment_imported"), eq(log.entityId, local.id),
      sql`${log.details}->>'evidenceFingerprint' = ${evidenceFingerprint}`)).limit(1);
    const moneyFields = new Set(["total", "paidAmount", "creditedAmount", "balanceAmount"]);
    const unchanged = Object.entries(projection).every(([key, value]) => moneyFields.has(key)
      ? quickBooksStoredCurrencyCents((local as any)[key]) === quickBooksCurrencyCents(value)
      : (local as any)[key] === value);
    const [updated] = await tx.update(invoicesTable).set({ ...projection, ...(unchanged ? {} : { updatedAt: now }) })
      .where(and(eq(invoicesTable.id, local.id), eq(invoicesTable.updatedAt, local.updatedAt)))
      .returning({ id: invoicesTable.id });
    if (!updated) throw new Error("The local invoice changed during payment reconciliation. Retry the sync.");
    const refundState = providerManaged ? await managedInvoiceRefundState(tx, local.id, connection) : null;
    await tx.update(mappings).set({ syncToken: String(remote.SyncToken ?? link.syncToken), fingerprint: fingerprint(remote), lastError: refundState?.reviewRequired ? invoiceRefundSourceWarning : null, ...(unchanged ? {} : { lastSyncedAt: now }), updatedAt: now }).where(eq(mappings.id, link.id));
    if (!saved) await audit("quickbooks.invoice_payment_imported", { entityType: "invoice", entityId: local.id, details: {
      ...scope, connectionId: connection.id, customerId: remote.CustomerRef?.value ?? null, evidenceFingerprint, currency: evidence?.currency ?? null, currencyBasis,
      before: { status: local.status, paidAmount: local.paidAmount, creditedAmount: local.creditedAmount, balanceAmount: local.balanceAmount, refundedAmount: local.refundedAmount },
      after: projection, settlements,
    } }, tx);
    return { verified: true as const, invoiceId: local.id, quickbooksId, remoteFingerprint: cutoverHash(remote), evidenceFingerprint,
      cashCents: evidence?.cashCents ?? 0, creditCents: evidence?.creditCents ?? 0, balanceCents: quickBooksCurrencyCents(remote.Balance), currency: evidence?.currency ?? null };
  });
}

export async function importDeletedQuickBooksPayment(id: string, connection: ConnectedCompany) {
  const invoiceIds = await db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(1959031411)`);
    const [current] = await tx.select().from(quickbooksConnectionsTable).where(eq(quickbooksConnectionsTable.id, connection.id)).for("update");
    if (!current || current.status !== "connected" || current.realmId !== connection.realmId || current.environment !== connection.environment)
      throw new Error("The QuickBooks company changed during payment reconciliation. Local values were preserved.");
    const log = auditEventsTable;
    const scope = and(sql`${log.details}->>'realmId' = ${connection.realmId}`, sql`${log.details}->>'environment' = ${connection.environment}`);
    const ids = await retainedPaymentInvoiceIds(tx, id, connection);
    const [observed] = await tx.select({ id: log.id }).from(log).where(and(scope, eq(log.action, "quickbooks.payment_deletion_observed"), eq(log.entityId, id))).limit(1);
    if (!observed) await audit("quickbooks.payment_deletion_observed", { entityType: "quickbooks_payment", entityId: id, details: {
      realmId: connection.realmId, environment: connection.environment, priorInvoiceIds: ids,
      outcome: ids.length ? "verify_current_invoice_balances" : "invoice_relationship_requires_review",
    } }, tx);
    return ids;
  });
  // Reads happen after releasing the transaction/connection locks, including token refresh.
  for (const invoiceId of invoiceIds) await importInvoice(invoiceId, connection);
}

async function retainedPaymentInvoiceIds(tx: Transaction, id: string, connection: ConnectedCompany) {
  const log = auditEventsTable;
  const rows = await tx.selectDistinct({ quickbooksId: sql<string>`${log.details}->>'quickbooksId'` }).from(log).where(and(
    sql`${log.details}->>'realmId' = ${connection.realmId}`, sql`${log.details}->>'environment' = ${connection.environment}`,
    eq(log.action, "quickbooks.invoice_payment_imported"),
    or(sql`${log.details}->'settlements' @> ${JSON.stringify([{ paymentId: id }])}::jsonb`, sql`${log.details}->'payments' @> ${JSON.stringify([{ id }])}::jsonb`),
  ));
  return rows.flatMap(row => quickBooksTransactionId.safeParse(row.quickbooksId).success ? [row.quickbooksId] : []);
}
export async function previousQuickBooksPaymentInvoiceIds(id: string, connection: ConnectedCompany) {
  return db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(1959031411)`);
    const [current] = await tx.select().from(quickbooksConnectionsTable).where(eq(quickbooksConnectionsTable.id, connection.id)).for("update");
    if (!current || current.status !== "connected" || current.realmId !== connection.realmId || current.environment !== connection.environment)
      throw new Error("The QuickBooks company changed during payment reconciliation. Local values were preserved.");
    return retainedPaymentInvoiceIds(tx, id, connection);
  });
}
export async function importQuickBooksPayment(id: string, connection: ConnectedCompany, suppliedPayment?: unknown) {
  const payment = suppliedPayment ?? (await qboRequest(`/payment/${id}`, {}, connection.id)).Payment;
  const affected = new Set([...quickBooksPaymentInvoiceIds(payment), ...await previousQuickBooksPaymentInvoiceIds(id, connection)]);
  for (const invoiceId of affected) await importInvoice(invoiceId, connection, { payments: new Map([[id, payment]]) });
}

export async function processWebhookInbox() {
  const connection = await getConnection();
  if (connection?.status !== "connected") return;
  const inbox = quickbooksWebhookEventsTable;
  const events = await db.select().from(inbox).where(and(
    eq(inbox.status, "received"), eq(inbox.realmId, connection.realmId),
  )).limit(25);
  for (const event of events) {
    try {
      for (const change of quickBooksWebhookChanges(event.payload, connection.realmId)) {
        if (change.entity === "RefundReceipt" || change.entity === "CreditMemo") {
          await importCustomerSettlement(change.entity, change.id, connection, { deleted: change.deleted, observation: "signed_webhook" });
          if (change.entity === "CreditMemo") await refreshCreditMemoInvoices(change.id, connection);
          continue;
        }
        if (change.entity === "Invoice") {
          await importInvoice(change.id, connection, { deleted: change.deleted });
          continue;
        }
        if (change.deleted) { await importDeletedQuickBooksPayment(change.id, connection); continue; }
        await importQuickBooksPayment(change.id, connection);
      }
      await db.update(quickbooksWebhookEventsTable).set({ status: "processed", processedAt: new Date().toISOString() }).where(eq(quickbooksWebhookEventsTable.id, event.id));
    } catch (error) { await db.update(quickbooksWebhookEventsTable).set({ status: "failed", lastError: error instanceof Error ? error.message : String(error) }).where(eq(quickbooksWebhookEventsTable.id, event.id)); }
  }
}

const lastCdcRuns = new Map<string, { connectionId: string; startedAt: number }>();
const lastSettlementRuns = new Map<string, { connectionId: string; startedAt: number }>();
export async function refreshCreditMemoInvoices(id: string, connection: ConnectedCompany) {
  const log = auditEventsTable;
  const rows = await db.selectDistinct({ quickbooksId: sql<string>`${log.details}->>'quickbooksId'` }).from(log).where(and(
    eq(log.action, "quickbooks.invoice_payment_imported"), sql`${log.details}->>'realmId' = ${connection.realmId}`, sql`${log.details}->>'environment' = ${connection.environment}`,
    sql`${log.details}->'settlements' @> ${JSON.stringify([{ id, kind: "credit" }])}::jsonb`)).limit(1001);
  if (rows.length > 1000) throw new Error("This credit memo has more retained invoice links than the current review limit. The earlier checkpoint was retained.");
  for (const row of rows) if (quickBooksTransactionId.safeParse(row.quickbooksId).success) await importInvoice(row.quickbooksId, connection);
}
export async function pollCustomerSettlementChanges() {
  const connection = await getConnection(); if (connection?.status !== "connected") return;
  const startedAt = Date.now(), key = workspaceScopeKey(), previous = lastSettlementRuns.get(key);
  if (previous?.connectionId === connection.id && startedAt - previous.startedAt < 5 * 60_000) return;
  lastSettlementRuns.set(key, { connectionId: connection.id, startedAt });
  const changedSince = connection.lastSettlementCdcAt ?? new Date(startedAt - 24 * 60 * 60_000).toISOString();
  if (!Number.isFinite(Date.parse(changedSince)) || Date.parse(changedSince) < startedAt - 30 * 86400000) throw new Error("The refund/credit source window exceeds Intuit's 30-day recovery limit. Its checkpoint was retained; review older exact source IDs.");
  const response = await qboRequest(`/cdc?entities=RefundReceipt,CreditMemo&changedSince=${encodeURIComponent(changedSince)}`, {}, connection.id);
  for (const change of quickBooksSettlementCdcChanges(response)) {
    if (Date.now() - startedAt > 120000) throw new Error("The bounded refund/credit pass ended before completion. Its checkpoint was retained for recovery.");
    await importCustomerSettlement(change.entityType, change.id, connection, { deleted: change.deleted, observation: "change_data_capture" });
    if (change.entityType === "CreditMemo") await refreshCreditMemoInvoices(change.id, connection);
  }
  await db.update(quickbooksConnectionsTable).set({ lastSettlementCdcAt: new Date(startedAt).toISOString(), updatedAt: new Date().toISOString() }).where(and(
    eq(quickbooksConnectionsTable.id, connection.id), eq(quickbooksConnectionsTable.status, "connected"), eq(quickbooksConnectionsTable.realmId, connection.realmId), eq(quickbooksConnectionsTable.environment, connection.environment),
    or(sql`${quickbooksConnectionsTable.lastSettlementCdcAt} is null`, lte(quickbooksConnectionsTable.lastSettlementCdcAt, new Date(startedAt).toISOString()))));
}
export async function pollChanges() {
  const connection = await getConnection();
  if (connection?.status !== "connected") return;
  const startedAt = Date.now();
  const scope = workspaceScopeKey();
  const lastCdcRun = lastCdcRuns.get(scope);
  if (lastCdcRun?.connectionId === connection.id && startedAt - lastCdcRun.startedAt < 5 * 60_000) return;
  lastCdcRuns.set(scope, { connectionId: connection.id, startedAt });
  const changedSince = connection.lastCdcAt ?? new Date(startedAt - 24 * 60 * 60_000).toISOString();
  const result = await qboRequest(`/cdc?entities=Invoice,Payment&changedSince=${encodeURIComponent(changedSince)}`, {}, connection.id);
  const changes = quickBooksCdcInvoiceChanges(result);
  for (const invoiceId of changes.deletedInvoiceIds) await importInvoice(invoiceId, connection, { deleted: true });
  for (const id of changes.deletedPaymentIds) await importDeletedQuickBooksPayment(id, connection);
  for (const id of changes.changedPaymentIds) for (const invoiceId of await previousQuickBooksPaymentInvoiceIds(id, connection)) changes.invoiceIds.add(invoiceId);
  for (const invoiceId of changes.invoiceIds) await importInvoice(invoiceId, connection, { payments: changes.payments.get(invoiceId) });
  const now = new Date().toISOString();
  await db.update(quickbooksConnectionsTable).set({ lastCdcAt: new Date(startedAt).toISOString(), lastSyncAt: now, updatedAt: now })
    .where(and(eq(quickbooksConnectionsTable.id, connection.id), eq(quickbooksConnectionsTable.status, "connected"),
      or(sql`${quickbooksConnectionsTable.lastCdcAt} is null`, lte(quickbooksConnectionsTable.lastCdcAt, new Date(startedAt).toISOString())),
    ));
}

const timers = new Map<string, NodeJS.Timeout>();
export function stopQuickBooksWorker() {
  const key = workspaceScopeKey();
  const timer = timers.get(key);
  if (timer) clearInterval(timer);
  timers.delete(key);
}
export function startQuickBooksWorker() {
  const key = workspaceScopeKey();
  if (timers.has(key)) return;
  const timer = setInterval(() =>
    withWorkspaceConnection(() => Promise.all([processQuickBooksQueue(), processWebhookInbox(), pollChanges(), pollCustomerSettlementChanges()]))
      .catch((error) => logger.error(safeDiagnostic("qbo_worker_failed", error), "QuickBooks worker failed")), 30_000);
  timers.set(key, timer);
  timer.unref();
}
