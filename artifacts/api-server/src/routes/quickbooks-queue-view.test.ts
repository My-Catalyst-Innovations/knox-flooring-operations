import express from "express";
import cookieParser from "cookie-parser";
import request from "supertest";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { readdir, readFile } from "node:fs/promises";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  scope: null as any,
  databases: {} as Record<string, any>,
  engines: [] as any[],
  reads: 0,
  process: vi.fn(),
  audit: vi.fn(),
  errors: vi.fn(),
}));
vi.mock("@workspace/db", async () => {
  const schema = await import("@workspace/db/schema");
  const { AsyncLocalStorage } = await import("node:async_hooks");
  fixture.scope = new AsyncLocalStorage();
  const db = new Proxy(
    {},
    {
      get(_target, property) {
        const selected =
          fixture.scope.getStore()?.database ?? fixture.databases.a;
        const member = selected[property];
        if (typeof member !== "function") return member;
        return (...args: unknown[]) => {
          fixture.reads++;
          return member.apply(selected, args);
        };
      },
    },
  );
  return { ...schema, db };
});
vi.mock("@workspace/db/workspace", () => ({
  workspaceScopeKey: () => fixture.scope.getStore()?.key ?? "a",
  workspaceEnvironment: () => ({}),
}));
vi.mock("../lib/auth", () => ({
  SESSION_COOKIE: "fixture",
  audit: fixture.audit,
  getSession: async (token: string) => {
    if (
      ![
        "owner-a",
        "owner-b",
        "sales",
        "operations",
        "installer",
        "preview-sales",
        "preview-operations",
      ].includes(token)
    )
      return null;
    const role =
      token.startsWith("owner") || token.startsWith("preview")
        ? "owner"
        : token;
    return {
      user: {
        id: token,
        email: `${token}@fixture.invalid`,
        name: "Fictional",
        role,
      },
      session: {
        csrfToken: "fixture",
        previewRole: token.startsWith("preview") ? token.slice(8) : null,
      },
    };
  },
}));
vi.mock("../lib/quickbooks-worker", () => ({
  processQuickBooksQueue: fixture.process,
  prepareReviewedInvoice: vi.fn(),
  prepareGenericExportApproval: vi.fn(),
}));
import {
  quickbooksSyncJobsTable as queue,
  jobsTable,
  invoicesTable,
} from "@workspace/db";
import { requireAuth, enforceRoleAccess } from "../middlewares/auth";
import router from "./quickbooks";

const app = express().use(
  cookieParser(),
  requireAuth,
  (req, _res, next) => {
    req.log = { error: fixture.errors } as any;
    const key = req.auth!.userId === "owner-b" ? "b" : "a";
    fixture.scope.run({ key, database: fixture.databases[key] }, next);
  },
  enforceRoleAccess,
  router,
);
const get = (path: string, owner = "owner-a") =>
  request(app).get(path).set("Cookie", `fixture=${owner}`);
let initial: string;
const snapshot = async () =>
  JSON.stringify(
    await fixture.databases.a.select().from(queue).orderBy(queue.id),
  );
