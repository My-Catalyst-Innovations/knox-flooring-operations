import { Router, type IRouter } from "express";
import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  db,
  proposalsTable,
  jobsTable,
  jobMaterialsTable,
  materialsTable,
  invoicesTable,
  auditEventsTable,
  type ProposalInsert,
  type JobInsert,
  type JobMaterialInsert,
  type MaterialInsert,
  type InvoiceInsert,
  type InvoiceLineItem,
} from "@workspace/db";
import {
  ListProposalsResponse,
  CreateProposalBody,
  UpdateProposalParams,
  UpdateProposalBody,
  UpdateProposalResponse,
  ConvertProposalParams,
  ConvertProposalResponse,
} from "@workspace/api-zod";
import { stripNulls } from "../lib/strip-nulls";
import { queueQuickBooksReview } from "../lib/quickbooks-queue";
import { convertProposal } from "../lib/conversions";
import { jobCutoverMoneyKeys, jobMigrationCutover } from "../lib/job-cutover";
import { presentCutoverInvoice } from "../lib/job-cutover-invoices";
import { domainRoute } from "../lib/domain-http";
import { ensureCustomer, validateCustomerLinks } from "../lib/estimate-service";
import { assertRevision, DomainError } from "../lib/operations-rules";
import { proposalDepositError } from "@workspace/domain";
import { assertFinancialAssignmentChange, financialScope, presentConversionInvoice, presentJobFinancials, presentProposalFinancials } from "../lib/financial-access";
import { requireEditRevision } from "../lib/edit-preconditions";

const router: IRouter = Router();

function assertLineQuantities(items: ProposalInsert["lineItems"]) {
  for (const item of items ?? []) {
    if (!Number.isFinite(item.quantity) || item.quantity <= 0)
      throw new DomainError(400, `Enter a quantity greater than zero for ${item.name || "each quoted item"}.`);
  }
}

function generateShareToken(): string {
  return randomBytes(12).toString("hex");
}

function nextNumber(existing: string[], prefix: string): string {
  const nums = existing
    .map((n) => parseInt(n.replace(/\D/g, ""), 10))
    .filter((n) => !Number.isNaN(n));
  const max = nums.length ? Math.max(...nums) : 1000;
  return `${prefix}-${max + 1}`;
}

/** Resolve the dollar deposit for a proposal from its deposit terms. */
export function depositAmountFor(proposal: {
  depositType: string;
  depositValue: number;
  estimatedPrice: number;
}): number {
  if (proposal.depositType === "percent") {
    return (
      Math.round(
        (proposal.estimatedPrice || 0) * (proposal.depositValue || 0),
      ) / 100
    );
  }
  if (proposal.depositType === "amount") {
    return proposal.depositValue || 0;
  }
  return 0;
}

router.get("/proposals", async (req, res): Promise<void> => {
  const access = await financialScope(req);
  const proposals = await db.select().from(proposalsTable);
  res.json(ListProposalsResponse.parse(proposals.map(stripNulls)).map(proposal => presentProposalFinancials(proposal, access)));
});

router.post(
  "/proposals",
  domainRoute(async (req, res) => {
    const parsed = CreateProposalBody.safeParse(req.body);
    if (!parsed.success) {
      req.log.warn({ diagnostic: "request_validation_failed" }, "Invalid proposal body");
      res.status(400).json({ error: parsed.error.message });
      return;
    }

    const depositError = proposalDepositError({ depositType: parsed.data.depositType ?? "none", depositValue: parsed.data.depositValue ?? 0, estimatedPrice: parsed.data.estimatedPrice });
    if (depositError) throw new DomainError(400, depositError);
    assertLineQuantities(parsed.data.lineItems);
    const now = new Date().toISOString();
    const access = await financialScope(req);
    if (access.role === "sales") {
      if (parsed.data.salespersonId && parsed.data.salespersonId !== access.salespersonId) throw new DomainError(403, "Create a proposal for your own sales assignment; the owner can reassign it afterward.");
      parsed.data.salespersonId = access.salespersonId ?? undefined;
    }
    const values: ProposalInsert = {
      ...parsed.data,
      id: randomUUID(),
      shareToken: generateShareToken(),
      sentAt: parsed.data.status === "Sent" ? now : null,
      createdAt: now,
    };

    const proposal = await db.transaction(async (tx) => {
      const customerId = await ensureCustomer(tx, parsed.data);
      const [row] = await tx
        .insert(proposalsTable)
        .values({ ...values, customerId })
        .returning();
      return row;
    });
    await queueQuickBooksReview(
      "estimate",
      proposal.id,
      "create",
      stripNulls(proposal),
      ["Customer must be reconciled before this estimate is approved"],
    );
    res.status(201).json(presentProposalFinancials(UpdateProposalResponse.parse(stripNulls(proposal)), access));
  }),
);

