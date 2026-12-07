import { createHash, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { creationRequestsTable, db } from "@workspace/db";
import { workspaceScopeKey } from "@workspace/db/workspace";
import type { Transaction } from "./estimate-service";
import { DomainError } from "./operations-rules";

export function creationFingerprint(value: unknown): string {
  function canonical(item: unknown): unknown {
    if (Array.isArray(item)) return item.map(canonical);
    if (item && typeof item === "object") return Object.fromEntries(Object.entries(item).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)]));
    return item;
  }
  return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}

export async function createOnce<T extends { id: string }>(options: {
  requestKey: unknown;
  actorUserId: string | undefined;
  operation: "lead.create" | "task.create" | "invoice.create";
  payload: unknown;
  create: (tx: Transaction) => Promise<T>;
  load: (tx: Transaction, id: string) => Promise<T | undefined>;
}): Promise<{ record: T; replayed: boolean; protected: boolean }> {
  // Existing API clients remain compatible. Only keyed requests can safely retry.
  if (options.requestKey === undefined) return { record: await db.transaction(options.create), replayed: false, protected: false };
  if (typeof options.requestKey !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(options.requestKey)) throw new DomainError(400, "A creation request key must contain 16–128 letters, numbers, hyphens or underscores.");
  if (!options.actorUserId) throw new DomainError(401, "Authentication is required to retry a saved request.");
  const scope = { workspaceKey: workspaceScopeKey() || "default", actorUserId: options.actorUserId, operation: options.operation, requestKey: options.requestKey };
  const fingerprint = creationFingerprint(options.payload);
  return db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(scope)}, 0))`);
    const [receipt] = await tx.select().from(creationRequestsTable).where(and(
      eq(creationRequestsTable.workspaceKey, scope.workspaceKey), eq(creationRequestsTable.actorUserId, scope.actorUserId),
      eq(creationRequestsTable.operation, scope.operation), eq(creationRequestsTable.requestKey, scope.requestKey),
    ));
    if (receipt) {
      if (receipt.payloadHash !== fingerprint) throw new DomainError(409, "This save was already used for different information. Review the original record before starting a new entry.");
      const record = await options.load(tx, receipt.resourceId);
      if (!record) throw new DomainError(410, "This entry was saved and later removed. It will not be recreated by retrying the old save.");
      return { record, replayed: true, protected: true };
    }
    const record = await options.create(tx);
    await tx.insert(creationRequestsTable).values({ id: randomUUID(), ...scope, payloadHash: fingerprint, resourceId: record.id, createdAt: new Date().toISOString() });
    return { record, replayed: false, protected: true };
  });
}
