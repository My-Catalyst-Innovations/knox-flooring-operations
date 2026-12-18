import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { requireOwner } from "../middlewares/auth";
import { domainRoute, parse } from "../lib/domain-http";
import { DomainError } from "../lib/operations-rules";
import { getConnection } from "../lib/quickbooks";
import { quickBooksTransactionId } from "../lib/quickbooks-payment-evidence";
import { settlementEntity } from "../lib/quickbooks-refund-evidence";
import { importCustomerSettlement, invoiceSettlementHistory, listCustomerSettlements, previewRefundReview, readCustomerSettlement, saveRefundReview } from "../lib/quickbooks-customer-settlements";

const router = Router(), prefix = "/quickbooks/customer-settlements";
const actualOwner: RequestHandler = (req, res, next) => requireOwner(req, res, () => {
  if (req.auth?.role !== "owner") { res.status(403).json({ error: "Only the signed-in Owner outside role preview can review financial sources." }); return; }
  res.set("Cache-Control", "no-store"); next();
});
const uuid = z.string().uuid();
const review = z.object({ connectionId: uuid, invoiceId: uuid, amountCents: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  decision: z.enum(["associate", "revoke"]), reason: z.string().trim().min(10).max(2000).refine(value => !/[\p{Cc}]/u.test(value)), requestKey: uuid }).strict();
const noQuery = (query: unknown) => parse(z.object({}).strict(), query);
router.use(prefix, actualOwner);
router.get(prefix, domainRoute(async (req, res) => {
  const input = parse(z.object({ limit: z.coerce.number().int().min(1).max(100).default(50), offset: z.coerce.number().int().min(0).max(10000).default(0),
    realmId: quickBooksTransactionId.optional(), environment: z.enum(["sandbox", "production"]).optional() }).strict().refine(value => Boolean(value.realmId) === Boolean(value.environment), "Choose both company and environment."), req.query);
  res.json(await listCustomerSettlements({ ...input, limit: input.limit ?? 50, offset: input.offset ?? 0 }));
}));
router.post(`${prefix}/import-source`, domainRoute(async (req, res) => {
  noQuery(req.query);
  const input = parse(z.object({ connectionId: uuid, entityType: settlementEntity, providerId: quickBooksTransactionId }).strict(), req.body);
  const company = await getConnection();
  if (!company || company.status !== "connected" || company.id !== input.connectionId) throw new DomainError(409, "The QuickBooks company changed. Refresh before reading this source.");
  res.json(await importCustomerSettlement(input.entityType, input.providerId, company, { observation: "owner_exact_source_read", actorId: req.auth!.userId }));
}));
router.get(`${prefix}/:id`, domainRoute(async (req, res) => { const query = parse(z.object({ invoiceSearch: z.string().trim().max(80).default("") }).strict(), req.query); res.json(await readCustomerSettlement(parse(uuid, req.params.id), query.invoiceSearch ?? "")); }));
router.post(`${prefix}/:id/review-preview`, domainRoute(async (req, res) => { noQuery(req.query); res.json(await previewRefundReview(parse(uuid, req.params.id), parse(review, req.body))); }));
router.post(`${prefix}/:id/reviews`, domainRoute(async (req, res) => { noQuery(req.query); res.json(await saveRefundReview(parse(uuid, req.params.id), parse(review.extend({ fingerprint: z.string().regex(/^[a-f0-9]{64}$/) }), req.body), req.auth!.userId)); }));
router.get("/invoices/:id/settlement-history", actualOwner, domainRoute(async (req, res) => { noQuery(req.query); res.json(await invoiceSettlementHistory(parse(uuid, req.params.id))); }));
export default router;
