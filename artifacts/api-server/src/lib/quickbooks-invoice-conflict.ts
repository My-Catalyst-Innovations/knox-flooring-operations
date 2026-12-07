const timestamp = (value: string, source: string): number => {
  const parsed = Date.parse(value);
  const calendarDay = Date.parse(`${value.slice(0, 10)}T00:00:00Z`);
  const validDay = Number.isFinite(calendarDay) && new Date(calendarDay).toISOString().slice(0, 10) === value.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(parsed) || !validDay || Number(value.slice(11, 13)) > 23) {
    throw new Error(`Cannot verify the ${source} invoice change time. Local values were preserved; review the synchronization history before retrying.`);
  }
  return parsed;
};

/** Compare instants: Intuit may return an offset while our audit timestamps use UTC. */
export function hasConcurrentQuickBooksInvoiceChanges(localUpdatedAt: string, lastSyncedAt: string | null | undefined, remoteUpdatedAt: unknown): boolean {
  if (!lastSyncedAt) return false;
  const synced = timestamp(lastSyncedAt, "last synchronized");
  const local = timestamp(localUpdatedAt, "local");
  if (local <= synced) return false;
  return timestamp(typeof remoteUpdatedAt === "string" ? remoteUpdatedAt : "", "QuickBooks") > synced;
}