beforeAll(async () => {
  const schema = await import("@workspace/db/schema"),
    { drizzle } = await import("drizzle-orm/pglite");
  const require = createRequire(
    fileURLToPath(new URL("../../../../lib/db/package.json", import.meta.url)),
  );
  const { PGlite } = require("@electric-sql/pglite");
  const dir = new URL("../../../../lib/db/migrations/", import.meta.url);
  const migrations = (await readdir(dir))
    .filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name))
    .sort();
  for (const key of ["a", "b"]) {
    const engine = new PGlite();
    fixture.engines.push(engine);
    fixture.databases[key] = drizzle(engine, { schema });
    for (const name of migrations)
      for (const statement of (await readFile(new URL(name, dir), "utf8"))
        .split("--> statement-breakpoint")
        .map((s) => s.trim())
        .filter(Boolean))
        await engine.exec(statement);
  }
  const a = fixture.databases.a,
    now = "2026-12-11T10:00:00.000Z";
  await a
    .insert(jobsTable)
    .values({
      id: "job",
      jobNumber: "J-QUEUE",
      customerName: "Fictional",
      flooringType: "Tile",
      materialStatus: "Not Ordered",
      priorityLevel: "Low",
      riskLevel: "Low",
      status: "Approved",
      createdAt: now,
      updatedAt: now,
    });
  await a
    .insert(invoicesTable)
    .values({
      id: "taxed-local",
      invoiceNumber: "INV-QUEUE",
      jobId: "job",
      jobNumber: "J-QUEUE",
      customerName: "Fictional",
      status: "Sent",
      total: 110,
      taxAmount: 10,
      balanceAmount: 110,
      createdAt: now,
      updatedAt: now,
    });
  const rows = Array.from({ length: 1504 }, (_, i) => ({
    id: `queue-${String(i).padStart(5, "0")}`,
    idempotencyKey: `fixture-${i}`,
    entityType: i % 2 === 0 ? "invoice" : "customer",
    localId: i === 100 ? "taxed-local" : `local-${i}`,
    action: "create",
    status:
      i < 1486
        ? "pending_approval"
        : i < 1501
          ? "completed"
          : i === 1501
            ? "failed"
            : "reviewed",
    payload: {
      privateFrozenDocument: "must not be included in queue view",
      ...(i === 1400 ? { demoSimulation: "false" } : {}),
    },
    warnings: [],
    createdAt: now,
    updatedAt: now,
  }));
  for (let index = 0; index < rows.length; index += 200)
    await a.insert(queue).values(rows.slice(index, index + 200));
  await fixture.databases.b
    .insert(queue)
    .values({
      id: "other-workspace",
      idempotencyKey: "other",
      entityType: "customer",
      localId: "private-b",
      action: "create",
      status: "approved",
      payload: {},
      createdAt: now,
      updatedAt: now,
    });
  initial = await snapshot();
}, 120_000);
beforeEach(() => {
  fixture.reads = 0;
  fixture.process.mockClear();
  fixture.audit.mockClear();
  fixture.errors.mockClear();
});
afterAll(async () => {
  for (const engine of fixture.engines) await engine.close();
});

it("returns complete totals while preserving the legacy latest250 array contract", async () => {
  const legacy = await get("/quickbooks/queue").expect(200);
  expect(Array.isArray(legacy.body)).toBe(true);
  expect(legacy.body).toHaveLength(250);
  const { body } = await get("/quickbooks/queue/page").expect(200);
  expect(body.total).toBe(1504);
  expect(body.filteredTotal).toBe(1504);
  expect(body.items).toHaveLength(50);
  expect(body.hasMore).toBe(true);
  expect(body.statusCounts).toEqual({
    pending_approval: 1486,
    completed: 15,
    failed: 1,
    reviewed: 2,
  });
  expect(body.entityCounts).toEqual({ invoice: 752, customer: 752 });
  expect(body.items[0].id).toBe("queue-01503");
  expect(body.items[0]).not.toHaveProperty("payload");
  expect(JSON.stringify(body)).not.toContain("must not be included");
});

it("reaches every older record exactly once with stable identical-date ordering", async () => {
  const ids: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const query = new URLSearchParams({ pageSize: "100" });
    if (cursor) query.set("cursor", cursor);
    const { body } = await get(`/quickbooks/queue/page?${query}`).expect(200);
    ids.push(...body.items.map((row: any) => row.id));
    cursor = body.nextCursor;
    pages++;
    expect(body.total).toBe(1504);
    if (pages > 16) throw new Error("Repeated queue page");
  } while (cursor);
  expect(pages).toBe(16);
  expect(ids).toHaveLength(1504);
  expect(new Set(ids).size).toBe(1504);
  expect(ids.at(-1)).toBe("queue-00000");
});

it("filters across the complete queue and keeps global counts separate from matching totals", async () => {
  const { body } = await get(
    "/quickbooks/queue/page?status=pending_approval&entityType=invoice&pageSize=100",
  ).expect(200);
  expect(body.total).toBe(1504);
  expect(body.filteredTotal).toBe(743);
  expect(body.statusCounts.pending_approval).toBe(1486);
  expect(
    body.items.every(
      (row: any) =>
        row.status === "pending_approval" && row.entityType === "invoice",
    ),
  ).toBe(true);
  expect(
    body.items.find((row: any) => row.id === "queue-01400").simulated,
  ).toBe(true);
  expect(
    body.items.find((row: any) => row.id === "queue-01400"),
  ).not.toHaveProperty("demoFlag");
  const failed = await get("/quickbooks/queue/page?status=failed").expect(200);
  expect(failed.body.filteredTotal).toBe(1);
  expect(failed.body.items[0].id).toBe("queue-01501");
  const none = await get("/quickbooks/queue/page?status=unknown_status").expect(
    200,
  );
  expect(none.body.filteredTotal).toBe(0);
  expect(none.body.total).toBe(1504);
  expect(none.body.items).toEqual([]);
});

