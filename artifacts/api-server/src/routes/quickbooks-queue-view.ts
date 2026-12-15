import { Router } from "express";
import { and, desc, eq, lt, lte, or, sql } from "drizzle-orm";
import { z } from "zod";
import { createHash } from "node:crypto";
import {
  db,
  invoicesTable,
  quickbooksSyncJobsTable as queue,
} from "@workspace/db";
import { workspaceScopeKey } from "@workspace/db/workspace";
import { requireOwner } from "../middlewares/auth";
import { domainRoute, parse } from "../lib/domain-http";
import { DomainError } from "../lib/operations-rules";

const router = Router();
const filter = z.string().regex(/^[a-z][a-z0-9_]{0,60}$/);
const cursorDate = z
  .string()
  .max(50)
  .refine((value) => {
    const shape =
      /^(\d{4}-\d{2}-\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/.exec(
        value,
      );
    if (!shape) return false;
    const day = new Date(`${shape[1]}T00:00:00Z`);
    return (
      Number.isFinite(day.getTime()) &&
      day.toISOString().slice(0, 10) === shape[1] &&
      Number.isFinite(Date.parse(value))
    );
  });
const input = z
  .object({
    pageSize: z.coerce.number().int().min(1).max(100).default(50),
    status: filter.default("all"),
    entityType: filter.default("all"),
    cursor: z.string().min(1).max(2000).optional(),
  })
  .strict();
const cursorSchema = z
  .object({
    version: z.literal(1),
    scope: z.string().regex(/^[a-f0-9]{64}$/),
    ceilingDate: cursorDate,
    ceilingId: z.string().min(1).max(200),
    beforeDate: cursorDate,
    beforeId: z.string().min(1).max(200),
    status: filter,
    entityType: filter,
  })
  .strict();
type Cursor = z.infer<typeof cursorSchema>;
function decode(value: string): Cursor {
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error();
    return cursorSchema.parse(
      JSON.parse(Buffer.from(value, "base64url").toString("utf8")),
    );
  } catch {
    throw new DomainError(
      400,
      "This queue page is no longer available. Refresh the queue and try again.",
    );
  }
}

router.get(
  "/quickbooks/queue/page",
  requireOwner,
  domainRoute(async (req, res) => {
    const query = parse(input, req.query) as z.output<typeof input>;
    const scopeKey = createHash("sha256")
      .update(workspaceScopeKey())
      .digest("hex");
    const cursor = query.cursor ? decode(query.cursor) : undefined;
    if (
      cursor &&
      (cursor.scope !== scopeKey ||
        cursor.status !== query.status ||
        cursor.entityType !== query.entityType)
    )
      throw new DomainError(
        400,
        "Refresh the queue when changing its filters.",
      );
    const page = await db.transaction(
      async (tx) => {
        const [head] = cursor
          ? [{ createdAt: cursor.ceilingDate, id: cursor.ceilingId }]
          : await tx
              .select({ createdAt: queue.createdAt, id: queue.id })
              .from(queue)
              .orderBy(desc(queue.createdAt), desc(queue.id))
              .limit(1);
        if (!head)
          return {
            items: [],
            total: 0,
            filteredTotal: 0,
            viewTotal: 0,
            statusCounts: {},
            entityCounts: {},
            nextCursor: null,
            hasMore: false,
          };
        // Keyset bounds avoid skipping older records when newer work is appended.
        // Every response's rows and counts share one read-only database snapshot.
        const scope = or(
          lt(queue.createdAt, head.createdAt),
          and(eq(queue.createdAt, head.createdAt), lte(queue.id, head.id)),
        );
        const filters = and(
          query.status === "all" ? undefined : eq(queue.status, query.status),
          query.entityType === "all"
            ? undefined
            : eq(queue.entityType, query.entityType),
        );
        const matching = and(scope, filters);
        const [statuses, entities, [count], [visible], records] =
          await Promise.all([
            tx
              .select({
                status: queue.status,
                count: sql<number>`count(*)::integer`,
              })
              .from(queue)
              .groupBy(queue.status),
            tx
              .select({
                entityType: queue.entityType,
                count: sql<number>`count(*)::integer`,
              })
              .from(queue)
              .groupBy(queue.entityType),
            tx
              .select({ count: sql<number>`count(*)::integer` })
              .from(queue)
              .where(filters),
            tx
              .select({ count: sql<number>`count(*)::integer` })
              .from(queue)
              .where(matching),
            tx
              .select({
                id: queue.id,
                entityType: queue.entityType,
                localId: queue.localId,
                action: queue.action,
                status: queue.status,
                warnings: queue.warnings,
                lastError: queue.lastError,
                createdAt: queue.createdAt,
                attempts: queue.attempts,
                nextAttemptAt: queue.nextAttemptAt,
                demoFlag: sql<unknown>`${queue.payload}->'demoSimulation'`,
                accountingReviewRequired: sql<boolean>`(${queue.entityType} = 'invoice' and exists (
          select 1 from ${invoicesTable} where ${invoicesTable.id} = ${queue.localId}
          and (${invoicesTable.taxAmount} <> 0 or ${invoicesTable.discountAmount} <> 0 or ${invoicesTable.depositAmount} <> 0 or ${invoicesTable.paidAmount} <> 0)))`,
              })
              .from(queue)
              .where(
                and(
                  matching,
                  cursor
                    ? or(
                        lt(queue.createdAt, cursor.beforeDate),
                        and(
                          eq(queue.createdAt, cursor.beforeDate),
                          lt(queue.id, cursor.beforeId),
                        ),
                      )
                    : undefined,
                ),
              )
              .orderBy(desc(queue.createdAt), desc(queue.id))
              .limit(query.pageSize + 1),
          ]);
        const hasMore = records.length > query.pageSize;
        // Preserve the legacy view's truthy simulation guard without exposing payloads.
        const items = records
          .slice(0, query.pageSize)
          .map(({ demoFlag, ...row }) => ({
            ...row,
            simulated: Boolean(demoFlag),
          }));
        const last = items.at(-1);
        const nextCursor =
          hasMore && last
            ? Buffer.from(
                JSON.stringify({
                  version: 1,
                  scope: scopeKey,
                  ceilingDate: head.createdAt,
                  ceilingId: head.id,
                  beforeDate: last.createdAt,
                  beforeId: last.id,
                  status: query.status,
                  entityType: query.entityType,
                } satisfies Cursor),
              ).toString("base64url")
            : null;
        return {
          items,
          total: statuses.reduce((total, row) => total + Number(row.count), 0),
          filteredTotal: Number(count.count),
          viewTotal: Number(visible.count),
          statusCounts: Object.fromEntries(
            statuses.map((row) => [row.status, Number(row.count)]),
          ),
          entityCounts: Object.fromEntries(
            entities.map((row) => [row.entityType, Number(row.count)]),
          ),
          hasMore,
          nextCursor,
        };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
    res.json({
      ...page,
      pageSize: query.pageSize,
      readAt: new Date().toISOString(),
    });
  }),
);

export default router;
