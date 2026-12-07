import { pollFailureCategory } from "./integration-health";

type Company = { id: string; realmId: string; environment: string };
type RecordObservation = (action: string, data: { entityType: string; entityId: string; details: Record<string, unknown> }) => Promise<void>;
/** Caller supplies an audit writer that cannot mask the actual polling result. */
export async function observeQuickBooksPoll(company: Company, work: () => Promise<boolean>, record: RecordObservation) {
  const scope = { entityType: "quickbooks_connection", entityId: company.id, details: { realmId: company.realmId, environment: company.environment } };
  let saved: boolean;
  try { saved = await work(); }
  catch (error) {
    await record("quickbooks.poll_failed", { ...scope, details: { ...scope.details, errorCategory: pollFailureCategory(error) } });
    throw error;
  }
  if (saved) await record("quickbooks.poll_succeeded", scope);
}
