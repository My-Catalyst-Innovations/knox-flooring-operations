import { Router } from "express";
import { z } from "zod";
import { db } from "@workspace/db";
import { domainRoute, parse } from "../lib/domain-http";
import { requireOwner, requireRole } from "../middlewares/auth";
import {
  createJobScopeRevision,
  readJobScopeRevisions,
} from "../lib/scope-revisions";
const router = Router();
const amount = z
  .number()
  .finite()
  .min(0)
  .max(1_000_000)
  .refine(
    (value) => Math.abs(value * 100 - Math.round(value * 100)) < 0.000001,
    "Use at most two decimal places.",
  );
const body = z
  .object({
    requestKey: z.string().uuid(),
    baseProposalId: z.string().min(1).max(200),
    expectedJobRevision: z.number().int().positive(),
    description: z.string().trim().min(10).max(2000),
    additionalPrice: amount,
    additionalMaterialCost: amount,
    additionalLaborCost: amount,
    forecastReviewed: z.literal(true),
  })
  .strict();
router.get(
  "/jobs/:id/scope-revisions",
  requireRole("owner"),
  requireOwner,
  domainRoute(async (req, res) => {
    parse(z.object({}).strict(), req.query);
    res.json(
      await db.transaction((tx) =>
        readJobScopeRevisions(tx, String(req.params.id)),
      ),
    );
  }),
);
router.post(
  "/jobs/:id/scope-revisions",
  requireRole("owner"),
  requireOwner,
  domainRoute(async (req, res) => {
    parse(z.object({}).strict(), req.query);
    const result = await db.transaction((tx) =>
      createJobScopeRevision(
        tx,
        String(req.params.id),
        parse(body, req.body),
        req.auth!.userId,
      ),
    );
    res.status(result.replay ? 200 : 201).json(result);
  }),
);
export default router;
