import { Router, type IRouter } from "express";
import { eq, ne, or, and, inArray, sql } from "drizzle-orm";
import {
  db,
  jobsTable,
  jobPhotosTable,
  settingsTable,
  proposalsTable,
  invoicesTable,
  type ProposalRow,
} from "@workspace/db";
import {
  GetPublicJobParams,
  GetPublicJobResponse,
  GetPublicQuoteParams,
  GetPublicQuoteResponse,
  AcceptPublicQuoteParams,
  AcceptPublicQuoteBody,
  AcceptPublicQuoteResponse,
  DeclinePublicQuoteParams,
  DeclinePublicQuoteBody,
  DeclinePublicQuoteResponse,
} from "@workspace/api-zod";
import { stripNulls } from "../lib/strip-nulls";
import { depositAmountFor } from "./proposals";
import {hasScopeRevisionTag} from "../lib/scope-revisions";
import { isPortalPhoto, publishedLogoUrl } from "../lib/file-store";

const router: IRouter = Router();

async function publicQuotePayload(proposal: ProposalRow) {
  const [settings] = await db.select().from(settingsTable);
  return stripNulls({
    revision: proposal.revision,
    customerName: proposal.customerName,
    projectLocation: proposal.projectLocation,
    flooringType: proposal.flooringType,
    roomList: proposal.roomList,
    totalSqFt: proposal.totalSqFt,
    scopeOfWork: proposal.scopeOfWork,
    estimatedPrice: proposal.estimatedPrice,
    lineItems: proposal.lineItems.map(
      ({ id, name, category, sku, unit, quantity, unitPrice, lineTotal }) => ({
        id,
        name,
        category,
        sku,
        unit,
        quantity,
        unitPrice,
        lineTotal,
      }),
    ),
    expectedTimeline: proposal.expectedTimeline,
    materialAssumptions: proposal.materialAssumptions,
    exclusions: proposal.exclusions,
    warrantyNote: proposal.warrantyNote,
    depositType: proposal.depositType,
    depositValue: proposal.depositValue,
    depositAmount: depositAmountFor(proposal),
    paymentTerms: proposal.paymentTerms,
    status: proposal.status,
    acceptedAt: proposal.acceptedAt,
    declinedAt: proposal.declinedAt,
    signature: proposal.signature,
    company: {
      companyName: settings?.companyName ?? "",
      companyLogoUrl: publishedLogoUrl(settings?.companyLogoUrl),
      customerAccentColor: settings?.customerAccentColor ?? "#7B00F5",
      address: settings?.address ?? "",
      phone: settings?.phone ?? "",
      email: settings?.email ?? "",
      website: settings?.website ?? "",
    },
  });
}

async function findQuoteByToken(token: string): Promise<ProposalRow | null> {
  if (!token) return null;
  const [proposal] = await db
    .select()
    .from(proposalsTable)
    .where(eq(proposalsTable.shareToken, token));
  return proposal && proposal.shareToken ? proposal : null;
}

