import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import {
  db,
  auditEventsTable,
  customersTable,
  suppliersTable,
  jobsTable,
  usersTable,
  quickbooksConnectionsTable,
  quickbooksEntityMappingsTable,
  financialCutoverBatchesTable as batches,
  financialCutoverApprovalsTable as approvals,
  financialCutoverDocumentsTable as documents,
  financialCutoverSettlementsTable as settlements,
  financialCutoverAllocationsTable as allocations,
  financialCutoverReconciliationsTable as reconciliations,
} from "@workspace/db";
import { workspaceScopeKey } from "@workspace/db/workspace";
import {
  parseFinancialCutover,
  type FinancialCutoverFiles,
  type FinancialCutoverGraph,
  type FinancialCutoverBatch,
  type FinancialCutoverMapping,
  type FinancialCutoverDocumentLink,
  type FinancialCutoverChoices,
  type FinancialCutoverReconciliation,
  type FinancialCutoverAcceptance,
} from "@workspace/domain";
import { assertRevision, DomainError } from "./operations-rules";
import { assertActiveCutoverOwner } from "./cutover-owner";
import {
  cutoverHash as hash,
  cutoverSourceHash as sourceHash,
} from "./cutover-hash";
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Batch = typeof batches.$inferSelect;
const now = () => new Date().toISOString();
async function lock(tx: Tx, actor: string) {
  await tx.execute(sql`SET LOCAL lock_timeout='5s'`);
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext('financial-cutover-register'))`,
  );
  await assertActiveCutoverOwner(tx, actor);
}
async function audit(
  tx: Tx,
  actor: string,
  id: string,
  action: string,
  details: Record<string, unknown> = {},
) {
  await tx.insert(auditEventsTable).values({
    id: randomUUID(),
    actorUserId: actor,
    entityType: "financial_cutover",
    entityId: id,
    action: `financial_cutover.${action}`,
    details,
    createdAt: now(),
  });
}
async function get(reader: Tx | typeof db, id: string, exclusive = false) {
  const query = reader.select().from(batches).where(eq(batches.id, id));
  const [batch] = await (exclusive ? query.for("update") : query);
  if (!batch)
    throw new DomainError(
      404,
      "Historical cutover packet not found in this company.",
    );
  return batch;
}
function graph(batch: Batch): FinancialCutoverGraph {
  const files = batch.files as FinancialCutoverFiles,
    g = batch.graph as unknown as FinancialCutoverGraph;
  for (const kind of ["documents", "settlements", "allocations"] as const)
    if (sourceHash(files[kind].csv) !== batch.sourceHashes[kind])
      throw new DomainError(
        409,
        "The retained source checksum changed. Preserve this packet for operator review.",
      );
  if (
    hash([batch.sourceSystem, batch.batchKey, batch.cutoverDate, files, g]) !==
      batch.sourceFingerprint ||
    hash([batch.id, batch.sourceFingerprint]) !== batch.previewFingerprint
  )
    throw new DomainError(
      409,
      "The historical packet fingerprint changed. Preserve it for operator review.",
    );
  return g;
}
async function present(
  reader: Tx | typeof db,
  batch: Batch,
): Promise<FinancialCutoverBatch> {
  const [approval] = batch.currentApprovalId
    ? await reader
        .select()
        .from(approvals)
        .where(
          and(
            eq(approvals.id, batch.currentApprovalId),
            eq(approvals.batchId, batch.id),
          ),
        )
    : [];
  const entries = await reader
    .select()
    .from(reconciliations)
    .where(eq(reconciliations.batchId, batch.id))
    .orderBy(asc(reconciliations.recordedAt), asc(reconciliations.id));
  return {
    id: batch.id,
    sourceSystem: batch.sourceSystem,
    batchKey: batch.batchKey,
    cutoverDate: batch.cutoverDate,
    currency: "USD",
    status: batch.status as FinancialCutoverBatch["status"],
    revision: batch.revision,
    previewFingerprint: batch.previewFingerprint,
    reviewFingerprint: batch.reviewFingerprint,
    sourceHashes: batch.sourceHashes as FinancialCutoverBatch["sourceHashes"],
    graph: graph(batch),
    mappings: batch.mappings as FinancialCutoverMapping[],
    documentLinks: batch.documentLinks as FinancialCutoverDocumentLink[],
    mappedTargets: batch.targetSnapshot,
    reviewNote: batch.reviewNote,
    approval: approval
      ? {
          id: approval.id,
          fingerprint: approval.fingerprint,
          approvedBy: approval.approvedBy,
          approvedAt: approval.approvedAt,
        }
      : null,
    result: batch.result as FinancialCutoverBatch["result"],
    reconciliations: entries
      .filter((e) => e.kind === "reconciliation")
      .map((e) => e.payload as unknown as FinancialCutoverReconciliation),
    acceptance: (entries.find((e) => e.kind === "owner_acceptance")?.payload ??
      null) as FinancialCutoverAcceptance | null,
    readOnlyHistorical: true,
    postingAuthority: "quickbooks",
  };
}
export async function financialCutoverChoices(
  q: string,
): Promise<FinancialCutoverChoices> {
  const term = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
  const customers = await db
    .select({
      id: customersTable.id,
      name: customersTable.name,
      revision: customersTable.revision,
    })
    .from(customersTable)
    .where(
      and(
        sql`${customersTable.mergedIntoId} IS NULL`,
        q ? ilike(customersTable.name, term) : undefined,
      ),
    )
    .orderBy(asc(customersTable.name), asc(customersTable.id))
    .limit(51);
  const suppliers = await db
    .select({
      id: suppliersTable.id,
      name: suppliersTable.name,
      revision: suppliersTable.revision,
    })
    .from(suppliersTable)
    .where(
      and(
        eq(suppliersTable.active, true),
        q ? ilike(suppliersTable.name, term) : undefined,
      ),
    )
    .orderBy(asc(suppliersTable.name), asc(suppliersTable.id))
    .limit(51);
  const jobs = await db
    .select({
      id: jobsTable.id,
      name: jobsTable.jobNumber,
      customerId: jobsTable.customerId,
      revision: jobsTable.revision,
    })
    .from(jobsTable)
    .where(
      q
        ? or(
            ilike(jobsTable.jobNumber, term),
            ilike(jobsTable.customerName, term),
          )
        : undefined,
    )
    .orderBy(asc(jobsTable.jobNumber), asc(jobsTable.id))
    .limit(51);
  const [company] = await db
    .select({
      connectionId: quickbooksConnectionsTable.id,
      realmId: quickbooksConnectionsTable.realmId,
      environment: quickbooksConnectionsTable.environment,
      companyName: quickbooksConnectionsTable.companyName,
    })
    .from(quickbooksConnectionsTable)
    .where(eq(quickbooksConnectionsTable.status, "connected"))
    .orderBy(desc(quickbooksConnectionsTable.updatedAt))
    .limit(1);
  return {
    customers: customers.slice(0, 50),
    suppliers: suppliers.slice(0, 50),
    jobs: jobs.slice(0, 50),
    truncated: {
      customers: customers.length > 50,
      suppliers: suppliers.length > 50,
      jobs: jobs.length > 50,
    },
    company:
      company && ["sandbox", "production"].includes(company.environment)
        ? {
            ...company,
            environment: company.environment as "sandbox" | "production",
          }
        : null,
  };
}
export const listFinancialCutovers = () =>
  db
    .select({
      id: batches.id,
      sourceSystem: batches.sourceSystem,
      batchKey: batches.batchKey,
      cutoverDate: batches.cutoverDate,
      status: batches.status,
      createdAt: batches.createdAt,
    })
    .from(batches)
    .orderBy(desc(batches.createdAt), desc(batches.id))
    .limit(50);
export const readFinancialCutover = async (id: string) =>
  present(db, await get(db, id));
export async function financialCutoverSource(
  id: string,
  kind: keyof FinancialCutoverFiles,
) {
  const batch = await get(db, id);
  graph(batch);
  return (batch.files as FinancialCutoverFiles)[kind];
}
export async function previewFinancialCutover(
  input: {
    sourceSystem: string;
    batchKey: string;
    cutoverDate: string;
    currency: "USD";
    files: FinancialCutoverFiles;
    controls: { arOpenCents: number; apOpenCents: number };
    creditsAndRefundsCompleteness: "unknown" | "confirmed";
  },
  actor: string,
) {
  let parsed: FinancialCutoverGraph;
  try {
    parsed = parseFinancialCutover(input);
  } catch (error) {
    throw new DomainError(
      400,
      error instanceof Error ? error.message : "Check the source files.",
    );
  }
  return db.transaction(async (tx) => {
    await lock(tx, actor);
    const sourceFingerprint = hash([
      input.sourceSystem,
      input.batchKey,
      input.cutoverDate,
      input.files,
      parsed,
    ]);
    const [prior] = await tx
      .select()
      .from(batches)
      .where(
        and(
          eq(batches.sourceSystem, input.sourceSystem),
          eq(batches.batchKey, input.batchKey),
        ),
      );
    if (prior) {
      if (prior.sourceFingerprint !== sourceFingerprint)
        throw new DomainError(
          409,
          "This source batch key already belongs to a different retained packet. Preserve it; use a separately reviewed correction.",
        );
      return present(tx, prior);
    }
    for (const [table, rows] of [
      [documents, parsed.documents],
      [settlements, parsed.settlements],
      [allocations, parsed.allocations],
    ] as const) {
      if (
        rows.length &&
        (
          await tx
            .select({ id: table.id })
            .from(table)
            .where(
              and(
                eq(table.sourceSystem, input.sourceSystem),
                inArray(
                  table.sourceId,
                  rows.map((r) => r.sourceId),
                ),
              ),
            )
            .limit(1)
        ).length
      )
        throw new DomainError(
          409,
          "A source identity in this packet was already committed. Review its original historical packet instead of importing the balance again.",
        );
    }
    const id = randomUUID(),
      time = now();
    const [batch] = await tx
      .insert(batches)
      .values({
        id,
        workspaceKey: workspaceScopeKey(),
        sourceSystem: input.sourceSystem,
        batchKey: input.batchKey,
        cutoverDate: input.cutoverDate,
        currency: "USD",
        files: input.files,
        sourceHashes: Object.fromEntries(
          Object.entries(input.files).map(([key, file]) => [
            key,
            sourceHash(file.csv),
          ]),
        ),
        sourceFingerprint,
        graph: parsed as unknown as Record<string, unknown>,
        previewFingerprint: hash([id, sourceFingerprint]),
        createdBy: actor,
        createdAt: time,
        updatedAt: time,
      })
      .returning();
    await audit(tx, actor, id, "previewed", { sourceFingerprint });
    return present(tx, batch);
  });
}
async function capture(
  tx: Tx,
  batch: Batch,
  mappings: FinancialCutoverMapping[],
  links: FinancialCutoverDocumentLink[],
) {
  const g = graph(batch),
    pairs = new Map<
      string,
      { direction: "ar" | "ap"; sourcePartyId: string }
    >();
  for (const row of [...g.documents, ...g.settlements])
    pairs.set(`${row.direction}:${row.sourcePartyId}`, row);
  if (
    mappings.length !== pairs.size ||
    new Set(mappings.map((m) => `${m.direction}:${m.sourcePartyId}`)).size !==
      mappings.length
  )
    throw new DomainError(
      400,
      "Map each source customer or supplier exactly once.",
    );
  const snapshots: unknown[] = [];
  for (const mapping of [...mappings].sort((a, b) =>
    `${a.direction}:${a.sourcePartyId}`.localeCompare(
      `${b.direction}:${b.sourcePartyId}`,
    ),
  )) {
    if (!pairs.has(`${mapping.direction}:${mapping.sourcePartyId}`))
      throw new DomainError(400, "The mapping does not belong to this packet.");
    if (mapping.direction === "ar") {
      const [party] = await tx
        .select()
        .from(customersTable)
        .where(eq(customersTable.id, mapping.partyId))
        .for("share");
      if (!party || party.mergedIntoId)
        throw new DomainError(
          409,
          "Choose an existing unmerged customer in this company.",
        );
      assertRevision(party.revision, mapping.partyRevision);
      snapshots.push({
        direction: "ar",
        sourcePartyId: mapping.sourcePartyId,
        partyId: party.id,
        partyName: party.name,
        revision: party.revision,
      });
    } else {
      const [party] = await tx
        .select()
        .from(suppliersTable)
        .where(eq(suppliersTable.id, mapping.partyId))
        .for("share");
      if (!party?.active)
        throw new DomainError(
          409,
          "Choose an active existing supplier in this company.",
        );
      assertRevision(party.revision, mapping.partyRevision);
      snapshots.push({
        direction: "ap",
        sourcePartyId: mapping.sourcePartyId,
        partyId: party.id,
        partyName: party.name,
        revision: party.revision,
      });
    }
    const sourceJobs = [
      ...new Set(
        g.documents
          .filter(
            (d) =>
              d.direction === mapping.direction &&
              d.sourcePartyId === mapping.sourcePartyId &&
              d.sourceJobId,
          )
          .map((d) => d.sourceJobId!),
      ),
    ];
    if (
      mapping.jobs.length !== sourceJobs.length ||
      new Set(mapping.jobs.map((j) => j.sourceJobId)).size !==
        mapping.jobs.length
    )
      throw new DomainError(
        400,
        "Explicitly map every source job exactly once.",
      );
    for (const choice of mapping.jobs) {
      if (!sourceJobs.includes(choice.sourceJobId))
        throw new DomainError(
          400,
          "This source job does not belong to the mapped party.",
        );
      const [job] = await tx
        .select()
        .from(jobsTable)
        .where(eq(jobsTable.id, choice.jobId))
        .for("share");
      if (
        !job ||
        mapping.direction !== "ar" ||
        job.customerId !== mapping.partyId
      )
        throw new DomainError(
          409,
          "A historical job must belong to the explicitly mapped customer in this company.",
        );
      assertRevision(job.revision, choice.jobRevision);
      snapshots.push({
        sourceJobId: choice.sourceJobId,
        jobId: job.id,
        jobName: job.jobNumber,
        customerId: job.customerId,
        revision: job.revision,
      });
    }
  }
  if (
    new Set(links.map((l) => l.sourceDocumentId)).size !== links.length ||
    new Set(
      links.map(
        (l) =>
          `${l.environment}:${l.realmId}:${g.documents.find((d) => d.sourceId === l.sourceDocumentId)?.direction}:${l.entityId}`,
      ),
    ).size !== links.length
  )
    throw new DomainError(
      400,
      "A provider document can be attributed only once.",
    );
  for (const link of [...links].sort((a, b) =>
    a.sourceDocumentId.localeCompare(b.sourceDocumentId),
  )) {
    const doc = g.documents.find((d) => d.sourceId === link.sourceDocumentId);
    if (!doc)
      throw new DomainError(
        400,
        "The provider attribution must identify a source document.",
      );
    const [connection] = await tx
      .select({
        id: quickbooksConnectionsTable.id,
        realmId: quickbooksConnectionsTable.realmId,
        environment: quickbooksConnectionsTable.environment,
        status: quickbooksConnectionsTable.status,
      })
      .from(quickbooksConnectionsTable)
      .where(eq(quickbooksConnectionsTable.id, link.connectionId))
      .for("share");
    if (
      !connection ||
      connection.status !== "connected" ||
      connection.realmId !== link.realmId ||
      connection.environment !== link.environment
    )
      throw new DomainError(
        409,
        "The QuickBooks company connection changed. Refresh and review its exact company identity.",
      );
    const native = await tx
      .select({ id: quickbooksEntityMappingsTable.id })
      .from(quickbooksEntityMappingsTable)
      .where(
        and(
          eq(quickbooksEntityMappingsTable.quickbooksId, link.entityId),
          eq(quickbooksEntityMappingsTable.realmId, link.realmId),
          eq(quickbooksEntityMappingsTable.environment, link.environment),
          inArray(
            quickbooksEntityMappingsTable.entityType,
            doc.direction === "ar" ? ["invoice"] : ["bill", "vendor_bill"],
          ),
        ),
      );
    if (native.length)
      throw new DomainError(
        409,
        "This provider document already has a native Works mapping. Do not duplicate it as an opening historical balance.",
      );
    const providerKey = hash([
      link.environment,
      link.realmId,
      doc.direction,
      link.entityId,
    ]);
    if (
      (
        await tx
          .select({ id: documents.id })
          .from(documents)
          .where(eq(documents.providerKey, providerKey))
          .limit(1)
      ).length
    )
      throw new DomainError(
        409,
        "This QuickBooks document is already attributed to a committed historical packet.",
      );
    snapshots.push({
      sourceDocumentId: link.sourceDocumentId,
      providerKey,
      connection,
      entityId: link.entityId,
      providerVerified: false,
    });
  }
  return snapshots;
}
const reviewHash = (
  batch: Batch,
  mappings: FinancialCutoverMapping[],
  links: FinancialCutoverDocumentLink[],
  snapshot: unknown[],
  note: string,
) =>
  hash([batch.id, batch.previewFingerprint, mappings, links, snapshot, note]);
export async function reviewFinancialCutover(
  id: string,
  input: {
    revision: number;
    previewFingerprint: string;
    mappings: FinancialCutoverMapping[];
    documentLinks: FinancialCutoverDocumentLink[];
    note: string;
  },
  actor: string,
) {
  return db.transaction(async (tx) => {
    await lock(tx, actor);
    const batch = await get(tx, id, true);
    if (batch.status === "committed")
      throw new DomainError(
        409,
        "This historical snapshot is committed and read-only.",
      );
    assertRevision(batch.revision, input.revision);
    if (batch.previewFingerprint !== input.previewFingerprint)
      throw new DomainError(
        409,
        "The source preview changed. Refresh before reviewing.",
      );
    const snapshot = await capture(
      tx,
      batch,
      input.mappings,
      input.documentLinks,
    );
    const fingerprint = reviewHash(
      batch,
      input.mappings,
      input.documentLinks,
      snapshot,
      input.note,
    );
    if (
      batch.reviewFingerprint === fingerprint &&
      ["reviewed", "approved"].includes(batch.status)
    )
      return present(tx, batch);
    const [updated] = await tx
      .update(batches)
      .set({
        status: "reviewed",
        revision: batch.revision + 1,
        mappings: input.mappings,
        documentLinks: input.documentLinks,
        targetSnapshot: snapshot,
        reviewNote: input.note,
        reviewFingerprint: fingerprint,
        currentApprovalId: null,
        updatedAt: now(),
      })
      .where(eq(batches.id, id))
      .returning();
    await audit(tx, actor, id, "reviewed", { fingerprint });
    return present(tx, updated);
  });
}
async function currentReview(tx: Tx, batch: Batch) {
  const mapping = batch.mappings as FinancialCutoverMapping[],
    links = batch.documentLinks as FinancialCutoverDocumentLink[];
  const snapshot = await capture(tx, batch, mapping, links);
  if (
    !batch.reviewNote ||
    batch.reviewFingerprint !==
      reviewHash(batch, mapping, links, snapshot, batch.reviewNote)
  )
    throw new DomainError(
      409,
      "The mapped records or company connection changed. Review this packet again before accepting it.",
    );
}
export async function approveFinancialCutover(
  id: string,
  input: { revision: number; reviewFingerprint: string },
  actor: string,
) {
  return db.transaction(async (tx) => {
    await lock(tx, actor);
    const batch = await get(tx, id, true);
    if (
      batch.status === "approved" &&
      batch.reviewFingerprint === input.reviewFingerprint
    )
      return present(tx, batch);
    assertRevision(batch.revision, input.revision);
    if (
      batch.status !== "reviewed" ||
      batch.reviewFingerprint !== input.reviewFingerprint
    )
      throw new DomainError(
        409,
        "Review the exact current historical packet before approval.",
      );
    await currentReview(tx, batch);
    const [priorApproval] = await tx
      .select()
      .from(approvals)
      .where(
        and(
          eq(approvals.batchId, id),
          eq(approvals.fingerprint, input.reviewFingerprint),
        ),
      );
    const approvalId = priorApproval?.id ?? randomUUID(),
      time = now();
    if (!priorApproval)
      await tx.insert(approvals).values({
        id: approvalId,
        batchId: id,
        fingerprint: input.reviewFingerprint,
        payload: {
          sourceFingerprint: batch.sourceFingerprint,
          mappings: batch.mappings,
          documentLinks: batch.documentLinks,
          targetSnapshot: batch.targetSnapshot,
          note: batch.reviewNote,
          historicalOnly: true,
          postingAuthority: "quickbooks",
        },
        approvedBy: actor,
        approvedAt: time,
      });
    const [updated] = await tx
      .update(batches)
      .set({
        status: "approved",
        revision: batch.revision + 1,
        currentApprovalId: approvalId,
        updatedAt: time,
      })
      .where(eq(batches.id, id))
      .returning();
    await audit(tx, actor, id, "approved", {
      approvalId,
      fingerprint: input.reviewFingerprint,
    });
    return present(tx, updated);
  });
}
export async function commitFinancialCutover(
  id: string,
  input: { revision: number; reviewFingerprint: string; approvalId: string },
  actor: string,
) {
  return db.transaction(async (tx) => {
    await lock(tx, actor);
    const batch = await get(tx, id, true);
    if (batch.status === "committed") {
      if (
        batch.currentApprovalId !== input.approvalId ||
        batch.reviewFingerprint !== input.reviewFingerprint
      )
        throw new DomainError(
          409,
          "This historical snapshot was committed under a different approval.",
        );
      return present(tx, batch);
    }
    assertRevision(batch.revision, input.revision);
    if (
      batch.status !== "approved" ||
      batch.currentApprovalId !== input.approvalId ||
      batch.reviewFingerprint !== input.reviewFingerprint
    )
      throw new DomainError(
        409,
        "Approve this exact historical packet before committing it.",
      );
    await currentReview(tx, batch);
    const [approval] = await tx
      .select()
      .from(approvals)
      .where(
        and(eq(approvals.id, input.approvalId), eq(approvals.batchId, id)),
      );
    if (
      !approval ||
      approval.fingerprint !== batch.reviewFingerprint ||
      hash(approval.payload) !==
        hash({
          sourceFingerprint: batch.sourceFingerprint,
          mappings: batch.mappings,
          documentLinks: batch.documentLinks,
          targetSnapshot: batch.targetSnapshot,
          note: batch.reviewNote,
          historicalOnly: true,
          postingAuthority: "quickbooks",
        })
    )
      throw new DomainError(
        409,
        "The immutable approval no longer matches this packet.",
      );
    const g = graph(batch);
    for (const [table, rows] of [
      [documents, g.documents],
      [settlements, g.settlements],
      [allocations, g.allocations],
    ] as const) {
      if (
        rows.length &&
        (
          await tx
            .select({ id: table.id })
            .from(table)
            .where(
              and(
                eq(table.sourceSystem, batch.sourceSystem),
                inArray(
                  table.sourceId,
                  rows.map((row) => row.sourceId),
                ),
              ),
            )
            .limit(1)
        ).length
      )
        throw new DomainError(
          409,
          "A source identity was committed by another reviewed packet. Open its historical record; this approval remains uncommitted.",
        );
    }
    const time = now(),
      mappings = batch.mappings as FinancialCutoverMapping[],
      links = batch.documentLinks as FinancialCutoverDocumentLink[];
    const docIds = new Map(g.documents.map((d) => [d.sourceId, randomUUID()])),
      settlementIds = new Map(
        g.settlements.map((s) => [s.sourceId, randomUUID()]),
      );
    for (const doc of g.documents) {
      const mapping = mappings.find(
        (m) =>
          m.direction === doc.direction &&
          m.sourcePartyId === doc.sourcePartyId,
      )!;
      const link = links.find((l) => l.sourceDocumentId === doc.sourceId);
      await tx.insert(documents).values({
        id: docIds.get(doc.sourceId)!,
        batchId: id,
        sourceSystem: batch.sourceSystem,
        sourceId: doc.sourceId,
        direction: doc.direction,
        sourcePartyId: doc.sourcePartyId,
        partyId: mapping.partyId,
        jobId: doc.sourceJobId
          ? mapping.jobs.find((j) => j.sourceJobId === doc.sourceJobId)!.jobId
          : null,
        grossCents: doc.grossCents,
        depositCents: doc.depositCents,
        cashCents: doc.cashCents,
        creditCents: doc.creditCents,
        openCents: doc.openCents,
        providerKey: link
          ? hash([link.environment, link.realmId, doc.direction, link.entityId])
          : null,
        providerRealmId: link?.realmId ?? null,
        providerEnvironment: link?.environment ?? null,
        providerEntityId: link?.entityId ?? null,
        sourceData: doc as unknown as Record<string, unknown>,
        createdAt: time,
      });
    }
    for (const row of g.settlements) {
      const mapping = mappings.find(
        (m) =>
          m.direction === row.direction &&
          m.sourcePartyId === row.sourcePartyId,
      )!;
      await tx.insert(settlements).values({
        id: settlementIds.get(row.sourceId)!,
        batchId: id,
        sourceSystem: batch.sourceSystem,
        sourceId: row.sourceId,
        direction: row.direction,
        sourcePartyId: row.sourcePartyId,
        partyId: mapping.partyId,
        kind: row.kind,
        totalCents: row.totalCents,
        sourceData: row as unknown as Record<string, unknown>,
        createdAt: time,
      });
    }
    const allocationIds: string[] = [];
    for (const row of g.allocations) {
      const allocationId = randomUUID();
      await tx.insert(allocations).values({
        id: allocationId,
        batchId: id,
        sourceSystem: batch.sourceSystem,
        sourceId: row.sourceId,
        documentId: docIds.get(row.documentSourceId)!,
        settlementId: settlementIds.get(row.settlementSourceId)!,
        amountCents: row.amountCents,
        createdAt: time,
      });
      allocationIds.push(allocationId);
    }
    const result = {
      documentIds: [...docIds.values()],
      settlementIds: [...settlementIds.values()],
      allocationIds,
      committedAt: time,
      historicalOnly: true as const,
      postingAuthority: "quickbooks" as const,
    };
    const [updated] = await tx
      .update(batches)
      .set({
        status: "committed",
        revision: batch.revision + 1,
        result,
        committedAt: time,
        updatedAt: time,
      })
      .where(eq(batches.id, id))
      .returning();
    await audit(tx, actor, id, "committed", {
      approvalId: approval.id,
      sourceFingerprint: batch.sourceFingerprint,
      documentCount: g.documents.length,
      historicalOnly: true,
    });
    return present(tx, updated);
  });
}
export async function reconcileFinancialCutover(
  id: string,
  input: {
    requestKey: string;
    expectedArOpenCents: number;
    expectedApOpenCents: number;
    evidenceReference: string;
    note: string;
    creditsAndRefundsCompletenessConfirmed?: boolean;
  },
  actor: string,
) {
  return db.transaction(async (tx) => {
    await lock(tx, actor);
    const batch = await get(tx, id, true);
    if (batch.status !== "committed")
      throw new DomainError(
        409,
        "Commit the read-only historical snapshot before comparing source controls.",
      );
    const [prior] = await tx
      .select()
      .from(reconciliations)
      .where(
        and(
          eq(reconciliations.batchId, id),
          eq(reconciliations.requestKey, input.requestKey),
        ),
      );
    if (prior) {
      const value = prior.payload as unknown as FinancialCutoverReconciliation;
      if (
        prior.kind !== "reconciliation" ||
        hash([
          value.expectedArOpenCents,
          value.expectedApOpenCents,
          value.evidenceReference,
          value.note,
          value.creditsAndRefundsCompletenessConfirmed ?? false,
        ]) !==
          hash([
            input.expectedArOpenCents,
            input.expectedApOpenCents,
            input.evidenceReference,
            input.note,
            input.creditsAndRefundsCompletenessConfirmed ?? false,
          ])
      )
        throw new DomainError(
          409,
          "This reconciliation request key belongs to a different comparison.",
        );
      return present(tx, batch);
    }
    const totals = graph(batch).totals,
      time = now(),
      recordId = randomUUID();
    const payload: FinancialCutoverReconciliation = {
      id: recordId,
      ...input,
      recordedBy: actor,
      recordedAt: time,
      matches:
        totals.arOpenCents === input.expectedArOpenCents &&
        totals.apOpenCents === input.expectedApOpenCents,
      providerVerified: false,
      creditsAndRefundsCompletenessConfirmed:
        input.creditsAndRefundsCompletenessConfirmed ?? false,
    };
    await tx.insert(reconciliations).values({
      id: recordId,
      batchId: id,
      requestKey: input.requestKey,
      kind: "reconciliation",
      payload: payload as unknown as Record<string, unknown>,
      recordedBy: actor,
      recordedAt: time,
    });
    await audit(tx, actor, id, "reconciled", {
      reconciliationId: recordId,
      matches: payload.matches,
      providerVerified: false,
      creditsAndRefundsCompletenessConfirmed:
        input.creditsAndRefundsCompletenessConfirmed ?? false,
    });
    return present(tx, batch);
  });
}
export async function acceptFinancialCutover(
  id: string,
  input: { reconciliationId: string; note: string },
  actor: string,
) {
  return db.transaction(async (tx) => {
    await lock(tx, actor);
    const batch = await get(tx, id, true);
    if (batch.status !== "committed")
      throw new DomainError(
        409,
        "Only a committed historical snapshot can receive an accounting review record.",
      );
    const entries = await tx
      .select()
      .from(reconciliations)
      .where(eq(reconciliations.batchId, id));
    const prior = entries.find((r) => r.kind === "owner_acceptance");
    if (prior) {
      const value = prior.payload as unknown as FinancialCutoverAcceptance;
      if (
        value.reconciliationId !== input.reconciliationId ||
        value.note !== input.note ||
        value.acceptedBy !== actor
      )
        throw new DomainError(
          409,
          "This immutable Owner acceptance already records a different review.",
        );
      return present(tx, batch);
    }
    const reconciliation = entries.find(
      (r) => r.id === input.reconciliationId && r.kind === "reconciliation",
    );
    if (
      !reconciliation ||
      (reconciliation.payload as unknown as FinancialCutoverReconciliation)
        .matches !== true
    )
      throw new DomainError(
        409,
        "Choose a saved matching source reconciliation for this exact packet.",
      );
    if (
      graph(batch).warnings.length &&
      (reconciliation.payload as unknown as FinancialCutoverReconciliation)
        .creditsAndRefundsCompletenessConfirmed !== true
    )
      throw new DomainError(
        409,
        "Credits/refunds completeness remains unknown. Record an explicit supporting source-report confirmation; do not rewrite this original snapshot.",
      );
    const recordId = randomUUID(),
      time = now();
    const payload: FinancialCutoverAcceptance = {
      id: recordId,
      ...input,
      acceptedBy: actor,
      acceptedAt: time,
      independentBookkeeperSignoff: false,
    };
    await tx.insert(reconciliations).values({
      id: recordId,
      batchId: id,
      requestKey: `acceptance:${id}`,
      kind: "owner_acceptance",
      payload: payload as unknown as Record<string, unknown>,
      recordedBy: actor,
      recordedAt: time,
    });
    await audit(tx, actor, id, "owner_accepted", {
      reconciliationId: input.reconciliationId,
      independentBookkeeperSignoff: false,
    });
    return present(tx, batch);
  });
}
