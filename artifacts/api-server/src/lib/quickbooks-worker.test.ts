import { beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  selected: [] as Record<string, unknown>[],
  claimed: [] as Record<string, unknown>[],
  stale: [] as Record<string, unknown>[],
  staleGeneric: [] as Record<string, unknown>[],
  selection: vi.fn(),
  update: vi.fn(),
  invoiceLookup: vi.fn(),
  providerRequest: vi.fn(),
  providerQuery: vi.fn(),
}));

vi.mock("@workspace/db", async () => {
  const schema = await import("../../../../lib/db/src/schema/index");
  const { PgDialect } = await import("drizzle-orm/pg-core");
  const dialect = new PgDialect();
  const database = {
      select: () => ({
        from: (table: unknown) => ({
          where: (condition: Parameters<typeof dialect.sqlToQuery>[0]) => {
            const query = dialect.sqlToQuery(condition);
            if (table === schema.quickbooksSyncJobsTable) {
              if(query.params.includes("customer")&&query.params.includes("estimate")&&query.params.includes("processing"))
                return Promise.resolve(state.staleGeneric);
              if (query.params.includes("invoice") && query.params.includes("processing"))
                return Promise.resolve(state.stale);
              if (query.params.length === 1 && state.claimed.some(row => query.params.includes(row.id)))
                return { for: async () => state.claimed.filter(row => query.params.includes(row.id)) };
              return {
                orderBy: () => ({
                  limit: async (limit: number) => {
                    state.selection(query, limit);
                    return state.selected;
                  },
                }),
              };
            }
            if (table !== schema.invoicesTable) throw new Error("Unexpected table");
            return {
              limit: async () => {
                state.invoiceLookup(query.params);
                return [];
              },
            };
          },
        }),
      }),
      update: (table: unknown) => ({
        set: (values: Record<string, unknown>) => ({
          where: (condition: Parameters<typeof dialect.sqlToQuery>[0]) => {
            if (table !== schema.quickbooksSyncJobsTable) throw new Error("Unexpected table");
            state.update(values, dialect.sqlToQuery(condition));
            if (values.status === "processing") return { returning: async () => {
              state.claimed = state.claimed.map(row=>({...row,...values}));
              return state.claimed;
            }};
            return Promise.resolve();
          },
        }),
      }),
  };
  return {
    ...schema,
    db: { ...database, transaction: async (work: (tx:typeof database)=>Promise<unknown>) => work(database) },
  };
});

vi.mock("./quickbooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./quickbooks")>()),
  getConnection: async () => ({ status: "connected" }),
  qboQuery: state.providerQuery,
  qboRequest: state.providerRequest,
}));

vi.mock("./logger", () => ({ logger: { error: vi.fn() } }));

import { processQuickBooksQueue } from "./quickbooks-worker";

const target = {
  id: "reviewed-queue-id",
  entityType: "invoice",
  localId: "selected-invoice-id",
  status: "approved",
  attempts: 0,
  payload: {},
  updatedAt: "2026-12-17T08:30:00.000Z",
};

beforeEach(() => {
  vi.clearAllMocks();
  state.selected = [];
  state.claimed = [];
  state.stale = [];
  state.staleGeneric = [];
});

it("looks up and claims only the selected reviewed invoice and processes the claimed record", async () => {
  state.selected = [target];
  state.claimed = [{ ...target, localId: "claimed-invoice-id", status: "processing", attempts: 1 }];

  await processQuickBooksQueue(target.id);

  expect(state.selection).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      sql: expect.stringMatching(/"status" in.*"next_attempt_at" <=.*"id" =.*"entity_type" =.*"payload" \?/),
      params: expect.arrayContaining(["approved", "retry", target.id, "invoice", "quickBooksAccountingReview"]),
    }),
    1,
  );
  expect(state.update.mock.calls.map(([values]) => values.status)).toEqual(["processing", "failed"]);
  expect(state.update.mock.calls[0][1].params).toContain(target.id);
  expect(state.update.mock.calls[1][1].params).toEqual([target.id,"processing",state.claimed[0].startedAt,1]);
  expect(state.update.mock.calls[1][0].payload).toMatchObject({quickBooksRetryDisposition:"corrected_validation"});
  expect(state.invoiceLookup).toHaveBeenCalledExactlyOnceWith(["claimed-invoice-id"]);
  expect(state.providerRequest).not.toHaveBeenCalled();
  expect(state.providerQuery).not.toHaveBeenCalled();
});

it("keeps the ready-time and version checks in the claim and skips a row another worker changed", async () => {
  state.selected = [target];

  await processQuickBooksQueue(target.id);

  expect(state.update).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ status: "processing", attempts: 1 }),
    expect.objectContaining({
      sql: expect.stringMatching(/"next_attempt_at" <=.*"status" =.*"attempts" =.*"updated_at" =/),
      params: expect.arrayContaining([target.id, target.status, target.attempts, target.updatedAt]),
    }),
  );
  expect(state.invoiceLookup).not.toHaveBeenCalled();
  expect(state.providerRequest).not.toHaveBeenCalled();
  expect(state.providerQuery).not.toHaveBeenCalled();
});

it("retains interruption recovery and due batch selection for the scheduled run", async () => {
  const startedAt="2020-01-01T00:00:00.000Z";
  const frozen={entityType:"customer",localId:"customer-1",connectionId:"connection-1",realmId:"123456",environment:"sandbox",
    requestId:"cwgen-"+"a".repeat(44),document:{DisplayName:"Fictional"},state:"submitting"};
  state.staleGeneric=[{id:"stale-customer",entityType:"customer",localId:"customer-1",status:"processing",attempts:1,startedAt,payload:{quickBooksGenericExportAttempt:frozen}}];
  await processQuickBooksQueue();

  expect(state.update).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ status: "failed",payload:{quickBooksGenericExportAttempt:frozen,quickBooksRetryDisposition:"reconcile"} }),
    expect.objectContaining({ params: expect.arrayContaining(["stale-customer","processing",startedAt,1]) }),
  );
  expect(state.selection).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      sql: expect.not.stringContaining('"payload" ?'),
      params: expect.arrayContaining(["approved", "retry"]),
    }),
    10,
  );
});
