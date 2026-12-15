import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, or, sql } from "drizzle-orm";
import {
  jobsTable,
  proposalsTable,
  invoicesTable,
  jobCutoversTable,
  auditEventsTable,
  type JobRow,
  type ProposalRow,
  type ProposalInsert,
} from "@workspace/db";
import type { Transaction } from "./estimate-service";
import { DomainError } from "./operations-rules";
import { acceptedQuoteInvoice } from "./quote-lines";
import {
  prepareScopeRevision,
  readScopeRevision,
  reviewedScopeProjection,
  scopeCurrentForecast,
  scopeProposalFingerprint,
  scopeRequestFingerprint,
  type AdditionalScopeInput,
  type ScopeRevisionMetadata,
} from "./scope-revision-rules";

export const hasScopeRevisionTag = (snapshot: unknown) =>
  Boolean(
    snapshot &&
    typeof snapshot === "object" &&
    !Array.isArray(snapshot) &&
    Object.hasOwn(snapshot, "scopeRevision"),
  );
export function presentProposalForRole(row: ProposalRow, owner: boolean) {
  return !owner && hasScopeRevisionTag(row.estimateSnapshot)
    ? { ...row, estimateSnapshot: { controlledAdditionalScope: true } }
    : row;
}
export function assertNoReservedScopeInput(body: unknown) {
  if (
    body &&
    typeof body === "object" &&
    hasScopeRevisionTag(
      (body as { estimateSnapshot?: unknown }).estimateSnapshot,
    )
  )
    throw new DomainError(
      409,
      "Prepare controlled additional work from its job review. Reserved scope metadata cannot be supplied or replaced.",
    );
}

