import { Router, type IRouter } from "express";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  db,
  invoicesTable,
  jobCutoversTable,
  auditEventsTable,
  quickbooksSyncJobsTable,
  type InvoiceInsert,
  type InvoiceLineItem,
} from "@workspace/db";
import {
  ListInvoicesResponse,
  CreateInvoiceBody,
  UpdateInvoiceParams,
  UpdateInvoiceBody,
  UpdateInvoiceResponse,
  DeleteInvoiceParams,
} from "@workspace/api-zod";
import { stripNulls } from "../lib/strip-nulls";
import { queueQuickBooksReview, quickBooksReviewRow } from "../lib/quickbooks-queue";
import { createOnce } from "../lib/creation-request";
import { nextDocumentNumber } from "../lib/conversions";
import { domainRoute } from "../lib/domain-http";
import { DomainError } from "../lib/operations-rules";
import { invoiceSubtotal } from "@workspace/domain";
import {
  assertCutoverInvoiceCreate,
  consumeCutoverInvoice,
  cutoverInvoiceFingerprint,
  presentCutoverInvoice,
  replayCutoverInvoice,
  updateCutoverInvoiceClaim,
  assertCutoverInvoiceReadback,
} from "../lib/job-cutover-invoices";
import { lockedCutoverJob } from "../lib/job-cutover";
import { assertEditTimestamp, nextEditTimestamp, requireEditTimestamp } from "../lib/edit-preconditions";
const router: IRouter = Router();
function totals(
  lines: InvoiceLineItem[],
  tax = 0,
  discount = 0,
  deposit = 0,
  paid = 0,
) {
  const subtotal = invoiceSubtotal(lines),
    taxableAmount = Math.max(0, subtotal - discount),
    total = Math.max(0, taxableAmount + tax);
  return {
    subtotal,
    taxableAmount,
    total,
    balanceAmount: Math.max(0, total - deposit - paid),
  };
}
async function response(invoice: typeof invoicesTable.$inferSelect) {
  const output = await presentCutoverInvoice(db, invoice);
  return {
    ...UpdateInvoiceResponse.parse(stripNulls(invoice)),
    ...("invoiceFinancialFingerprint" in output
      ? { invoiceFinancialFingerprint: output.invoiceFinancialFingerprint }
      : {}),
  };
}
router.get(
  "/invoices",
  domainRoute(async (_req, res) => {
    const rows = await db.select().from(invoicesTable);
    res.json(await Promise.all(rows.map(response)));
  }),
);
router.post(
  "/invoices",
  domainRoute(async (req, res) => {
    const parsed = CreateInvoiceBody.safeParse(req.body);
    if (!parsed.success) {
      req.log.warn({ diagnostic: "request_validation_failed" }, "Invalid invoice body");
      throw new DomainError(400, parsed.error.message);
    }
    const { requestKey: _requestKey, ...data } = parsed.data;
    const
      now = new Date().toISOString(),
      lineItems = data.lineItems as InvoiceLineItem[];
    const payload = { ...data, lineItems };
    const requested={lineItems,taxAmount:data.taxAmount??0,discountAmount:data.discountAmount??0,depositAmount:data.depositAmount??0,...totals(lineItems,data.taxAmount??0,data.discountAmount??0,data.depositAmount??0)};
    let importedReplay = false;
    const result = await createOnce({
      requestKey: req.body.requestKey, actorUserId: req.auth!.userId,
      operation: "invoice.create", payload,
      load: async (tx, id) => (await tx.select().from(invoicesTable).where(eq(invoicesTable.id, id)))[0],
      create: async (tx) => {
      const job = await lockedCutoverJob(tx, data.jobId);
      const replay = await replayCutoverInvoice(
        tx,
        job,
        req.body.requestKey,
        payload,
      );
      // Preexisting imported requests retain their original fingerprint and
      // replay behavior even when they predate general creation receipts.
      if (replay) { importedReplay = true; return replay; }
      await assertCutoverInvoiceCreate(
        tx,
        job,
        req.body.expectedCutoverRevision,
      );
      const [invoice] = await tx
        .insert(invoicesTable)
        .values({
          ...data,
          id: randomUUID(),
          customerId: job.customerId,
          invoiceNumber: await nextDocumentNumber(tx, "invoice"),
          ...requested,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      await consumeCutoverInvoice(
        tx,
        job,
        invoice,
        req.body.requestKey,
        payload,
        req.auth!.userId,
        req.body.expectedCutoverRevision,
        requested,
      );
      // The local invoice, approval suggestion and replay receipt commit as
      // one unit. An interrupted response cannot strand or duplicate a review.
      await tx.insert(quickbooksSyncJobsTable).values(quickBooksReviewRow(
        "invoice", invoice.id, "create", stripNulls(invoice),
        invoice.taxCode ? [] : ["Confirm the QuickBooks tax code before approval"],
      )).onConflictDoNothing();
      return invoice;
      },
    });
    const replayed = result.replayed || importedReplay;
    res.setHeader("Idempotency-Status", replayed ? "replayed" : result.protected ? "created" : "unprotected");
    res.status(replayed ? 200 : 201).json(await response(result.record));
  }),
);
router.patch(
  "/invoices/:id",
  domainRoute(async (req, res) => {
    const expectedUpdatedAt = requireEditTimestamp(req.body.expectedUpdatedAt);
    const params = UpdateInvoiceParams.parse(req.params),
      parsed = UpdateInvoiceBody.safeParse(req.body);
    if (!parsed.success) throw new DomainError(400, parsed.error.message);
    const { expectedUpdatedAt: _precondition, ...data } = parsed.data;
    if (Object.hasOwn(req.body, "jobId"))
      throw new DomainError(
        400,
        "Invoice job attribution cannot be changed through an invoice edit.",
      );
    // Lock jobs in deterministic order before invoice/request rows. Recheck the
    // discovered attribution under those locks rather than trusting this read.
    const [seen] = await db
      .select()
      .from(invoicesTable)
      .where(eq(invoicesTable.id, params.id));
    if (!seen) throw new DomainError(404, "Invoice not found.");
    const invoice = await db.transaction(async (tx) => {
      const ids = [seen.jobId];
      const jobs = [];
      for (const id of ids) jobs.push(await lockedCutoverJob(tx, id));
      const [current] = await tx
        .select()
        .from(invoicesTable)
        .where(eq(invoicesTable.id, params.id))
        .for("update");
      if (!current || current.jobId !== seen.jobId)
        throw new DomainError(
          409,
          "Invoice attribution changed. Refresh before editing.",
        );
      assertEditTimestamp(current.updatedAt, expectedUpdatedAt);
      const job = jobs.find((row) => row.id === current.jobId)!;
      const oldLines = new Map(
        current.lineItems.map((line) => [line.id, line]),
      );
      const lineItems =
        data.lineItems?.map((line) => {
          const old = oldLines.get(line.id),
            productId = line.productId ?? old?.productId,
            sku =
              line.sku ?? (productId === old?.productId ? old?.sku : undefined);
          return { ...line, productId, sku };
        }) ?? current.lineItems;
      const updates: Partial<InvoiceInsert> = {
        ...data,
        updatedAt: nextEditTimestamp(current.updatedAt),
      };
      if (
        data.lineItems ||
        data.taxAmount !== undefined ||
        data.discountAmount !== undefined ||
        data.depositAmount !== undefined
      )
        Object.assign(updates, {
          lineItems,
          ...totals(
            lineItems,
            data.taxAmount ?? current.taxAmount,
            data.discountAmount ?? current.discountAmount,
            data.depositAmount ?? current.depositAmount,
            current.paidAmount,
          ),
        });
      const next = { ...current, ...updates } as typeof current;
      const cutoverEdit=await updateCutoverInvoiceClaim(
        tx,
        job,
        current,
        next,
        req.body.expectedCutoverRevision,
        req.body.expectedInvoiceFingerprint,
      );
      const [saved] = await tx
        .update(invoicesTable)
        .set(updates)
        .where(eq(invoicesTable.id, current.id))
        .returning();
      if(cutoverEdit)assertCutoverInvoiceReadback(saved,next);
      await tx.insert(auditEventsTable).values({
        id: randomUUID(), actorUserId: req.auth!.userId,
        action: "invoice.updated", entityType: "invoice", entityId: current.id,
        ipAddress: req.ip ?? "", createdAt: saved.updatedAt,
        details: {
          beforeUpdatedAt: current.updatedAt, afterUpdatedAt: saved.updatedAt,
          changes: Object.fromEntries(Object.keys(updates).filter(key => key !== "updatedAt").map(key => [key, {
            before: (current as unknown as Record<string, unknown>)[key] ?? null,
            after: (saved as unknown as Record<string, unknown>)[key] ?? null,
          }])),
        },
      });
      return saved;
    });
    await queueQuickBooksReview(
      "invoice",
      invoice.id,
      "update",
      stripNulls(invoice),
      invoice.taxCode
        ? []
        : ["Confirm the QuickBooks tax code before approval"],
    );
    res.json(await response(invoice));
  }),
);
router.delete(
  "/invoices/:id",
  domainRoute(async (req, res) => {
    const params = DeleteInvoiceParams.parse(req.params),
      [seen] = await db
        .select()
        .from(invoicesTable)
        .where(eq(invoicesTable.id, params.id));
    if (!seen) throw new DomainError(404, "Invoice not found.");
    await db.transaction(async (tx) => {
      await lockedCutoverJob(tx, seen.jobId);
      const [current] = await tx
        .select()
        .from(invoicesTable)
        .where(eq(invoicesTable.id, seen.id))
        .for("update");
      if (!current || current.jobId !== seen.jobId)
        throw new DomainError(409, "Invoice changed. Refresh before deleting.");
      const [state] = await tx
        .select()
        .from(jobCutoversTable)
        .where(eq(jobCutoversTable.jobId, current.jobId));
      if (state)
        throw new DomainError(
          409,
          "Imported-job invoices and their billing consumption are retained. Delete, void, refund or payment status cannot silently replenish remaining capacity.",
        );
      await tx.delete(invoicesTable).where(eq(invoicesTable.id, current.id));
    });
    res.status(204).end();
  }),
);
export default router;
