import type { QuickBooksRefundReviewInput } from "@workspace/api-client-react";
export type RefundRecoveryScope = { userId: string; realmId: string; environment: string };
export type RefundPendingRequest = { sourceId: string; sourceVersionId: string; body: QuickBooksRefundReviewInput & { fingerprint: string } };
export const isRefundUuid = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
const prefix = "works-qbo-refund-review-v1:";
function key(scope: RefundRecoveryScope) { if (!scope.userId || scope.userId.length > 100 || /[\p{Cc}]/u.test(scope.userId) || !/^\d{1,30}$/.test(scope.realmId) || !["sandbox", "production"].includes(scope.environment)) throw Error("The recovery scope could not be verified."); return prefix + encodeURIComponent(scope.userId) + ":" + scope.realmId + ":" + scope.environment; }
function valid(value: unknown): value is RefundPendingRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const pending = value as RefundPendingRequest, body = pending.body;
  return Object.keys(pending).sort().join(",") === "body,sourceId,sourceVersionId" && isRefundUuid(pending.sourceId) && isRefundUuid(pending.sourceVersionId) && Boolean(body) && typeof body === "object" && !Array.isArray(body)
    && Object.keys(body).sort().join(",") === "amountCents,connectionId,decision,fingerprint,invoiceId,reason,requestKey" && isRefundUuid(body.connectionId) && isRefundUuid(body.invoiceId) && isRefundUuid(body.requestKey)
    && Number.isSafeInteger(body.amountCents) && body.amountCents >= 0 && (body.decision === "revoke" ? body.amountCents === 0 : body.decision === "associate" && body.amountCents > 0)
    && typeof body.reason === "string" && body.reason.length >= 10 && body.reason.length <= 2000 && !/[\p{Cc}]/u.test(body.reason) && typeof body.fingerprint === "string" && /^[a-f0-9]{64}$/.test(body.fingerprint);
}
export function loadRefundRecovery(scope: RefundRecoveryScope): RefundPendingRequest | undefined {
  const name = key(scope); let raw: string | null;
  try { raw = sessionStorage.getItem(name); } catch { throw Error("Browser recovery storage is unavailable. Review saved history before another refund decision."); }
  if (!raw) return;
  let parsed: any; try { if (raw.length > 12000) throw Error(); parsed = JSON.parse(raw); } catch { throw Error("The saved refund recovery entry could not be read. Keep this tab and review saved history before another decision."); }
  if (parsed?.version !== 1 || parsed.scope?.userId !== scope.userId || parsed.scope?.realmId !== scope.realmId || parsed.scope?.environment !== scope.environment || !valid(parsed.pending)) { throw Error("The saved refund recovery entry could not be verified. Keep this tab and review saved history before another decision."); }
  return parsed.pending;
}
export function storeRefundRecovery(scope: RefundRecoveryScope, pending: RefundPendingRequest) {
  if (!valid(pending)) throw Error("The exact refund recovery request could not be verified. No save was sent.");
  const name = key(scope), existing = loadRefundRecovery(scope);
  if (existing && JSON.stringify(existing) !== JSON.stringify(pending)) throw Error("An earlier refund request still needs confirmation. Check that saved request first.");
  const raw = JSON.stringify({ version: 1, scope, pending });
  try { let count = 0; for (let index = 0; index < sessionStorage.length; index++) if (sessionStorage.key(index)?.startsWith(prefix)) count++; if (raw.length > 12000 || !existing && count >= 32) throw Error(); sessionStorage.setItem(name, raw); if (sessionStorage.getItem(name) !== raw) throw Error(); }
  catch { throw Error("The browser could not retain the exact recovery request. No save was sent; keep this draft and try again."); }
}
export function clearRefundRecovery(scope: RefundRecoveryScope) { sessionStorage.removeItem(key(scope)); }
