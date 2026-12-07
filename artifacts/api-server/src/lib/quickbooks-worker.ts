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
import { invoiceCreateAttempt, invoiceCreateRecord, invoiceCreateRequestId, prepareQuickBooksInvoiceCreate, QuickBooksInvoiceValidationError, reconcileQuickBooksInvoiceCreate } from "./quickbooks-invoice-create";
import { quickBooksCdcInvoiceChanges, quickBooksPaymentInvoiceIds } from "./quickbooks-cdc";
import { invoiceReviewFingerprint, isReviewedInvoiceAmount, reviewedInvoiceApproval, reviewedInvoiceRecord, reviewedInvoicesAvailable, verifyClassicInvoiceTax, verifyExistingInvoice, verifyInvoiceDiscountAccount, verifyInvoiceReviewCompany, type InvoiceReviewInput } from "./quickbooks-invoice-review";
import { assertGenericExportCompany, genericExportAttempt, genericExportRecord, GenericExportReviewRequired, prepareGenericExport, reconcileGenericExport } from "./quickbooks-generic-export";
import { costEntities, processQueuedJobCost } from "./job-accounting";
import { verifiedProjectForJob } from "./quickbooks-projects";
import { assertCutoverInvoiceSubmission } from "./job-cutover-invoices";
import { assertCutoverProviderJobAllowed } from "./job-cutover";
import { cutoverHash } from "./cutover-hash";
import { observeQuickBooksPoll } from "./quickbooks-poll-observation";
import { hasConcurrentQuickBooksInvoiceChanges } from "./quickbooks-invoice-conflict";
import {
  invoiceAllocationWarning, invoiceAmountWarning, invoiceDeletedWarning, invoiceReversalWarning, isStaleQuickBooksInvoiceVersion,
  quickBooksCashEvidence, quickBooksCurrencyCents, quickBooksInvoicePaymentLinks, quickBooksTransactionId,
} from "./quickbooks-payment-evidence";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type QueueJob = typeof quickbooksSyncJobsTable.$inferSelect;
class InvoiceAccountingReviewRequired extends Error {}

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
  const parsed = genericExportAttempt.safeParse(job.payload[genericExportRecord]);
  if (!parsed.success || parsed.data.entityType !== job.entityType || parsed.data.localId !== job.localId)
    throw new GenericExportReviewRequired("This customer or estimate needs a fresh owner approval with a frozen QuickBooks document.", true);
  const attempt = parsed.data;
  const connection = await getConnection();
  if (!connection) throw new GenericExportReviewRequired("Restore the approved QuickBooks connection before exporting.");
  assertGenericExportCompany(attempt, connection);
  const provider = { query: (statement: string) => qboQuery(statement, attempt.connectionId),
    request: (path: string, init?: RequestInit) => qboRequest(path, init, attempt.connectionId) };
  await reconcileGenericExport(attempt, provider, async () => {
    await db.transaction(async tx => {
      if(job.entityType==="customer"){
        await tx.select({id:jobsTable.id}).from(jobsTable).where(eq(jobsTable.id,job.localId)).for("update");
        await assertCutoverProviderJobAllowed(tx,job.localId);
      }
      const [current] = await tx.select().from(quickbooksSyncJobsTable).where(eq(quickbooksSyncJobsTable.id, job.id)).for("update");
      const saved = genericExportAttempt.safeParse(current?.payload[genericExportRecord]);
      if (!saved.success || current?.status !== "processing" || saved.data.state !== "prepared" || JSON.stringify(saved.data) !== JSON.stringify(attempt))
        throw new GenericExportReviewRequired("Another attempt already claimed this approved QuickBooks document. Reconcile it before retrying.");
      await tx.update(quickbooksSyncJobsTable).set({ payload: { ...current.payload, [genericExportRecord]: { ...attempt, state: "submitting" } }, updatedAt: new Date().toISOString() }).where(eq(quickbooksSyncJobsTable.id, job.id));
    });
  }, async remote => {
    await db.transaction(async tx => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(1959031411)`);
      const [company] = await tx.select().from(quickbooksConnectionsTable).where(eq(quickbooksConnectionsTable.id, attempt.connectionId)).for("update");
      if (!company) throw new GenericExportReviewRequired("The QuickBooks connection changed after submission. Reconcile the original company.");
      assertGenericExportCompany(attempt, company);
      const [current] = await tx.select().from(quickbooksSyncJobsTable).where(eq(quickbooksSyncJobsTable.id, job.id)).for("update");
      const saved = genericExportAttempt.parse(current?.payload[genericExportRecord]);
      if (saved.requestId !== attempt.requestId || saved.connectionId !== attempt.connectionId)
        throw new GenericExportReviewRequired("The approved export changed during submission. Reconcile it before proceeding.");
      const [link] = await tx.select().from(quickbooksEntityMappingsTable).where(and(eq(quickbooksEntityMappingsTable.entityType, attempt.entityType), eq(quickbooksEntityMappingsTable.localId, attempt.localId))).for("update");
      if (link && (link.quickbooksId !== String(remote.Id) || link.realmId !== attempt.realmId || link.environment !== attempt.environment))
        throw new GenericExportReviewRequired("The local mapping changed after submission. Reconcile the original QuickBooks document.");
      const now = new Date().toISOString();
      const fields = { quickbooksId: String(remote.Id), syncToken: String(remote.SyncToken ?? "0"), fingerprint: fingerprint(remote), realmId: attempt.realmId, environment: attempt.environment, status: "linked", lastSyncedAt: now, updatedAt: now };
      if (link) await tx.update(quickbooksEntityMappingsTable).set(fields).where(eq(quickbooksEntityMappingsTable.id, link.id));
      else await tx.insert(quickbooksEntityMappingsTable).values({ id: randomUUID(), entityType: attempt.entityType, localId: attempt.localId, createdAt: now, ...fields });
      await tx.update(quickbooksSyncJobsTable).set({ payload: { ...current.payload, [genericExportRecord]: { ...saved, state: "confirmed", remoteId: String(remote.Id) } }, updatedAt: now }).where(eq(quickbooksSyncJobsTable.id, job.id));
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
    const [current] = await tx.select({ updatedAt: invoicesTable.updatedAt }).from(invoicesTable)
      .where(eq(invoicesTable.id, source.id)).for("update");
    if (current?.updatedAt !== source.updatedAt) throw new Error("The invoice changed before export. Review it and retry.");

    const queue = quickbooksSyncJobsTable;
    const [prior] = await tx.select({ payload: queue.payload }).from(queue).where(and(
      eq(queue.entityType, "invoice"), eq(queue.localId, source.id), sql`${queue.payload} ? ${invoiceCreateRecord}`,
    )).limit(1);
    if (prior) {
      const attempt = invoiceCreateAttempt.parse(prior.payload[invoiceCreateRecord]);
      if (attempt.requestId !== desired.requestId) throw new Error("The first invoice export belongs to a different QuickBooks company. Reconcile before exporting.");
      return attempt;
    }

    const [held] = await tx.update(queue).set({ payload: { ...job.payload, [invoiceCreateRecord]: desired } })
      .where(and(eq(queue.id, job.id), eq(queue.status, "processing"))).returning({ id: queue.id });
    if (!held) throw new Error("The invoice export is no longer being processed. Review the queue and retry.");
    return desired;
  });
}

async function saveCreatedInvoiceMapping(localId: string, entity: any, company: Pick<typeof quickbooksConnectionsTable.$inferSelect, "realmId" | "environment">) {
  const now = new Date().toISOString();
  const [created] = await db.insert(quickbooksEntityMappingsTable).values({
    id: randomUUID(), entityType: "invoice", localId, quickbooksId: String(entity.Id),
    realmId: company.realmId, environment: company.environment, status: "linked", syncToken: String(entity.SyncToken ?? "0"),
    fingerprint: fingerprint(entity), lastSyncedAt: now, createdAt: now, updatedAt: now,
  }).onConflictDoNothing().returning({ id: quickbooksEntityMappingsTable.id });
  if (created) return;
  const current = await mapping("invoice", localId);
  if (!current || current.quickbooksId !== String(entity.Id)) throw new Error("The invoice mapping changed during export. Review it in QuickBooks.");
  assertQuickBooksCompanyLink("invoice", current, company);
}

type InvoiceSource = typeof invoicesTable.$inferSelect;
type ConnectedCompany = NonNullable<Awaited<ReturnType<typeof getConnection>>>;

async function compileInvoice(
  source: InvoiceSource,
  connection: ConnectedCompany,
  allowDiscount: boolean,
  taxSelection?: ReadonlySet<string> | "existing",
  allowExistingDeposit = false,
) {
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
) {
  const cutoverEvidence=await db.transaction(tx=>assertCutoverInvoiceSubmission(tx,source,false));
  if (!reviewedInvoicesAvailable(connection))
    throw new Error("Reviewed invoice accounting is unavailable for this invoice and QuickBooks company.");
  if (["Credited", "Refunded", "Voided"].includes(source.status) || source.refundedAmount !== 0 ||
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
  const existing = await mapping("invoice", source.id);
  if (existing) {
    assertQuickBooksCompanyLink("invoice", existing, connection);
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
  const evidence = { customer: company.customer, discountAccount, tax, reconciliation, ...(cutoverEvidence?{migrationCutover:cutoverEvidence}:{}) };
  const fingerprint = invoiceReviewFingerprint(connection, source, choice, attempt.document, evidence);
  return { fingerprint, attempt, evidence, companyName: connection.companyName, realmId: connection.realmId,
    total: source.total, discount: source.discountAmount, tax: source.taxAmount, deposit: source.depositAmount, balance: source.balanceAmount };
}

async function reconcileReviewedInvoice(source: InvoiceSource, company: ConnectedCompany, invoice: { invoiceId: string; syncToken: string }) {
  await db.transaction(async (tx) => {
    await tx.select({id:jobsTable.id}).from(jobsTable).where(eq(jobsTable.id,source.jobId)).for("update");
    const [current] = await tx.select({ updatedAt: invoicesTable.updatedAt }).from(invoicesTable).where(eq(invoicesTable.id, source.id)).for("update");
    if (current?.updatedAt !== source.updatedAt) throw new Error("The local invoice changed before linking. Review it again.");
    const key = JSON.stringify(["invoice", company.environment, company.realmId, invoice.invoiceId]);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
    const links = quickbooksEntityMappingsTable;
    const matches = await tx.select().from(links).where(and(eq(links.entityType, "invoice"), or(
      eq(links.localId, source.id),
      and(eq(links.environment, company.environment), eq(links.realmId, company.realmId), eq(links.quickbooksId, invoice.invoiceId)),
    )));
    if (matches.some((link) => link.localId !== source.id || link.quickbooksId !== invoice.invoiceId))
      throw new Error("The QuickBooks invoice has a conflicting local link. Reconcile the conflicting mapping first.");
    const currentLink = matches[0];
    if (currentLink) assertQuickBooksCompanyLink("invoice", currentLink, company);
    const now = new Date().toISOString();
    const values = { quickbooksId: invoice.invoiceId, syncToken: invoice.syncToken, realmId: company.realmId,
      environment: company.environment, status: "linked", lastSyncedAt: now, updatedAt: now };
    if (currentLink) await tx.update(links).set(values).where(eq(links.id, currentLink.id));
    else await tx.insert(links).values({ id: randomUUID(), localId: source.id, entityType: "invoice", createdAt: now, ...values });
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
    const [source] = await db.select().from(invoicesTable).where(eq(invoicesTable.id, job.localId)).limit(1);
    if (!source) throw new Error("Local invoice not found");
    const connection = await getConnection();
    if (connection?.status !== "connected") throw new Error("QuickBooks is not connected");
    let approvedCutover:unknown=job.payload.migrationCutoverApproval;
    const invoiceRequest=async(path:string,init?:RequestInit)=>{
      if(init?.method?.toUpperCase()==="POST")await db.transaction(async tx=>{
        await tx.execute(sql`SELECT pg_advisory_xact_lock(1959031411)`);
        const [currentCompany]=await tx.select().from(quickbooksConnectionsTable).where(eq(quickbooksConnectionsTable.id,connection.id)).for("share");
        if(currentCompany?.status!=="connected"||currentCompany.realmId!==connection.realmId||currentCompany.environment!==connection.environment)throw new Error("The approved QuickBooks company changed before invoice submission.");
        const proof=await assertCutoverInvoiceSubmission(tx,source,false);
        if(proof&&(approvedCutover===undefined||cutoverHash({...proof,company:{connectionId:connection.id,realmId:connection.realmId,environment:connection.environment}})!==cutoverHash(approvedCutover)))throw new Error("The imported-job billing scope or connected company changed after invoice approval. Review the current invoice before any accounting write.");
        await assertCutoverInvoiceSubmission(tx,source,true);
      });
      return qboRequest(path,init,connection.id);
    };
    const existing = await mapping("invoice", source.id);
    const accountingReview = reviewedInvoiceApproval.safeParse(job.payload[reviewedInvoiceRecord]);
    if (!accountingReview.success) {
      // Old generic approvals never authorized a human-readable accounting
      // preview. They may recover an exact prior create, but cannot write again.
      const saved = invoiceCreateAttempt.safeParse(job.payload[invoiceCreateRecord]);
      if (job.payload[reviewedInvoiceRecord] !== undefined || !saved.success)
        throw new InvoiceAccountingReviewRequired("This earlier invoice approval needs an owner accounting preview and approval. No QuickBooks write was attempted.");
      if (saved.data.requestId !== invoiceCreateRequestId(connection, source.id))
        throw new InvoiceAccountingReviewRequired("The saved invoice export belongs to a different QuickBooks company. Reconcile the original company before approving anything new.");
      if (existing) assertQuickBooksCompanyLink("invoice", existing, connection);
      const recovered = await reconcileQuickBooksInvoiceCreate(saved.data, {
        query: statement => qboQuery(statement, connection.id),
        request: async () => { throw new Error("Legacy invoice recovery cannot write to QuickBooks."); },
      }, false);
      if (existing && (!recovered || typeof recovered !== "object" || !("Id" in recovered) || recovered.Id !== existing.quickbooksId))
        throw new InvoiceAccountingReviewRequired("The saved QuickBooks invoice conflicts with its local link. Reconcile before approving an export.");
      await saveCreatedInvoiceMapping(source.id, recovered, connection);
      if (job.payload.updatedAt !== source.updatedAt)
        throw new InvoiceAccountingReviewRequired("Recovered the earlier QuickBooks invoice without changing it. Review and approve the current local invoice before any further accounting action.");
      return;
    }
    if (existing && !accountingReview.data.request.existingInvoiceId) {
      if (!reviewedInvoicesAvailable(connection)) throw new Error("Reviewed invoice accounting is disabled for this QuickBooks company.");
      assertQuickBooksCompanyLink("invoice", existing, connection);
      const savedAttempt = invoiceCreateAttempt.safeParse(job.payload[invoiceCreateRecord]);
      if (!savedAttempt.success) throw new Error("The invoice already has a QuickBooks link. Review that existing invoice.");
      if (savedAttempt.data.requestId !== invoiceCreateRequestId(connection, source.id))
        throw new Error("The saved invoice export belongs to a different QuickBooks company. Reconcile the original company before retrying.");
      const recovered = await reconcileQuickBooksInvoiceCreate(savedAttempt.data, {
        query: (statement) => qboQuery(statement, connection.id), request: (path, init) => qboRequest(path, init, connection.id),
      }, false);
      if (!recovered || typeof recovered !== "object" || !("Id" in recovered) || recovered.Id !== existing.quickbooksId)
        throw new Error("The saved QuickBooks invoice differs from the approved export. Reconcile it before retrying.");
      return;
    }
    const reviewed = await prepareReviewedInvoice(source, connection, accountingReview.data.request);
    if (reviewed.fingerprint !== accountingReview.data.fingerprint)
      throw new Error("The invoice or QuickBooks accounting details changed after approval. Review them again.");
    if(reviewed?.evidence&&"migrationCutover"in reviewed.evidence)approvedCutover={...reviewed.evidence.migrationCutover,company:{connectionId:connection.id,realmId:connection.realmId,environment:connection.environment}};
    if (reviewed?.evidence.reconciliation) {
      await reconcileReviewedInvoice(source, connection, reviewed.evidence.reconciliation);
      return;
    }
    {
      const desired = reviewed.attempt;
      const attempt = await holdInvoiceCreateAttempt(job, source, desired);
      const matchesApproval = JSON.stringify(attempt.document) === JSON.stringify(desired.document);
      let posted: unknown;
      try {
        posted = await reconcileQuickBooksInvoiceCreate(attempt, {
          query: (statement) => qboQuery(statement, connection.id),
          request: invoiceRequest,
        }, matchesApproval);
      } catch (error) {
        if (error instanceof QuickBooksInvoiceValidationError) {
          const queue = quickbooksSyncJobsTable;
          await db.update(queue).set({ payload: sql`${queue.payload} - ${invoiceCreateRecord}` }).where(and(
            eq(queue.entityType, "invoice"), eq(queue.localId, source.id),
            sql`${queue.payload} -> ${invoiceCreateRecord} = ${JSON.stringify(attempt)}::jsonb`,
          ));
        }
        throw error;
      }
      await saveCreatedInvoiceMapping(source.id, posted, connection);
      if (!matchesApproval) throw new Error("Recovered the original QuickBooks invoice link. Review the latest changes before retrying this export.");
    }
  } else if (job.entityType === "item") {
    const [source] = await db.select().from(productsTable).where(eq(productsTable.id, job.localId)).limit(1); if (!source) throw new Error("Local product not found");
    throw new Error(`Product ${source.name} needs an approved income-account mapping`);
  } else throw new Error(`Unsupported export entity: ${job.entityType}`);
}

export async function processQuickBooksQueue() {
  if ((await getConnection())?.status !== "connected") return;
  const now = new Date().toISOString();
  // A killed worker may have submitted remotely but not saved its mapping. Keep
  // its immutable attempt and require reconciliation before any further write.
  await db.update(quickbooksSyncJobsTable).set({ status: "failed", lastError: "An earlier export was interrupted. Retry to reconcile its original QuickBooks record; an unconfirmed create will not be resubmitted.", updatedAt: now })
    .where(and(inArray(quickbooksSyncJobsTable.entityType, ["customer", "estimate"]), eq(quickbooksSyncJobsTable.status, "processing"), lte(quickbooksSyncJobsTable.startedAt, new Date(Date.now() - 120_000).toISOString())));
  const rows = await db.select().from(quickbooksSyncJobsTable).where(and(inArray(quickbooksSyncJobsTable.status, ["approved", "retry"]), lte(quickbooksSyncJobsTable.nextAttemptAt, now))).orderBy(asc(quickbooksSyncJobsTable.createdAt)).limit(10);
  for (const row of rows) {
    const started = await db.update(quickbooksSyncJobsTable).set({ status: "processing", startedAt: now, attempts: row.attempts + 1, updatedAt: now }).where(and(eq(quickbooksSyncJobsTable.id, row.id), inArray(quickbooksSyncJobsTable.status, ["approved", "retry"]))).returning(); if (!started.length) continue;
    try { await exportJob(row); const done = new Date().toISOString(); await db.update(quickbooksSyncJobsTable).set({ status: "completed", completedAt: done, lastError: null, updatedAt: done }).where(eq(quickbooksSyncJobsTable.id, row.id)); await audit("quickbooks.sync_completed", { entityType: row.entityType, entityId: row.localId }); }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const reviewRequired = error instanceof InvoiceAccountingReviewRequired || error instanceof GenericExportReviewRequired;
      const retryable = reviewRequired ? false : error instanceof QuickBooksRequestError ? error.status === 429 || error.status >= 500 : /429|timeout|temporar|network|fetch/i.test(message);
      const needsApproval = error instanceof InvoiceAccountingReviewRequired || error instanceof GenericExportReviewRequired && error.approvalRequired;
      const status = needsApproval ? "pending_approval" : retryable && row.attempts < 5 ? "retry" : "failed";
      const delay = Math.min(60, 2 ** (row.attempts + 1)) * 60_000;
      await db.update(quickbooksSyncJobsTable).set({ status, lastError: message, nextAttemptAt: new Date(Date.now() + delay).toISOString(), updatedAt: new Date().toISOString() }).where(eq(quickbooksSyncJobsTable.id, row.id));
      logger.error(safeDiagnostic("qbo_sync_failed", error), "QuickBooks sync failed");
    }
  }
}

type InvoiceImportContext = { deleted?: boolean; payments?: ReadonlyMap<string, unknown> };

export async function importInvoice(quickbooksId: string, connection: ConnectedCompany, context: InvoiceImportContext = {}) {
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
  const payment = remote ? quickBooksInvoicePaymentState(local, remote, importedAt) : undefined;
  const linked = remote ? quickBooksInvoicePaymentLinks(remote.LinkedTxn) : null;
  let warning: string | null = context.deleted ? invoiceDeletedWarning : linked?.reversal ? invoiceReversalWarning : null;
  let paymentEvidence: ReturnType<typeof quickBooksCashEvidence> | undefined;
  if (payment && !warning && payment.status !== "Voided") {
    const expected = quickBooksCurrencyCents(payment.paidAmount);
    const remoteTotal = quickBooksCurrencyCents(remote.TotalAmt);
    if (remoteTotal === null || quickBooksCurrencyCents(local.total) !== remoteTotal) warning = invoiceAmountWarning;
    else if (!linked || expected === null || quickBooksCurrencyCents(remote.Balance) === null) warning = invoiceAllocationWarning;
    else {
      const candidates = new Map(context.payments);
      for (const id of linked.ids) {
        if (candidates.has(id)) continue;
        candidates.set(id, (await qboRequest(`/payment/${id}`, {}, connection.id)).Payment);
      }
      paymentEvidence = quickBooksCashEvidence(quickbooksId, expected, candidates);
      if (paymentEvidence.warning) warning = paymentEvidence.warning;
    }
  }
  if (!warning && !payment) return;

  const now = importedAt.toISOString();
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(1959031411)`);
    const [current] = await tx.select().from(quickbooksConnectionsTable).where(eq(quickbooksConnectionsTable.id, connection.id)).for("update");
    if (!current || current.status !== "connected" || current.realmId !== connection.realmId || current.environment !== connection.environment)
      throw new Error("The QuickBooks company changed during payment reconciliation. Local values were preserved.");
    const [currentLink] = await tx.select().from(mappings).where(eq(mappings.id, link.id)).for("update");
    if (!currentLink || currentLink.localId !== local.id || currentLink.quickbooksId !== quickbooksId || currentLink.realmId !== connection.realmId || currentLink.environment !== connection.environment || currentLink.status !== "linked")
      throw new Error("The invoice mapping changed during payment reconciliation. Review the link before importing.");
    if (!context.deleted && (currentLink.lastError === invoiceDeletedWarning || isStaleQuickBooksInvoiceVersion(remote?.SyncToken, currentLink.syncToken))) return;

    const scoped = { quickbooksId, realmId: connection.realmId, environment: connection.environment };
    if (warning) {
      if (currentLink.lastError === warning) return;
      await tx.update(mappings).set({ lastError: warning, updatedAt: now }).where(eq(mappings.id, currentLink.id));
      await audit("quickbooks.invoice_outcome_needs_review", { entityType: "invoice", entityId: local.id, details: { ...scoped, reason: warning } }, tx);
      return;
    }
    if (!payment || !remote) return;
    if (hasConcurrentQuickBooksInvoiceChanges(local.updatedAt, currentLink.lastSyncedAt, remote.MetaData?.LastUpdatedTime)) {
      const [existing] = await tx.select().from(quickbooksConflictsTable).where(and(eq(quickbooksConflictsTable.entityType, "invoice"), eq(quickbooksConflictsTable.localId, local.id), eq(quickbooksConflictsTable.status, "open"))).limit(1);
      if (!existing) await tx.insert(quickbooksConflictsTable).values({ id: randomUUID(), entityType: "invoice", localId: local.id, quickbooksId, localSnapshot: local, quickbooksSnapshot: remote, createdAt: now });
      return;
    }

    const preserveDepositReference = payment.status !== "Voided" && payment.paidAmount === 0 && local.paidAmount === 0 && local.depositAmount > 0;
    const projection = {
      status: payment.status, balanceAmount: payment.balanceAmount, paidAmount: payment.paidAmount,
      paidAt: preserveDepositReference ? local.paidAt : paymentEvidence?.paidAt ?? null,
      paymentReference: preserveDepositReference ? local.paymentReference : paymentEvidence?.paymentReference ?? "",
    };
    const samePayment = (row: typeof local) => Object.entries(projection).every(([key, value]) => row[key as keyof typeof projection] === value);
    const unchanged = samePayment(local);
    const payments = paymentEvidence?.payments ?? [];
    const evidenceFingerprint = fingerprint({ projection, payments });
    const remoteFingerprint = fingerprint(remote);
    const syncToken = String(remote.SyncToken ?? currentLink.syncToken);
    let recordSnapshot = !unchanged || Boolean(currentLink.lastError);
    if (unchanged) {
      const [latest] = await tx.select().from(invoicesTable).where(eq(invoicesTable.id, local.id)).for("update");
      if (!latest || latest.updatedAt !== local.updatedAt) {
        throw new Error("The local invoice changed during payment reconciliation. Retry the sync.");
      }
    }
    if (unchanged && !currentLink.lastError) {
      if (!payments.length) return;
      // An already-correct imported balance can predate durable payment evidence.
      // Save that evidence once so a later deleted payment can find this invoice.
      const log = auditEventsTable;
      const [saved] = await tx.select({ id: log.id }).from(log).where(and(
        eq(log.action, "quickbooks.invoice_payment_imported"), eq(log.entityId, local.id),
        sql`${log.details}->>'realmId' = ${connection.realmId}`,
        sql`${log.details}->>'environment' = ${connection.environment}`,
        sql`${log.details}->>'quickbooksId' = ${quickbooksId}`,
        sql`${log.details}->>'evidenceFingerprint' = ${evidenceFingerprint}`,
      )).limit(1);
      recordSnapshot = !saved;
      if (!recordSnapshot && syncToken === currentLink.syncToken && remoteFingerprint === currentLink.fingerprint) return;
    }
    const [updated] = unchanged ? [local] : await tx.update(invoicesTable).set({ ...projection, updatedAt: now })
      .where(and(eq(invoicesTable.id, local.id), eq(invoicesTable.updatedAt, local.updatedAt)))
      .returning({ id: invoicesTable.id });
    if (!updated) {
      const [latest] = await tx.select().from(invoicesTable).where(eq(invoicesTable.id, local.id)).limit(1);
      if (latest && samePayment(latest)) return;
      throw new Error("The local invoice changed during payment reconciliation. Retry the sync.");
    }
    await tx.update(mappings).set({ syncToken, fingerprint: remoteFingerprint, ...(unchanged ? {} : { lastSyncedAt: now }), lastError: null, updatedAt: now }).where(eq(mappings.id, link.id));
    if (recordSnapshot) await audit("quickbooks.invoice_payment_imported", { entityType: "invoice", entityId: local.id, details: {
      ...scoped,
      evidenceFingerprint,
      before: { status: local.status, balanceAmount: local.balanceAmount, paidAmount: local.paidAmount, paidAt: local.paidAt, paymentReference: local.paymentReference },
      after: projection,
      payments,
    } }, tx);
  });
}

