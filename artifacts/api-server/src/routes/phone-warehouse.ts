import { Router } from "express";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db, productsTable } from "@workspace/db";
import { currentWorkspace, workspaceEnvironment } from "@workspace/db/workspace";
import { requireOwner, requireRole } from "../middlewares/auth";
import { domainRoute, parse } from "../lib/domain-http";
import { DomainError } from "../lib/operations-rules";
import { trainingPracticeAccess } from "../lib/training-practice";
import { createPhoneWarehouseKit, readPhoneWarehouseKit } from "../lib/phone-warehouse-kit";
import { productIdForCode } from "../lib/inventory-product-code";

const router = Router();
router.use("/inventory", requireRole("owner", "operations"));
function access(host: string) {
  const practice = trainingPracticeAccess(workspaceEnvironment(), host, !currentWorkspace());
  return { available: practice.enabled, practiceUrl: practice.url,
    ...(!practice.enabled ? { reason: "Practice inventory is only available in the isolated practice workspace, with external integrations and background workers disabled." } : {}) };
}

router.get("/inventory/phone-test-kit", domainRoute(async (req, res) => {
  const state = access(req.get("host") ?? "");
  res.json({ ...state, kit: state.available ? await readPhoneWarehouseKit(db) : null });
}));

router.post("/inventory/phone-test-kit", requireOwner, domainRoute(async (req, res) => {
  parse(z.object({}).strict(), req.body ?? {});
  const state = access(req.get("host") ?? "");
  if (!state.available) throw new DomainError(403, state.reason!);
  const result = await createPhoneWarehouseKit(req.auth!.userId, req.ip);
  res.status(result.created ? 201 : 200).json({ ...state, ...result });
}));

router.get("/inventory/resolve-code", domainRoute(async (req, res) => {
  const { code } = parse(z.object({ code: z.string().trim().min(1).max(512) }).strict(), req.query);
  const productId = await productIdForCode(db, code);
  const [product] = await db.select().from(productsTable).where(eq(productsTable.id, productId));
  if (!product || !product.active || product.inventoryType !== "Inventory")
    throw new DomainError(409, "This code does not identify an active stocked product. Review its catalog record.");
  res.json({ code, productId, sku: product.sku, name: product.name });
}));

export default router;