router.get("/public/jobs/:token", async (req, res): Promise<void> => {
  const params = GetPublicJobParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const [job] = await db
    .select()
    .from(jobsTable)
    .where(eq(jobsTable.shareToken, params.data.token));

  if (!job || !job.shareToken) {
    res.status(404).json({ error: "Job not found" });
    return;
  }

  const photos = await db
    .select()
    .from(jobPhotosTable)
    .where(eq(jobPhotosTable.jobId, job.id));

  const [settings] = await db.select().from(settingsTable);

  // Quote linked to this job (created from it or converted into it).
  const linkedProposals = await db
    .select()
    .from(proposalsTable)
    .where(
      or(
        eq(proposalsTable.convertedJobId, job.id),
        eq(proposalsTable.jobId, job.id),
      ),
    );
  // Prefer a converted quote, then most recently created.
  const proposal =
    linkedProposals.filter(row=>!hasScopeRevisionTag(row.estimateSnapshot)).sort((a, b) => {
      const aConv = a.convertedJobId === job.id ? 1 : 0;
      const bConv = b.convertedJobId === job.id ? 1 : 0;
      if (aConv !== bConv) return bConv - aConv;
      return (b.createdAt || "").localeCompare(a.createdAt || "");
    })[0] ?? null;

  const quote = proposal
    ? stripNulls({
        revision: proposal.revision,
        shareToken: proposal.shareToken,
        customerName: proposal.customerName,
        projectLocation: proposal.projectLocation,
        flooringType: proposal.flooringType,
        roomList: proposal.roomList,
        totalSqFt: proposal.totalSqFt,
        scopeOfWork: proposal.scopeOfWork,
        estimatedPrice: proposal.estimatedPrice,
        lineItems: proposal.lineItems.map(
          ({
            id,
            name,
            category,
            sku,
            unit,
            quantity,
            unitPrice,
            lineTotal,
          }) => ({
            id,
            name,
            category,
            sku,
            unit,
            quantity,
            unitPrice,
            lineTotal,
          }),
        ),
        expectedTimeline: proposal.expectedTimeline,
        materialAssumptions: proposal.materialAssumptions,
        exclusions: proposal.exclusions,
        warrantyNote: proposal.warrantyNote,
        depositType: proposal.depositType,
        depositValue: proposal.depositValue,
        depositAmount: depositAmountFor(proposal),
        paymentTerms: proposal.paymentTerms,
        status: proposal.status,
        acceptedAt: proposal.acceptedAt,
        declinedAt: proposal.declinedAt,
        signature: proposal.signature,
      })
    : null;

  const invoiceRows = await db
    .select()
    .from(invoicesTable)
    .where(
      and(eq(invoicesTable.jobId, job.id), ne(invoicesTable.status, "Draft")),
    );
  const sortedInvoices = [...invoiceRows].sort((a, b) =>
    (b.issueDate || "").localeCompare(a.issueDate || ""),
  );

  const invoices = sortedInvoices.map((inv) =>
    stripNulls({
      id: inv.id,
      invoiceNumber: inv.invoiceNumber,
      lineItems: inv.lineItems,
      subtotal: inv.subtotal,
      taxableAmount: inv.taxableAmount,
      taxAmount: inv.taxAmount,
      discountAmount: inv.discountAmount,
      total: inv.total,
      depositAmount: inv.depositAmount,
      paidAmount: inv.paidAmount,
      creditedAmount: inv.creditedAmount,
      balanceAmount: inv.balanceAmount,
      refundedAmount: inv.refundedAmount,
      taxCode: inv.taxCode,
      paymentReference: inv.paymentReference,
      paidAt: inv.paidAt,
      status: inv.status,
      issueDate: inv.issueDate,
      dueDate: inv.dueDate,
      notes: inv.notes,
    }),
  );

  // Payment balances are imported from QuickBooks when connected.
  const invoicedTotal = sortedInvoices
    .filter((inv) => inv.status !== "Voided")
    .reduce((sum, inv) => sum + (inv.total || 0), 0);
  const outstanding = sortedInvoices
    .filter((inv) => inv.status !== "Voided")
    .reduce((sum, inv) => sum + Math.max(0, inv.balanceAmount || 0), 0);
    const paidTotal = sortedInvoices.filter(inv => inv.status !== "Voided")
      .reduce((sum, inv) => sum + Math.max(0, inv.depositAmount + inv.paidAmount - inv.refundedAmount), 0);
    const creditedTotal = sortedInvoices.filter(inv => inv.status !== "Voided").reduce((sum, inv) => sum + (inv.creditedAmount ?? 0), 0);
    const refundedTotal = sortedInvoices.filter(inv => inv.status !== "Voided").reduce((sum, inv) => sum + inv.refundedAmount, 0);

  const publicJob = stripNulls({
    jobNumber: job.jobNumber,
    customerName: job.customerName,
    address: job.address,
    city: job.city,
    flooringType: job.flooringType,
    crewAssigned: job.crewAssigned,
    squareFootage: job.squareFootage,
    estStartDate: job.estStartDate,
    estCompletionDate: job.estCompletionDate,
    status: job.status,
    stageHistory: job.stageHistory,
    photos: photos.filter((photo) => isPortalPhoto(photo.objectPath)).map((photo) => stripNulls({
      ...photo,
      objectPath: `/api/public/jobs/${encodeURIComponent(params.data.token)}/photos/${encodeURIComponent(photo.id)}`,
    })),
    quote,
    invoices,
      balance: { invoicedTotal, paidTotal, creditedTotal, refundedTotal, outstanding },
    company: {
      companyName: settings?.companyName ?? "",
      companyLogoUrl: publishedLogoUrl(settings?.companyLogoUrl),
      customerAccentColor: settings?.customerAccentColor ?? "#7B00F5",
      address: settings?.address ?? "",
      phone: settings?.phone ?? "",
      email: settings?.email ?? "",
      website: settings?.website ?? "",
    },
  });

  res.json(GetPublicJobResponse.parse(publicJob));
});

