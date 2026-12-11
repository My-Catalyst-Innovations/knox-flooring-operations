/** Native PostgreSQL, synthetic records, actual financial core; no providers or HTTP. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  db,
  pool,
  closeWorkspaceConnections,
  usersTable,
  customersTable,
  suppliersTable,
  jobsTable,
} from "@workspace/db";
import {
  previewFinancialCutover,
  reviewFinancialCutover,
  approveFinancialCutover,
  commitFinancialCutover,
  reconcileFinancialCutover,
  acceptFinancialCutover,
} from "../src/lib/financial-cutover";
import {
  reviewFinancialOpeningCost,
  commitFinancialOpeningCost,
} from "../src/lib/financial-opening-cost";
import { withdrawStockCosts } from "../src/lib/inventory-costing";
import { cutoverFixture } from "../src/lib/financial-cutover.fixture";
import type {
  FinancialCutoverBatch,
  FinancialCutoverDocumentLink,
  FinancialCutoverMapping,
} from "@workspace/domain";

const url = new URL(process.env.DATABASE_URL ?? "postgresql://invalid/invalid");
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
assert.match(url.pathname, /^\/financial_register_[a-f0-9]{32}_a$/);
assert.equal(process.env.CATALYST_ISOLATED_TEST, "true");
assert.equal(process.env.BACKGROUND_WORKERS_ENABLED, "false");
const owner = randomUUID(),
  customer1 = randomUUID(),
  customer2 = randomUUID(),
  supplier1 = randomUUID(),
  supplier2 = randomUUID(),
  job = randomUUID();
const time = "2026-12-10T12:00:00Z",
  checks: string[] = [];
const originalFetch = globalThis.fetch;
let providerRequests = 0;
globalThis.fetch = (async () => {
  providerRequests++;
  throw new Error("Native financial fixture refuses every provider request");
}) as typeof fetch;
const mappings: FinancialCutoverMapping[] = [
  {
    direction: "ar",
    sourcePartyId: "C01",
    partyId: customer1,
    partyRevision: 1,
    jobs: [{ sourceJobId: "JOB01", jobId: job, jobRevision: 1 }],
  },
  {
    direction: "ar",
    sourcePartyId: "C02",
    partyId: customer2,
    partyRevision: 1,
    jobs: [],
  },
  {
    direction: "ap",
    sourcePartyId: "V01",
    partyId: supplier1,
    partyRevision: 1,
    jobs: [],
  },
  {
    direction: "ap",
    sourcePartyId: "V02",
    partyId: supplier2,
    partyRevision: 1,
    jobs: [],
  },
];
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const connectFixtureClient = () => pool.connect();
type FixtureClient = Awaited<ReturnType<typeof connectFixtureClient>>;
const commitBody = (batch: FinancialCutoverBatch) => ({
  revision: batch.revision,
  reviewFingerprint: batch.reviewFingerprint!,
  approvalId: batch.approval!.id,
});
type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };
const outcome = <T>(promise: Promise<T>): Promise<Outcome<T>> =>
  promise.then(
    (value) => ({ ok: true as const, value }),
    (error) => ({ ok: false as const, error }),
  );
function underlyingError(error: unknown) {
  let current = error;
  for (let depth = 0; depth < 4; depth++) {
    if (!(current instanceof Error) || !(current.cause instanceof Error)) break;
    current = current.cause;
  }
  return current;
}
function errorText(error: unknown) {
  const current = underlyingError(error);
  // Assert the underlying PostgreSQL reason; never print Drizzle SQL/params.
  return current instanceof Error ? current.message : "Unknown fixture failure";
}
function databaseCode(error: unknown) {
  return (underlyingError(error) as { code?: string } | null)?.code;
}
async function staged(
  sourceSystem: string,
  batchKey: string,
  documentLinks: FinancialCutoverDocumentLink[] = [],
) {
  const input = { ...cutoverFixture(), sourceSystem, batchKey };
  const preview = await previewFinancialCutover(input, owner);
  const reviewed = await reviewFinancialCutover(
    preview.id,
    {
      revision: preview.revision,
      previewFingerprint: preview.previewFingerprint,
      mappings,
      documentLinks,
      note: "Reviewed exact synthetic source parties, jobs and historical scope.",
    },
    owner,
  );
  return approveFinancialCutover(
    preview.id,
    {
      revision: reviewed.revision,
      reviewFingerprint: reviewed.reviewFingerprint!,
    },
    owner,
  );
}
async function preservedNative() {
  const result: Record<string, unknown> = {};
  for (const table of [
    "invoices",
    "quickbooks_sync_jobs",
    "material_usage",
    "jobs",
  ])
    result[table] = (
      await pool.query(`SELECT * FROM ${table} t ORDER BY to_jsonb(t)::text`)
    ).rows;
  return result;
}
async function observeLocks(
  observer: FixtureClient,
  predicate: (rows: { pid: number; query: string }[]) => boolean,
) {
  const deadline = Date.now() + 5000;
  do {
    const rows = (
      await observer.query<{ pid: number; query: string }>(
        "SELECT pid,query FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND pid<>pg_backend_pid()",
      )
    ).rows;
    if (predicate(rows)) return rows;
    await pause(10);
  } while (Date.now() < deadline);
  throw new Error("Expected independent PostgreSQL lock wait was not observed");
}
async function nativeMapping(client: FixtureClient, entityId: string) {
  return client.query(
    "INSERT INTO quickbooks_entity_mappings(id,entity_type,local_id,quickbooks_id,realm_id,environment,created_at,updated_at) VALUES($1,'invoice',$2,$3,'999001','sandbox',$4,$4)",
    [randomUUID(), randomUUID(), entityId, time],
  );
}

try {
  await db.insert(usersTable).values({
    id: owner,
    email: "native-financial-owner@example.invalid",
    passwordHash: "synthetic-not-a-credential",
    name: "Native Financial Fixture Owner",
    role: "owner",
    active: true,
    createdAt: time,
    updatedAt: time,
  });
  await db.insert(customersTable).values([
    {
      id: customer1,
      name: "Synthetic Customer One",
      createdAt: time,
      updatedAt: time,
    },
    {
      id: customer2,
      name: "Synthetic Customer Two",
      createdAt: time,
      updatedAt: time,
    },
  ]);
  await db.insert(suppliersTable).values([
    {
      id: supplier1,
      name: "Synthetic Supplier One",
      nameKey: "synthetic supplier one",
      createdAt: time,
      updatedAt: time,
    },
    {
      id: supplier2,
      name: "Synthetic Supplier Two",
      nameKey: "synthetic supplier two",
      createdAt: time,
      updatedAt: time,
    },
  ]);
  await db.insert(jobsTable).values({
    id: job,
    customerId: customer1,
    jobNumber: "NATIVE-FINANCIAL-JOB",
    customerName: "Synthetic Customer One",
    flooringType: "Carpet",
    materialStatus: "Not Ordered",
    priorityLevel: "Normal",
    riskLevel: "Low",
    status: "Accepted",
    actualRevenue: null,
    actualMaterialCost: null,
    createdAt: time,
    updatedAt: time,
  });
  const before = await preservedNative();
  const first = await staged("native-concurrent", "FIRST"),
    second = await staged("native-concurrent", "SECOND");
  const blocker = await pool.connect(),
    observer = await pool.connect();
  let race: Promise<Outcome<FinancialCutoverBatch>>[] = [];
  let winner: FinancialCutoverBatch;
  try {
    await blocker.query(
      "BEGIN; SET LOCAL statement_timeout='15s'; SELECT pg_advisory_xact_lock(hashtext('financial-cutover-register'))",
    );
    race = [first, second].map((batch) =>
      outcome(commitFinancialCutover(batch.id, commitBody(batch), owner)),
    );
    const waiting = await observeLocks(
      observer,
      (rows) =>
        new Set(
          rows
            .filter((row) => row.query.includes("financial-cutover-register"))
            .map((row) => row.pid),
        ).size >= 2,
    );
    assert.ok(
      new Set(
        waiting
          .filter((row) => row.query.includes("financial-cutover-register"))
          .map((row) => row.pid),
      ).size >= 2,
    );
    await blocker.query("COMMIT");
    const results = await Promise.all(race),
      wins = results.filter(
        (row): row is { ok: true; value: FinancialCutoverBatch } => row.ok,
      ),
      losses = results.filter(
        (row): row is { ok: false; error: unknown } => !row.ok,
      );
    assert.equal(wins.length, 1);
    assert.equal(losses.length, 1);
    assert.equal((losses[0].error as { status?: number }).status, 409);
    assert.match(errorText(losses[0].error), /source identity.*committed/i);
    winner = wins[0].value;
    assert.deepEqual(
      await commitFinancialCutover(winner.id, commitBody(winner), owner),
      winner,
    );
    const totals = (
      await pool.query(
        "SELECT count(*)::int documents,sum(deposit_cents)::text deposits,sum(cash_cents)::text cash,sum(credit_cents)::text credits,sum(open_cents)::text open FROM financial_cutover_documents WHERE source_system='native-concurrent'",
      )
    ).rows[0];
    assert.deepEqual(totals, {
      documents: 4,
      deposits: "20000",
      cash: "90000",
      credits: "0",
      open: "100000",
    });
    checks.push(
      "two_distinct_waiting_postgres_clients_one_commit_one_actionable_409",
      "exact_deposit_cash_totals_once",
      "immutable_approved_commit_replay",
    );
  } finally {
    await blocker.query("ROLLBACK").catch(() => {});
    if (race.length) await Promise.all(race);
    blocker.release();
    observer.release();
  }
  assert.deepEqual(await preservedNative(), before);
  await assert.rejects(
    pool.query(
      "UPDATE financial_cutover_approvals SET payload='{}' WHERE batch_id=$1",
      [winner!.id],
    ),
    /immutable/i,
  );
  const report = await reconcileFinancialCutover(
    winner!.id,
    {
      requestKey: randomUUID(),
      expectedArOpenCents: 50000,
      expectedApOpenCents: 50000,
      evidenceReference: "Synthetic source control AR500/AP500",
      note: "Actual fixture Owner confirms complete synthetic settlement graph.",
      creditsAndRefundsCompletenessConfirmed: true,
    },
    owner,
  );
  await acceptFinancialCutover(
    winner!.id,
    {
      reconciliationId: report.reconciliations.at(-1)!.id,
      note: "Fixture Owner source review only; no independent bookkeeper is asserted.",
    },
    owner,
  );
  checks.push(
    "immutable_approval_database_guard",
    "append_only_source_completeness_and_owner_acceptance",
  );

  const connection = randomUUID();
  await pool.query(
    "INSERT INTO quickbooks_connections(id,realm_id,environment,encrypted_access_token,encrypted_refresh_token,access_token_expires_at,refresh_token_expires_at,created_at,updated_at) VALUES($1,'999001','sandbox','synthetic-not-a-token','synthetic-not-a-token','2099-01-01','2099-01-01',$2,$2)",
    [connection, time],
  );
  const link = (entityId: string): FinancialCutoverDocumentLink[] => [
    {
      sourceDocumentId: "AR01",
      connectionId: connection,
      realmId: "999001",
      environment: "sandbox",
      entityId,
    },
  ];
  const nativeFirst = await staged(
    "native-first",
    "PROVIDER-RACE",
    link("98701"),
  );
  const native = await pool.connect(),
    watch = await pool.connect();
  let pendingHistorical: Promise<Outcome<FinancialCutoverBatch>> | undefined;
  try {
    await native.query(
      "BEGIN; SET LOCAL lock_timeout='10s'; SET LOCAL statement_timeout='15s'",
    );
    await nativeMapping(native, "98701");
    pendingHistorical = outcome(
      commitFinancialCutover(nativeFirst.id, commitBody(nativeFirst), owner),
    );
    await observeLocks(watch, (rows) =>
      rows.some((row) =>
        /insert into "financial_cutover_documents"/i.test(row.query),
      ),
    );
    await native.query("COMMIT");
    const result = await pendingHistorical;
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(databaseCode(result.error), "23505");
      assert.match(errorText(result.error), /native Works mapping/i);
    }
    assert.equal(
      (
        await pool.query(
          "SELECT count(*)::int n FROM financial_cutover_documents WHERE batch_id=$1",
          [nativeFirst.id],
        )
      ).rows[0].n,
      0,
    );
    checks.push("native_mapping_wins_historical_insert_waits_then_rolls_back");
  } finally {
    await native.query("ROLLBACK").catch(() => {});
    if (pendingHistorical) await pendingHistorical;
    native.release();
    watch.release();
  }

  const historicalFirst = await staged(
    "historical-first",
    "PROVIDER-RACE",
    link("98702"),
  );
  const barrier = await pool.connect(),
    competitor = await pool.connect(),
    probe = await pool.connect();
  let historical: Promise<Outcome<FinancialCutoverBatch>> | undefined,
    pendingNative: Promise<Outcome<unknown>> | undefined;
  try {
    await barrier.query("BEGIN; SELECT pg_advisory_xact_lock(19003501)");
    await pool.query(
      "CREATE FUNCTION fixture_financial_hold() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.provider_entity_id='98702' THEN PERFORM pg_advisory_xact_lock(19003501); END IF; RETURN NEW; END $$; CREATE TRIGGER fixture_financial_hold AFTER INSERT ON financial_cutover_documents FOR EACH ROW EXECUTE FUNCTION fixture_financial_hold()",
    );
    historical = outcome(
      commitFinancialCutover(
        historicalFirst.id,
        commitBody(historicalFirst),
        owner,
      ),
    );
    await observeLocks(probe, (rows) =>
      rows.some((row) =>
        /insert into "financial_cutover_documents"/i.test(row.query),
      ),
    );
    await competitor.query(
      "BEGIN; SET LOCAL lock_timeout='10s'; SET LOCAL statement_timeout='15s'",
    );
    const pid = (await competitor.query("SELECT pg_backend_pid() pid")).rows[0]
      .pid;
    pendingNative = outcome(nativeMapping(competitor, "98702"));
    await observeLocks(probe, (rows) => rows.some((row) => row.pid === pid));
    await barrier.query("COMMIT");
    const committed = await historical;
    assert.equal(committed.ok, true);
    const rejected = await pendingNative;
    assert.equal(rejected.ok, false);
    if (!rejected.ok) {
      assert.equal(databaseCode(rejected.error), "23505");
      assert.match(errorText(rejected.error), /read-only historical register/i);
    }
    await competitor.query("ROLLBACK");
    assert.equal(
      (
        await pool.query(
          "SELECT count(*)::int n FROM quickbooks_entity_mappings WHERE quickbooks_id='98702'",
        )
      ).rows[0].n,
      0,
    );
    assert.equal(
      (
        await pool.query(
          "SELECT count(*)::int n FROM financial_cutover_documents WHERE provider_entity_id='98702'",
        )
      ).rows[0].n,
      1,
    );
    checks.push("historical_commit_wins_native_mapping_waits_then_rejects");
  } finally {
    await barrier.query("ROLLBACK").catch(() => {});
    await competitor.query("ROLLBACK").catch(() => {});
    if (historical) await historical;
    if (pendingNative) await pendingNative;
    await pool.query(
      "DROP TRIGGER IF EXISTS fixture_financial_hold ON financial_cutover_documents; DROP FUNCTION IF EXISTS fixture_financial_hold()",
    );
    barrier.release();
    competitor.release();
    probe.release();
  }

  const product = randomUUID(),
    opening = randomUUID(),
    receipt = randomUUID(),
    old = "2026-11-01T00:00:00Z",
    recent = "2026-12-01T00:00:00Z";
  await pool.query(
    "INSERT INTO products(id,name,category,unit,quantity_on_hand,created_at,updated_at) VALUES($1,'Synthetic original opening','Carpet','sqft',300,$2,$3)",
    [product, old, recent],
  );
  await pool.query(
    "INSERT INTO inventory_movements(id,product_id,kind,quantity,reason,idempotency_key,created_at) VALUES($1,$2,'opening',200,'Synthetic original200sf',$1,$3)",
    [opening, product, old],
  );
  const allocations = [
    {
      layerId: `${receipt}:0`,
      sourceMovementId: receipt,
      quantity: 100,
      unitCost: "3.000000",
      acquiredAt: recent,
      source: "purchase_order",
    },
  ];
  await pool.query(
    "INSERT INTO inventory_movements(id,product_id,kind,quantity,reason,idempotency_key,created_at,acquisition_unit_cost,cost_allocations) VALUES($1,$2,'receipt',100,'Synthetic later100sf at3',$1,$3,'3.000000',$4)",
    [receipt, product, recent, JSON.stringify(allocations)],
  );
  const review = await reviewFinancialOpeningCost(
    winner!.id,
    {
      sourceStockId: "NATIVE-STOCK-01",
      openingMovementId: opening,
      sourceQuantity: "200",
      sourceValueCents: 40000,
      evidenceReference: "Synthetic old200sf value400",
      note: "Original opening quantity is unchanged; later receipt has a separate acquisition rate.",
    },
    owner,
  );
  const valuation = await commitFinancialOpeningCost(
    winner!.id,
    review.id,
    review.fingerprint,
    owner,
  );
  assert.deepEqual(
    await commitFinancialOpeningCost(
      winner!.id,
      review.id,
      review.fingerprint,
      owner,
    ),
    valuation,
  );
  const withdrawn = await db.transaction((tx) =>
    withdrawStockCosts(
      tx,
      { productId: product, warehouseId: null, binId: null },
      100,
    ),
  );
  assert.equal(withdrawn.slices.length, 1);
  assert.equal(withdrawn.slices[0].unitCost, "2.000000");
  assert.equal(withdrawn.slices[0].acquiredAt, old);
  assert.equal(
    (
      await pool.query(
        "SELECT sum(quantity)::float8 n FROM inventory_movements WHERE product_id=$1",
        [product],
      )
    ).rows[0].n,
    300,
  );
  assert.equal(
    (
      await pool.query("SELECT quantity_on_hand n FROM products WHERE id=$1", [
        product,
      ])
    ).rows[0].n,
    300,
  );
  assert.equal(
    (
      await pool.query(
        "SELECT count(*)::int n FROM inventory_movements WHERE id=$1 AND quantity=0",
        [valuation.movementId],
      )
    ).rows[0].n,
    1,
  );
  assert.deepEqual(await preservedNative(), before);
  checks.push(
    "zero_quantity_opening_value_commit_replay_once",
    "original_opening_fifo_precedes_later_different_rate",
    "historical_register_preserves_native_financial_records",
  );
  assert.equal(providerRequests, 0);
  console.log(
    JSON.stringify({
      financialCutoverNative: "passed",
      actualPostgresql: true,
      distinctClientLockWaitsObserved: true,
      sourceCollisionActionable409: true,
      checks,
      providerRequests,
      httpRequests: 0,
      cloudRequests: 0,
      liveAccountingWrites: 0,
    }),
  );
} finally {
  globalThis.fetch = originalFetch;
  await closeWorkspaceConnections();
}
