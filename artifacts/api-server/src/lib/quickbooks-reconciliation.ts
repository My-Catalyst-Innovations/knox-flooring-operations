import { createHash } from "node:crypto";
import { DomainError } from "./operations-rules";
type RemoteCustomer={Id:string;DisplayName?:string;PrimaryEmailAddr?:{Address?:string};PrimaryPhone?:{FreeFormNumber?:string}};
const normalize=(value:unknown)=>String(value??"").trim().toLowerCase().replace(/[^a-z0-9@]/g,"");
const normalizeEmail=(value:unknown)=>String(value??"").trim().toLowerCase();
const normalizePhone=(value:unknown)=>String(value??"").replace(/\D/g,"");
export function customerReconciliationMatches(local:{email?:string|null;phone?:string|null;customerName:string},customers:RemoteCustomer[],savedId?:string) {
  if(savedId)return customers.filter(row=>row.Id===savedId).map(row=>({id:row.Id,name:row.DisplayName,confidence:"exact"}));
  const email=normalizeEmail(local.email),phone=normalizePhone(local.phone),name=normalize(local.customerName);
  const matches=customers.filter(row=>(email&&normalizeEmail(row.PrimaryEmailAddr?.Address)===email)||(phone&&normalizePhone(row.PrimaryPhone?.FreeFormNumber)===phone)||(name&&normalize(row.DisplayName)===name));
  return matches.map(row=>({id:row.Id,name:row.DisplayName,confidence:matches.length===1&&email&&normalizeEmail(row.PrimaryEmailAddr?.Address)===email?"exact":"suggested"}));
}

type DecisionCompany = { id: string; realmId: string; environment: string };
type DecisionMapping = { id: string; entityType: string; localId: string; quickbooksId: string; realmId: string | null; environment: string | null; status: string; syncToken?: string; fingerprint?: string; updatedAt: string };
export type ReconciliationDecisionReview = {
  savedDecision: "unreviewed" | "linked" | "ignored" | "other_company";
  expectedMappingVersion: string;
  sourceFingerprint: string;
  savedCompany: { realmId: string | null; environment: string | null } | null;
};
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function reconciliationMappingVersion(entityType: string, localId: string, mapping?: DecisionMapping) {
  return digest([entityType, localId, mapping ? [mapping.id, mapping.quickbooksId, mapping.realmId, mapping.environment, mapping.status, mapping.syncToken ?? "", mapping.fingerprint ?? "", mapping.updatedAt] : null]);
}
export function reconciliationDecisionReview(company: DecisionCompany, entityType: "customer" | "item", source: Record<string, unknown>, mapping?: DecisionMapping): ReconciliationDecisionReview {
  const keys = entityType === "customer" ? ["id", "customerName", "customerId", "email", "phone", "address", "city", "revision", "updatedAt"] : ["id", "name", "sku", "barcode", "supplier", "category", "unit", "inventoryType", "active", "revision", "updatedAt"];
  const sameCompany = mapping?.realmId === company.realmId && mapping?.environment === company.environment;
  return {
    savedDecision: !mapping ? "unreviewed" : !sameCompany ? "other_company" : mapping.status === "ignored" ? "ignored" : mapping.status === "linked" ? "linked" : "unreviewed",
    expectedMappingVersion: reconciliationMappingVersion(entityType, String(source.id), mapping),
    sourceFingerprint: digest([entityType, keys.map(key => [key, source[key] ?? null])]),
    savedCompany: mapping ? { realmId: mapping.realmId, environment: mapping.environment } : null,
  };
}
export function assertReconciliationDecisionReview(current: ReconciliationDecisionReview, expected: { expectedMappingVersion: string; sourceFingerprint: string; confirmCompanyReplacement?: boolean }) {
  if (current.expectedMappingVersion !== expected.expectedMappingVersion || current.sourceFingerprint !== expected.sourceFingerprint)
    throw new DomainError(409, "This record or its saved QuickBooks decision changed. Import & reconcile again before choosing a decision; the earlier decision has been preserved.");
  if (current.savedDecision === "other_company" && !expected.confirmCompanyReplacement)
    throw new DomainError(409, "This record retains a decision for another QuickBooks company. Review that company and explicitly confirm replacing its single current mapping.");
}
export function assertNoRetainedReconciliationWork(rows: { status: string; attempts: number; approvedAt?: string | null; payload: Record<string, unknown> }[]) {
  const held = rows.some(row => row.status !== "completed" && (["approved", "processing", "retry"].includes(row.status) || row.attempts > 0 || !!row.approvedAt || Object.keys(row.payload ?? {}).some(key => /^quickBooks.*(?:Attempt|Approval)$/.test(key))));
  if (held) throw new DomainError(409, "An approved or earlier accounting submission still uses this record. Reconcile that original attempt before changing its QuickBooks decision. No queued approval or payload was changed.");
}
