import { Router } from "express";
import { Readable } from "node:stream";
import { z } from "zod";
import {
  financialCutoverColumns,
  financialCutoverMaxBytes,
} from "@workspace/domain";
import { requireOwner } from "../middlewares/auth";
import { domainRoute, parse, revision } from "../lib/domain-http";
import { safeFileHeaders } from "../lib/file-store";
import {
  acceptFinancialCutover,
  approveFinancialCutover,
  commitFinancialCutover,
  financialCutoverChoices,
  financialCutoverSource,
  listFinancialCutovers,
  previewFinancialCutover,
  readFinancialCutover,
  reconcileFinancialCutover,
  reviewFinancialCutover,
} from "../lib/financial-cutover";
import {
  reviewFinancialOpeningCost,
  commitFinancialOpeningCost,
  listFinancialOpeningCosts,
  financialOpeningCostChoices,
} from "../lib/financial-opening-cost";
const router = Router(),
  prefix = "/financial-cutover-imports";
router.use(prefix, requireOwner, (_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});
const text = (max: number, min = 1) =>
  z
    .string()
    .trim()
    .min(min)
    .max(max)
    .refine((value) => !/[\p{Cc}]/u.test(value));
const uuid = z.string().uuid(),
  fingerprint = z.string().regex(/^[a-f0-9]{64}$/),
  cents = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const noQuery = (value: unknown) => parse(z.object({}).strict(), value);
const parameter = (value: unknown) => parse(uuid, value);
const sourceFile = z
  .object({
    fileName: text(200),
    csv: z.string().min(1).max(financialCutoverMaxBytes),
  })
  .strict();
const mapping = z
  .object({
    direction: z.enum(["ar", "ap"]),
    sourcePartyId: text(160),
    partyId: uuid,
    partyRevision: revision,
    jobs: z
      .array(
        z
          .object({
            sourceJobId: text(160),
            jobId: uuid,
            jobRevision: revision,
          })
          .strict(),
      )
      .max(200),
  })
  .strict();
const documentLink = z
  .object({
    sourceDocumentId: text(160),
    connectionId: uuid,
    realmId: z.string().regex(/^[0-9]{1,30}$/),
    environment: z.enum(["sandbox", "production"]),
    entityId: z.string().regex(/^[1-9][0-9]{0,29}$/),
  })
  .strict();