router.patch(
  "/proposals/:id",
  domainRoute(async (req, res) => {
    const params = UpdateProposalParams.parse(req.params);
    // Missing preconditions cannot be treated as permission to overwrite the
    // current row. Validate before parsing so callers receive a useful 428.
    requireEditRevision(req.body?.revision);
    const parsed = UpdateProposalBody.strict().safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.message });
      return;
    }
    const { revision, ...data } = parsed.data;
    const access = await financialScope(req);
    assertLineQuantities(data.lineItems);
    const proposal = await db.transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(proposalsTable)
        .where(eq(proposalsTable.id, params.id))
        .for("update");
      if (!current) throw new DomainError(404, "Proposal not found");
      assertRevision(current.revision, revision);
      assertFinancialAssignmentChange(access, current, data);
      const depositError = proposalDepositError({ ...current, ...data });
      if (depositError) throw new DomainError(400, depositError);
      if (["Accepted", "Declined"].includes(current.status))
        throw new DomainError(
          409,
          "Accepted and declined quotes are preserved. Create a new draft for changes.",
        );
      await validateCustomerLinks(
        tx,
        data.customerId === undefined ? current.customerId : data.customerId,
        data.siteId === undefined ? current.siteId : data.siteId,
      );
      const now = new Date().toISOString();
      const updates: Partial<ProposalInsert> = {
        ...data,
        revision: current.revision + 1,
      };
      if (data.status === "Sent" && !current.sentAt) updates.sentAt = now;
      if (data.status === "Viewed" && !current.viewedAt) updates.viewedAt = now;
      if (data.status === "Accepted" && !current.acceptedAt)
        updates.acceptedAt = now;
      if (data.status === "Declined" && !current.declinedAt)
        updates.declinedAt = now;
      if (data.status === "Sent" && !current.shareToken)
        updates.shareToken = generateShareToken();
      if (
        current.estimateSnapshot &&
        [
          "lineItems",
          "estimatedPrice",
          "roomList",
          "totalSqFt",
          "flooringType",
          "estimateSnapshot",
        ].some((key) => key in data)
      )
        throw new DomainError(
          409,
          "Revise pricing through a new estimate draft to keep the reviewed cost snapshot consistent.",
        );
      const [row] = await tx
        .update(proposalsTable)
        .set(updates)
        .where(eq(proposalsTable.id, current.id))
        .returning();
      await tx.insert(auditEventsTable).values({
        id: randomUUID(), actorUserId: req.auth!.userId,
        action: "proposal.updated", entityType: "proposal", entityId: current.id,
        ipAddress: req.ip ?? "", createdAt: now,
        details: {
          beforeRevision: current.revision, afterRevision: row.revision,
          changes: Object.fromEntries(Object.keys(data).map(key => [key, {
            before: (current as unknown as Record<string, unknown>)[key] ?? null,
            after: (row as unknown as Record<string, unknown>)[key] ?? null,
          }])),
        },
      });
      return row;
    });
    await queueQuickBooksReview(
      "estimate",
      proposal.id,
      "update",
      stripNulls(proposal),
      ["Customer must be reconciled before approval"],
    );
    res.json(presentProposalFinancials(UpdateProposalResponse.parse(stripNulls(proposal)), access));
  }),
);

router.post(
  "/proposals/:id/convert",
  domainRoute(async (req, res) => {
    const access = await financialScope(req);
    const result = await db.transaction((tx) =>
      convertProposal(tx, String(req.params.id),{expectedCutoverRevision:req.body?.expectedCutoverRevision,actorUserId:req.auth!.userId}),
    );
    const response=ConvertProposalResponse.parse({
        job: {...stripNulls(result.job),...Object.fromEntries(jobCutoverMoneyKeys.map(key=>[key,result.job[key]]))},
        invoice: stripNulls(result.invoice),
        materialsCreated: result.materialsCreated,
      });
    res.json({...response,job:presentJobFinancials({...response.job,migrationCutover:await jobMigrationCutover(db,result.job)},access),invoice:presentConversionInvoice({...response.invoice,...("invoiceFinancialFingerprint"in await presentCutoverInvoice(db,result.invoice)?{invoiceFinancialFingerprint:(await presentCutoverInvoice(db,result.invoice)).invoiceFinancialFingerprint}:{})},access)});
  }),
);

export default router;