async function importDeletedQuickBooksPayment(id: string, connection: ConnectedCompany) {
  const receipts = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(1959031411)`);
    const [current] = await tx.select().from(quickbooksConnectionsTable).where(eq(quickbooksConnectionsTable.id, connection.id)).for("update");
    if (!current || current.status !== "connected" || current.realmId !== connection.realmId || current.environment !== connection.environment)
      throw new Error("The QuickBooks company changed during payment reconciliation. Local values were preserved.");
    const log = auditEventsTable;
    const scope = and(sql`${log.details}->>'realmId' = ${connection.realmId}`, sql`${log.details}->>'environment' = ${connection.environment}`);
    const sources = await tx.selectDistinct({ quickbooksId: sql<string>`${log.details}->>'quickbooksId'` }).from(log).where(and(
      scope, eq(log.action, "quickbooks.invoice_payment_imported"),
      sql`${log.details}->'payments' @> ${JSON.stringify([{ id }])}::jsonb`,
    ));
    const verifiedIds = sources.flatMap(row => quickBooksTransactionId.safeParse(row.quickbooksId).success ? [row.quickbooksId] : []);
    const [observed] = await tx.select({ id: log.id }).from(log).where(and(scope,
      eq(log.action, "quickbooks.payment_deletion_observed"), eq(log.entityId, id),
    )).limit(1);
    if (!observed) await audit("quickbooks.payment_deletion_observed", { entityType: "quickbooks_payment", entityId: id, details: {
      realmId: connection.realmId, environment: connection.environment, priorInvoiceIds: verifiedIds,
      outcome: verifiedIds.length ? "verify_current_invoice_balances" : "invoice_relationship_requires_review",
    } }, tx);
    return verifiedIds;
  });
  for (const invoiceId of receipts) await importInvoice(invoiceId, connection);
}

async function processWebhookInbox() {
  const connection = await getConnection();
  if (connection?.status !== "connected") return;
  const inbox = quickbooksWebhookEventsTable;
  const events = await db.select().from(inbox).where(and(
    eq(inbox.status, "received"), eq(inbox.realmId, connection.realmId),
  )).limit(25);
  for (const event of events) {
    try {
      for (const change of quickBooksWebhookChanges(event.payload, connection.realmId)) {
        if (change.entity === "Invoice") {
          await importInvoice(change.id, connection, { deleted: change.deleted });
          continue;
        }
        if (change.deleted) {
          await importDeletedQuickBooksPayment(change.id, connection);
          continue;
        }
        const { Payment: payment } = await qboRequest(`/payment/${change.id}`, {}, connection.id);
        for (const id of quickBooksPaymentInvoiceIds(payment)) {
          await importInvoice(id, connection, { payments: new Map([[change.id, payment]]) });
        }
      }
      await db.update(quickbooksWebhookEventsTable).set({ status: "processed", processedAt: new Date().toISOString() }).where(eq(quickbooksWebhookEventsTable.id, event.id));
    } catch (error) { await db.update(quickbooksWebhookEventsTable).set({ status: "failed", lastError: error instanceof Error ? error.message : String(error) }).where(eq(quickbooksWebhookEventsTable.id, event.id)); }
  }
}

const lastCdcRuns = new Map<string, { connectionId: string; startedAt: number }>();
async function pollChanges() {
  const connection = await getConnection();
  if (connection?.status !== "connected") return;
  const startedAt = Date.now();
  const scope = workspaceScopeKey();
  const lastCdcRun = lastCdcRuns.get(scope);
  if (lastCdcRun?.connectionId === connection.id && startedAt - lastCdcRun.startedAt < 5 * 60_000) return;
  lastCdcRuns.set(scope, { connectionId: connection.id, startedAt });
  const changedSince = connection.lastCdcAt ?? new Date(startedAt - 24 * 60 * 60_000).toISOString();
  await observeQuickBooksPoll(connection, async () => {
    const result = await qboRequest(`/cdc?entities=Invoice,Payment&changedSince=${encodeURIComponent(changedSince)}`, {}, connection.id);
    const changes = quickBooksCdcInvoiceChanges(result);
    for (const invoiceId of changes.deletedInvoiceIds) await importInvoice(invoiceId, connection, { deleted: true });
    for (const paymentId of changes.deletedPaymentIds) await importDeletedQuickBooksPayment(paymentId, connection);
    for (const invoiceId of changes.invoiceIds) await importInvoice(invoiceId, connection, { payments: changes.payments.get(invoiceId) });
    const now = new Date().toISOString();
    const saved = await db.update(quickbooksConnectionsTable).set({ lastCdcAt: new Date(startedAt).toISOString(), lastSyncAt: now, updatedAt: now })
      .where(and(eq(quickbooksConnectionsTable.id, connection.id), eq(quickbooksConnectionsTable.status, "connected"),
        or(sql`${quickbooksConnectionsTable.lastCdcAt} is null`, lte(quickbooksConnectionsTable.lastCdcAt, new Date(startedAt).toISOString())),
      )).returning({ id: quickbooksConnectionsTable.id });
    return saved.length > 0;
  }, async (action, observation) => {
    try { await audit(action, observation); }
    catch { logger.error({ diagnostic: "qbo_worker_failed" }, "QuickBooks poll observation could not be saved"); }
  });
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
    withWorkspaceConnection(() => Promise.all([processQuickBooksQueue(), processWebhookInbox(), pollChanges()]))
      .catch((error) => logger.error(safeDiagnostic("qbo_worker_failed", error), "QuickBooks worker failed")), 30_000);
  timers.set(key, timer);
  timer.unref();
}
