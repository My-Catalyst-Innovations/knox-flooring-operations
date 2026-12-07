type SalesActor = { role: string; email: string };
type SalesIdentity = { id: string; email: string };

/** Email is the existing account identity. Names are not unique assignments. */
export function salesPerformanceScope<T extends SalesIdentity>(actor: SalesActor, salespeople: T[]) {
  if (actor.role === "owner") return { scope: "company" as const, salespeople };
  const email = actor.email.trim().toLowerCase();
  const matches = email ? salespeople.filter(rep => rep.email.trim().toLowerCase() === email) : [];
  // Duplicate or missing matches must not fall back to a company-wide report.
  return matches.length === 1
    ? { scope: "assigned" as const, salespeople: matches }
    : { scope: "unlinked" as const, salespeople: [] as T[] };
}

export function assignedSalesRecords<T extends { salespersonId?: string | null }>(records: T[], salespeople: SalesIdentity[]) {
  const ids = new Set(salespeople.map(rep => rep.id));
  return records.filter(record => record.salespersonId && ids.has(record.salespersonId));
}