export function assertControlledProposalPatch(
  current: ProposalRow,
  data: Record<string, unknown>,
) {
  if (!hasScopeRevisionTag(current.estimateSnapshot)) return;
  readScopeRevision(current.estimateSnapshot);
  const keys = Object.keys(data);
  if (
    keys.some((key) => key !== "status") ||
    (data.status !== undefined &&
      !["Sent", "Viewed"].includes(String(data.status)))
  )
    throw new DomainError(
      409,
      "The reviewed additional quote is preserved. Use its job review for new work; customer acceptance must come from the current public quote.",
    );
  if (data.status === "Viewed" && !["Sent", "Viewed"].includes(current.status))
    throw new DomainError(
      409,
      "Send the reviewed additional quote before recording a view.",
    );
}
async function jobRecord(tx: Transaction, id: string, lock = false) {
  const query = tx.select().from(jobsTable).where(eq(jobsTable.id, id));
  const [job] = await (lock ? query.for("update") : query);
  if (!job) throw new DomainError(404, "Job not found.");
  return job;
}
async function originalAgreement(tx: Transaction, id: string, lock = false) {
  const query = tx
    .select()
    .from(proposalsTable)
    .where(eq(proposalsTable.id, id));
  const [row] = await (lock ? query.for("update") : query);
  if (!row || hasScopeRevisionTag(row.estimateSnapshot))
    throw new DomainError(
      409,
      "The original signed agreement is missing or is not a baseline agreement.",
    );
  return row;
}
async function importedBillingGuard(tx: Transaction, jobId: string) {
  const [row] = await tx
    .select({ jobId: jobCutoversTable.jobId })
    .from(jobCutoversTable)
    .where(eq(jobCutoversTable.jobId, jobId))
    .limit(1);
  if (row)
    throw new DomainError(
      409,
      "Imported job billing permissions need a separate reviewed update before additional work can be invoiced. The existing billing ceiling is unchanged.",
    );
}
function sourceBinding(
  job: JobRow,
  proposal: ProposalRow,
  meta: ScopeRevisionMetadata,
) {
  if (
    proposal.jobId !== job.id ||
    meta.jobId !== job.id ||
    proposal.customerId !== job.customerId ||
    proposal.siteId !== job.siteId ||
    meta.proposalFingerprint !== scopeProposalFingerprint(proposal)
  )
    throw new DomainError(
      409,
      "This additional quote no longer matches its exact job, customer, site and reviewed terms.",
    );
}
export async function scopeRevisionDto(
  tx: Transaction,
  job: JobRow,
  row: ProposalRow,
) {
  const meta = readScopeRevision(row.estimateSnapshot);
  if (!meta)
    throw new DomainError(409, "This quote is not controlled additional work.");
  let sourceCurrent = false,
    projection;
  try {
    sourceBinding(job, row, meta);
    const original = await originalAgreement(tx, meta.baseProposalId);
    projection = reviewedScopeProjection(job, original, meta);
    sourceCurrent = true;
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
  }
  return {
    id: row.id,
    requestKey: meta.requestKey,
    requestFingerprint: meta.requestFingerprint,
    expectedJobRevision: meta.expectedJobRevision,
    reviewedBy: meta.reviewedBy,
    status: row.status,
    description: meta.description,
    additionalPrice: meta.additionalPrice,
    additionalMaterialCost: meta.additionalMaterialCost,
    additionalLaborCost: meta.additionalLaborCost,
    baseProposalId: meta.baseProposalId,
    shareToken: row.shareToken,
    createdAt: row.createdAt,
    acceptedAt: row.acceptedAt,
    signature: row.signature,
    convertedInvoiceId: row.convertedInvoiceId,
    sourceCurrent,
    ...(projection ? { projection } : {}),
  };
}
export async function readJobScopeRevisions(tx: Transaction, jobId: string) {
  const job = await jobRecord(tx, jobId);
  await importedBillingGuard(tx, job.id);
  const rows = await tx
    .select()
    .from(proposalsTable)
    .where(
      or(
        eq(proposalsTable.jobId, job.id),
        eq(proposalsTable.convertedJobId, job.id),
      ),
    )
    .limit(201);
  if (rows.length > 200)
    throw new DomainError(
      409,
      "Review this job's quote history before preparing further additional work.",
    );
  const baseAgreements = rows
    .filter(
      (row) =>
        !hasScopeRevisionTag(row.estimateSnapshot) &&
        row.status === "Accepted" &&
        row.acceptedAt &&
        row.signature.trim() &&
        row.customerId === job.customerId &&
        row.siteId === job.siteId,
    )
    .map((row) => ({
      id: row.id,
      acceptedAt: row.acceptedAt!,
      estimatedPrice: Math.round(row.estimatedPrice * 100) / 100,
      shareToken: row.shareToken,
    }));
  const revisions = [];
  for (const row of rows.filter((row) =>
    hasScopeRevisionTag(row.estimateSnapshot),
  ))
    revisions.push(await scopeRevisionDto(tx, job, row));
  return {
    jobId: job.id,
    jobNumber: job.jobNumber,
    currentJobRevision: job.revision,
    baseAgreements,
    currentForecast: scopeCurrentForecast(job),
    revisions,
  };
}
export async function createJobScopeRevision(
  tx: Transaction,
  jobId: string,
  input: AdditionalScopeInput,
  actorId: string,
) {
  // Request -> job -> baseline is stable; conversion holds job before its quote.
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["additional-scope", input.requestKey])},0))`,
  );
  const job = await jobRecord(tx, jobId, true);
  const prior = await tx
    .select()
    .from(proposalsTable)
    .where(
      sql`${proposalsTable.estimateSnapshot}->'scopeRevision'->>'requestKey'=${input.requestKey}`,
    )
    .limit(2);
  if (prior.length) {
    if (prior.length !== 1)
      throw new DomainError(
        409,
        "This additional-work request has conflicting saved records. Review its history.",
      );
    const row = prior[0],
      meta = readScopeRevision(row.estimateSnapshot);
    if (
      !meta ||
      meta.reviewedBy !== actorId ||
      meta.jobId !== job.id ||
      meta.requestFingerprint !== scopeRequestFingerprint(job.id, input)
    )
      throw new DomainError(
        409,
        "This request reference already belongs to different reviewed details. Reconcile its original save.",
      );
    return {
      jobId: job.id,
      revision: await scopeRevisionDto(tx, job, row),
      replay: true,
    };
  }
  await importedBillingGuard(tx, job.id);
  const original = await originalAgreement(tx, input.baseProposalId, true),
    now = new Date().toISOString();
  const meta = prepareScopeRevision(job, original, input, actorId, now);
  reviewedScopeProjection(job, original, meta);
  const values: ProposalInsert = {
    id: randomUUID(),
    customerId: job.customerId,
    siteId: job.siteId,
    jobId: job.id,
    customerName: job.customerName,
    projectLocation: [job.address, job.city].filter(Boolean).join(", "),
    flooringType: job.flooringType,
    roomList: [],
    lineItems: [
      {
        id: randomUUID(),
        name: meta.description,
        unit: "job",
        quantity: 1,
        unitPrice: meta.additionalPrice,
        lineTotal: meta.additionalPrice,
        category: "Add-on",
      },
    ],
    totalSqFt: 0,
    scopeOfWork: `Additional work only: ${meta.description}\nOriginal signed agreement accepted ${original.acceptedAt!.slice(0, 10)} remains unchanged.`,
    estimatedPrice: meta.additionalPrice,
    expectedTimeline: "Confirm additional-work scheduling with the office.",
    materialAssumptions:
      "Additional work only. Existing scope and terms remain available in the original signed agreement.",
    exclusions: "Reductions, credits and refunds require a separate review.",
    warrantyNote: original.warrantyNote,
    depositType: "none",
    depositValue: 0,
    paymentTerms: original.paymentTerms,
    status: "Draft",
    shareToken: randomBytes(12).toString("hex"),
    createdAt: now,
    signature: "",
    estimateSnapshot: { scopeRevision: meta },
  };
  meta.proposalFingerprint = scopeProposalFingerprint(values as ProposalRow);
  values.estimateSnapshot = { scopeRevision: meta };
  const [inserted] = await tx.insert(proposalsTable).values(values).returning();
  // Bind the real persisted REAL/JSON readback, not an assumed binary encoding.
  const settledMeta = {
    ...meta,
    proposalFingerprint: scopeProposalFingerprint(inserted),
  };
  const [row] = await tx
    .update(proposalsTable)
    .set({ estimateSnapshot: { scopeRevision: settledMeta } })
    .where(eq(proposalsTable.id, inserted.id))
    .returning();
  await tx
    .insert(auditEventsTable)
    .values({
      id: randomUUID(),
      actorUserId: actorId,
      action: "job.scope_revision.prepared",
      entityType: "job",
      entityId: job.id,
      details: {
        proposalId: row.id,
        baseProposalId: original.id,
        requestFingerprint: meta.requestFingerprint,
      },
      createdAt: now,
    });
  return {
    jobId: job.id,
    revision: await scopeRevisionDto(tx, job, row),
    replay: false,
  };
}
type ApplyHelpers = {
  nextInvoiceNumber(): Promise<string>;
  queueInvoice(id: string, payload: Record<string, unknown>): Promise<void>;
  actorId: string;
  ownerAuthorized: boolean;
};
export async function convertControlledScope(
  tx: Transaction,
  proposal: ProposalRow,
  meta: ScopeRevisionMetadata,
  helpers: ApplyHelpers,
) {
  if (!helpers.ownerAuthorized || !helpers.actorId)
    throw new DomainError(
      403,
      "Only an Owner outside role preview may apply additional work.",
    );
  const job = await jobRecord(tx, meta.jobId, true);
  sourceBinding(job, proposal, meta);
  if (
    proposal.status !== "Accepted" ||
    !proposal.acceptedAt ||
    !proposal.signature.trim()
  )
    throw new DomainError(
      409,
      "The customer must accept the current additional quote before it can be applied.",
    );
  if (proposal.convertedInvoiceId || proposal.convertedJobId) {
    const [invoice] = proposal.convertedInvoiceId
      ? await tx
          .select()
          .from(invoicesTable)
          .where(eq(invoicesTable.id, proposal.convertedInvoiceId))
      : [];
    if (
      !invoice ||
      proposal.convertedJobId !== job.id ||
      invoice.jobId !== job.id ||
      invoice.customerId !== job.customerId
    )
      throw new DomainError(
        409,
        "This additional quote has incomplete existing invoice links. Reconcile its original conversion.",
      );
    return { job, invoice, materialsCreated: 0 };
  }
  await importedBillingGuard(tx, job.id);
  const original = await originalAgreement(tx, meta.baseProposalId, true),
    projection = reviewedScopeProjection(job, original, meta),
    now = new Date().toISOString();
  const [current] = await tx
    .update(jobsTable)
    .set({
      estRevenue: projection.estRevenue,
      materialEstimate: projection.materialEstimate,
      laborEstimate: projection.laborEstimate,
      estGrossProfit: projection.estGrossProfit,
      grossMarginPct: projection.grossMarginPct,
      scopeOfWork: projection.scopeOfWork,
      revision: job.revision + 1,
      updatedAt: now,
    })
    .where(and(eq(jobsTable.id, job.id), eq(jobsTable.revision, job.revision)))
    .returning();
  if (!current)
    throw new DomainError(
      409,
      "The job changed during additional-work review. Refresh without creating another invoice.",
    );
  const quoteInvoice = acceptedQuoteInvoice(proposal);
  if (quoteInvoice.total !== meta.additionalPrice)
    throw new DomainError(
      409,
      "The additional quote total no longer matches its reviewed price.",
    );
  const [invoice] = await tx
    .insert(invoicesTable)
    .values({
      id: randomUUID(),
      invoiceNumber: await helpers.nextInvoiceNumber(),
      jobId: job.id,
      customerId: job.customerId,
      jobNumber: job.jobNumber,
      customerName: job.customerName,
      ...quoteInvoice,
      depositAmount: 0,
      paidAmount: 0,
      creditedAmount: 0,
      refundedAmount: 0,
      status: "Draft",
      issueDate: now.slice(0, 10),
      dueDate: "",
      notes: `Accepted additional work only. Additional customer acceptance ${proposal.acceptedAt!.slice(0, 10)}; original agreement accepted ${original.acceptedAt!.slice(0, 10)} preserved. ${proposal.paymentTerms}`,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  await tx
    .update(proposalsTable)
    .set({
      convertedJobId: job.id,
      convertedInvoiceId: invoice.id,
      revision: proposal.revision + 1,
    })
    .where(eq(proposalsTable.id, proposal.id));
  await tx
    .insert(auditEventsTable)
    .values({
      id: randomUUID(),
      actorUserId: helpers.actorId,
      action: "job.scope_revision.applied",
      entityType: "job",
      entityId: job.id,
      details: {
        proposalId: proposal.id,
        baseProposalId: original.id,
        invoiceId: invoice.id,
        reviewFingerprint: meta.requestFingerprint,
      },
      createdAt: now,
    });
  await helpers.queueInvoice(invoice.id, invoice);
  return { job: current, invoice, materialsCreated: 0 };
}
