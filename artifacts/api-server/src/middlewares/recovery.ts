import type { NextFunction, Request, Response } from "express";

const readable = new Set(["jobs", "photos", "leads", "materials", "proposals", "salespeople", "invoices", "products", "settings", "tasks", "customers", "crews", "bookings", "callbacks", "inventory", "estimate-drafts", "metrics", "workspace-brand", "communications", "financial-cutover-imports"]);
const authReads = new Set(["/auth/session", "/auth/options", "/auth/profile"]);
/** Recovery retains real authentication but pauses every business mutation and integration. */
export function recoveryReadOnly(req: Request, res: Response, next: NextFunction) {
  if (process.env.READ_ONLY_RECOVERY !== "true") { next(); return; }
  res.setHeader("X-Catalyst-Mode", "read-only-recovery");
  const read = req.method === "GET" || req.method === "HEAD";
  const root = req.path.split("/").filter(Boolean)[0];
  // A preference lookup may retain unreconciled signed STOP evidence. Block the
  // entire prefix, including GET/HEAD, even if generic readable routes expand.
  const preferenceReconciliation = /^\/sms-preferences(?:\/|$)/i.test(req.path);
  if ((!preferenceReconciliation && read && (req.path === "/healthz" || authReads.has(req.path) || readable.has(root))) || (req.method === "POST" && ["/auth/login", "/auth/logout"].includes(req.path))) { next(); return; }
  res.status(503).json({ code: "READ_ONLY_RECOVERY", error: "Catalyst Works is in read-only recovery. Records are available to view; changes and integrations are paused." });
}