router.get("/public/quotes/:token", async (req, res): Promise<void> => {
  const params = GetPublicQuoteParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  let proposal = await findQuoteByToken(params.data.token);
  if (!proposal) {
    res.status(404).json({ error: "Quote not found" });
    return;
  }

  // First view of a sent quote flips it to Viewed.
  if (proposal.status === "Sent") {
    const now = new Date().toISOString();
    const [updated] = await db
      .update(proposalsTable)
      .set({
        status: "Viewed",
        viewedAt: proposal.viewedAt ?? now,
        revision: sql`${proposalsTable.revision} + 1`,
      })
      .where(
        and(
          eq(proposalsTable.id, proposal.id),
          eq(proposalsTable.status, "Sent"),
          eq(proposalsTable.revision, proposal.revision),
        ),
      )
      .returning();
    proposal =
      updated ?? (await findQuoteByToken(params.data.token)) ?? proposal;
  }

  res.json(GetPublicQuoteResponse.parse(await publicQuotePayload(proposal)));
});

router.post("/public/quotes/:token/accept", async (req, res): Promise<void> => {
  const params = AcceptPublicQuoteParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const parsed = AcceptPublicQuoteBody.safeParse(req.body);
  if (!parsed.success) {
    res
      .status(400)
      .json({
        error:
          "Enter your signature and refresh the current quote before responding.",
      });
    return;
  }

  if (!parsed.data.signature.trim()) {
    res.status(400).json({ error: "A signature is required." });
    return;
  }

  const proposal = await findQuoteByToken(params.data.token);
  if (!proposal) {
    res.status(404).json({ error: "Quote not found" });
    return;
  }

  if (
    proposal.revision !== parsed.data.revision ||
    !["Sent", "Viewed"].includes(proposal.status)
  ) {
    res
      .status(409)
      .json({
        error:
          "This quote changed. Refresh and review its current terms before responding.",
      });
    return;
  }

  const now = new Date().toISOString();
  const [updated] = await db
    .update(proposalsTable)
    .set({
      status: "Accepted",
      acceptedAt: now,
      signature: parsed.data.signature.trim(),
      revision: proposal.revision + 1,
    })
    .where(
      and(
        eq(proposalsTable.id, proposal.id),
        inArray(proposalsTable.status, ["Sent", "Viewed"]),
        eq(proposalsTable.revision, proposal.revision),
      ),
    )
    .returning();

  if (!updated) {
    res
      .status(409)
      .json({
        error: "This quote changed. Refresh and review it before accepting.",
      });
    return;
  }
  res.json(AcceptPublicQuoteResponse.parse(await publicQuotePayload(updated)));
});

router.post(
  "/public/quotes/:token/decline",
  async (req, res): Promise<void> => {
    const params = DeclinePublicQuoteParams.safeParse(req.params);
    if (!params.success) {
      res.status(400).json({ error: params.error.message });
      return;
    }

    const parsed = DeclinePublicQuoteBody.safeParse(req.body);
    if (!parsed.success) {
      res
        .status(400)
        .json({
          error: "Refresh and review the current quote before responding.",
        });
      return;
    }

    const proposal = await findQuoteByToken(params.data.token);
    if (!proposal) {
      res.status(404).json({ error: "Quote not found" });
      return;
    }

    if (
      proposal.revision !== parsed.data.revision ||
      !["Sent", "Viewed"].includes(proposal.status)
    ) {
      res
        .status(409)
        .json({
          error:
            "This quote changed. Refresh and review its current terms before responding.",
        });
      return;
    }

    const now = new Date().toISOString();
    const [updated] = await db
      .update(proposalsTable)
      .set({
        status: "Declined",
        declinedAt: now,
        revision: proposal.revision + 1,
      })
      .where(
        and(
          eq(proposalsTable.id, proposal.id),
          inArray(proposalsTable.status, ["Sent", "Viewed"]),
          eq(proposalsTable.revision, parsed.data.revision),
        ),
      )
      .returning();

    if (!updated) {
      res
        .status(409)
        .json({ error: "This quote changed. Refresh before responding." });
      return;
    }
    res.json(
      DeclinePublicQuoteResponse.parse(await publicQuotePayload(updated)),
    );
  },
);

export default router;