router.get(
  `${prefix}/template`,
  domainRoute(async (req, res) => {
    noQuery(req.query);
    res.json(
      Object.fromEntries(
        Object.entries(financialCutoverColumns).map(([key, columns]) => [
          key,
          columns.join(",") + "\n",
        ]),
      ),
    );
  }),
);
router.get(
  `${prefix}/choices`,
  domainRoute(async (req, res) => {
    const input = parse(
      z.object({ q: text(80, 0).default("") }).strict(),
      req.query,
    );
    res.json(await financialCutoverChoices(input.q ?? ""));
  }),
);
router.get(
  prefix,
  domainRoute(async (req, res) => {
    noQuery(req.query);
    res.json(await listFinancialCutovers());
  }),
);
router.post(
  `${prefix}/preview`,
  domainRoute(async (req, res) => {
    noQuery(req.query);
    const input = parse(
      z
        .object({
          sourceSystem: z.string().regex(/^[a-z0-9][a-z0-9._-]{1,79}$/),
          batchKey: text(120),
          cutoverDate: date,
          currency: z.literal("USD"),
          files: z
            .object({
              documents: sourceFile,
              settlements: sourceFile,
              allocations: sourceFile,
            })
            .strict(),
          controls: z
            .object({ arOpenCents: cents, apOpenCents: cents })
            .strict(),
          creditsAndRefundsCompleteness: z.enum(["unknown", "confirmed"]),
        })
        .strict(),
      req.body,
    );
    res
      .status(201)
      .json(await previewFinancialCutover(input, req.auth!.userId));
  }),
);
router.get(
  `${prefix}/:id/source/:kind`,
  domainRoute(async (req, res) => {
    noQuery(req.query);
    const kind = parse(
        z.enum(["documents", "settlements", "allocations"]),
        req.params.kind,
      ),
      file = await financialCutoverSource(parameter(req.params.id), kind),
      bytes = Buffer.from(file.csv, "utf8");
    res.set(
      safeFileHeaders(
        {
          name: file.fileName,
          type: "application/octet-stream",
          length: String(bytes.length),
          body: Readable.from(bytes),
        },
        true,
      ),
    );
    res.send(bytes);
  }),
);
router.get(
  `${prefix}/:id`,
  domainRoute(async (req, res) => {
    noQuery(req.query);
    res.json(await readFinancialCutover(parameter(req.params.id)));
  }),
);
router.post(
  `${prefix}/:id/review`,
  domainRoute(async (req, res) => {
    noQuery(req.query);
    const input = parse(
      z
        .object({
          revision,
          previewFingerprint: fingerprint,
          note: text(2000, 10),
          mappings: z.array(mapping).min(1).max(600),
          documentLinks: z.array(documentLink).max(200).default([]),
        })
        .strict(),
      req.body,
    );
    res.json(
      await reviewFinancialCutover(
        parameter(req.params.id),
        { ...input, documentLinks: input.documentLinks ?? [] },
        req.auth!.userId,
      ),
    );
  }),
);
router.post(
  `${prefix}/:id/approve`,
  domainRoute(async (req, res) => {
    noQuery(req.query);
    const input = parse(
      z
        .object({
          revision,
          reviewFingerprint: fingerprint,
          confirmHistoricalOnly: z.literal(true),
          confirmQuickBooksAuthority: z.literal(true),
        })
        .strict(),
      req.body,
    );
    res.json(
      await approveFinancialCutover(
        parameter(req.params.id),
        input,
        req.auth!.userId,
      ),
    );
  }),
);
router.post(
  `${prefix}/:id/commit`,
  domainRoute(async (req, res) => {
    noQuery(req.query);
    const input = parse(
      z
        .object({ revision, reviewFingerprint: fingerprint, approvalId: uuid })
        .strict(),
      req.body,
    );
    res.json(
      await commitFinancialCutover(
        parameter(req.params.id),
        input,
        req.auth!.userId,
      ),
    );
  }),
);
router.post(
  `${prefix}/:id/reconciliations`,
  domainRoute(async (req, res) => {
    noQuery(req.query);
    const input = parse(
      z
        .object({
          requestKey: uuid,
          expectedArOpenCents: cents,
          expectedApOpenCents: cents,
          evidenceReference: text(500),
          note: text(2000, 10),
          creditsAndRefundsCompletenessConfirmed: z.boolean().default(false),
        })
        .strict(),
      req.body,
    );
    res.json(
      await reconcileFinancialCutover(
        parameter(req.params.id),
        input,
        req.auth!.userId,
      ),
    );
  }),
);
router.post(
  `${prefix}/:id/acceptance`,
  domainRoute(async (req, res) => {
    noQuery(req.query);
    const input = parse(
      z
        .object({
          reconciliationId: uuid,
          note: text(2000, 10),
          confirmSourceReconciled: z.literal(true),
        })
        .strict(),
      req.body,
    );
    res.json(
      await acceptFinancialCutover(
        parameter(req.params.id),
        input,
        req.auth!.userId,
      ),
    );
  }),
);
router.get(
  `${prefix}/:id/opening-costs/choices`,
  domainRoute(async (req, res) => {
    const input = parse(
      z.object({ q: text(80, 0).default("") }).strict(),
      req.query,
    );
    res.json(
      await financialOpeningCostChoices(
        parameter(req.params.id),
        input.q ?? "",
      ),
    );
  }),
);
router.get(
  `${prefix}/:id/opening-costs`,
  domainRoute(async (req, res) => {
    noQuery(req.query);
    res.json(await listFinancialOpeningCosts(parameter(req.params.id)));
  }),
);
router.post(
  `${prefix}/:id/opening-costs/review`,
  domainRoute(async (req, res) => {
    noQuery(req.query);
    const input = parse(
      z
        .object({
          sourceStockId: text(160),
          openingMovementId: uuid,
          sourceQuantity: z
            .string()
            .regex(/^(?:0|[1-9][0-9]{0,11})(?:\.[0-9]{1,6})?$/),
          sourceValueCents: cents,
          evidenceReference: text(500),
          note: text(2000, 10),
        })
        .strict(),
      req.body,
    );
    res.json(
      await reviewFinancialOpeningCost(
        parameter(req.params.id),
        input,
        req.auth!.userId,
      ),
    );
  }),
);
router.post(
  `${prefix}/:id/opening-costs/:reviewId/commit`,
  domainRoute(async (req, res) => {
    noQuery(req.query);
    const input = parse(
      z
        .object({ fingerprint, confirmNoQuantityChange: z.literal(true) })
        .strict(),
      req.body,
    );
    res.json(
      await commitFinancialOpeningCost(
        parameter(req.params.id),
        parameter(req.params.reviewId),
        input.fingerprint,
        req.auth!.userId,
      ),
    );
  }),
);
export default router;