it("keeps appended newer records out of an ongoing traversal until refresh", async () => {
  const first = await get("/quickbooks/queue/page?pageSize=100").expect(200);
  await fixture.databases.a
    .insert(queue)
    .values({
      id: "newest",
      idempotencyKey: "newest",
      entityType: "customer",
      localId: "newer",
      action: "create",
      status: "pending_approval",
      createdAt: "2026-12-12T00:00:00Z",
      updatedAt: "2026-12-12T00:00:00Z",
    });
  const next = await get(
    `/quickbooks/queue/page?pageSize=100&cursor=${first.body.nextCursor}`,
  ).expect(200);
  expect(next.body.total).toBe(1505);
  expect(next.body.filteredTotal).toBe(1505);
  expect(next.body.viewTotal).toBe(1504);
  expect(next.body.items[0].id).toBe("queue-01403");
  const fresh = await get("/quickbooks/queue/page").expect(200);
  expect(fresh.body.total).toBe(1505);
  expect(fresh.body.items[0].id).toBe("newest");
  await fixture.engines[0].exec(
    "DELETE FROM quickbooks_sync_jobs WHERE id='newest'",
  );
});

it.each([
  "sales",
  "operations",
  "installer",
  "preview-sales",
  "preview-operations",
])("denies %s before any queue read", async (role) => {
  await get("/quickbooks/queue/page", role).expect(403);
  expect(fixture.reads).toBe(0);
  expect(fixture.process).not.toHaveBeenCalled();
  await get("/quickbooks/queue", role).expect(403);
  expect(fixture.reads).toBe(0);
});
it("requires a signed-in session", async () => {
  await request(app).get("/quickbooks/queue/page").expect(401);
  expect(fixture.reads).toBe(0);
});

it("keeps workspace rows and continuation cursors within the existing authenticated scope", async () => {
  const [a, b] = await Promise.all([
    get("/quickbooks/queue/page").expect(200),
    get("/quickbooks/queue/page", "owner-b").expect(200),
  ]);
  expect(b.body.total).toBe(1);
  expect(b.body.items.map((row: any) => row.id)).toEqual(["other-workspace"]);
  expect(JSON.stringify(a.body)).not.toContain("private-b");
  await get(
    `/quickbooks/queue/page?cursor=${a.body.nextCursor}`,
    "owner-b",
  ).expect(400);
});
it.each([
  "pageSize=0",
  "pageSize=101",
  "pageSize=1.5",
  "status=bad%27status",
  "cursor=broken",
  "workspaceId=other",
])("rejects invalid paging/filter input %s", async (query) => {
  await get(`/quickbooks/queue/page?${query}`).expect(400);
  expect(fixture.reads).toBe(0);
});
it("rejects a cursor reused with a different filter", async () => {
  const a = await get("/quickbooks/queue/page").expect(200);
  fixture.reads = 0;
  await get(
    `/quickbooks/queue/page?cursor=${a.body.nextCursor}&status=failed`,
  ).expect(400);
  expect(fixture.reads).toBe(0);
});
it.each([
  ["beforeDate", "not-a-date"],
  ["ceilingDate", "2026-02-30T12:00:00Z"],
  ["beforeDate", "2026-12-11T25:00:00Z"],
])(
  "rejects JSON-valid malformed cursor %s=%s before SQL",
  async (field, value) => {
    const first = await get("/quickbooks/queue/page").expect(200);
    const cursor = JSON.parse(
      Buffer.from(first.body.nextCursor, "base64url").toString("utf8"),
    );
    cursor[field] = value;
    const encoded = Buffer.from(JSON.stringify(cursor)).toString("base64url");
    fixture.reads = 0;
    const result = await get(`/quickbooks/queue/page?cursor=${encoded}`).expect(
      400,
    );
    expect(result.body.error).toContain("Refresh the queue");
    expect(fixture.reads).toBe(0);
  },
);
it("retains exact invoice accounting-review classification and never approves or mutates on reads", async () => {
  let cursor: string | null = null;
  let found: any;
  do {
    const q = new URLSearchParams({ pageSize: "100", entityType: "invoice" });
    if (cursor) q.set("cursor", cursor);
    const { body } = await get(`/quickbooks/queue/page?${q}`).expect(200);
    found =
      body.items.find((row: any) => row.localId === "taxed-local") ?? found;
    cursor = body.nextCursor;
  } while (cursor);
  expect(found.accountingReviewRequired).toBe(true);
  expect(await snapshot()).toBe(initial);
  expect(fixture.process).not.toHaveBeenCalled();
  expect(fixture.audit).not.toHaveBeenCalled();
});
