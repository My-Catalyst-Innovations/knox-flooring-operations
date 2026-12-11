import { afterAll, beforeAll, describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import { readFile, readdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import express from "express";
import cookieParser from "cookie-parser";
import request from "supertest";
import { drizzle } from "drizzle-orm/pglite";
import { eq } from "drizzle-orm";
import { cutoverFixture } from "./financial-cutover.fixture";
const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@workspace/db", async () => {
  const schema = await import("../../../../lib/db/src/schema/index");
  return {
    ...schema,
    db: new Proxy(
      {},
      {
        get(_target, key) {
          const current = state.db as Record<PropertyKey, unknown>;
          const value = Reflect.get(current, key, current);
          return typeof value === "function" ? value.bind(current) : value;
        },
      },
    ),
  };
});
vi.mock("@workspace/db/workspace", () => ({
  workspaceScopeKey: () => "fictional-isolated-company",
  workspaceEnvironment: () => ({}),
}));
vi.mock("argon2", () => ({ default: {} }));
vi.mock("./file-store", () => ({
  safeFileHeaders: (file: { name: string }) => ({
    "Content-Type": "application/octet-stream",
    "Content-Disposition": `attachment; filename="${file.name}"`,
  }),
}));
import * as schema from "../../../../lib/db/src/schema/index";
import router from "../routes/financial-cutover";
import { requireAuth, enforceRoleAccess } from "../middlewares/auth";
import { hashToken } from "./auth";
import { recoveryReadOnly } from "../middlewares/recovery";
import { commitFinancialCutover } from "./financial-cutover";
import { withdrawStockCosts } from "./inventory-costing";
const fixtureRequire = createRequire(
  new URL("../../../../lib/db/package.json", import.meta.url),
);
const { PGlite } = fixtureRequire("@electric-sql/pglite");
let pg: InstanceType<typeof PGlite>, database: ReturnType<typeof drizzle>;
const owner = randomUUID(),
  customer1 = randomUUID(),
  customer2 = randomUUID(),
  supplier1 = randomUUID(),
  supplier2 = randomUUID(),
  job = randomUUID();
const token = "fictional-test-session-only",
  csrf = "fictional-csrf";
const app = express();
app.use(express.json({ limit: "3mb" }), cookieParser());
app.use((req, _res, next) => {
  req.log = { error: () => {} } as unknown as typeof req.log;
  next();
});
app.use(recoveryReadOnly, requireAuth, enforceRoleAccess, router);
const call = (path: string, body: unknown) =>
  request(app)
    .post(`/financial-cutover-imports${path}`)
    .set("Cookie", `knox_session=${token}`)
    .set("x-csrf-token", csrf)
    .send(body as object);
const get = (path: string) =>
  request(app)
    .get(`/financial-cutover-imports${path}`)
    .set("Cookie", `knox_session=${token}`);
const mappings = [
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
const expectStatus = (response: request.Response, status: number) => {
  expect(response.status, JSON.stringify(response.body)).toBe(status);
  return response.body;
};
async function staged(
  key: string,
  documentLinks: unknown[] = [],
  sourceSystem = key.toLowerCase(),
  prefix = "",
) {
  const input = cutoverFixture();
  input.batchKey = key;
  input.sourceSystem = sourceSystem;
  if (prefix)
    for (const file of Object.values(input.files))
      file.csv = file.csv.replace(
        /\b(AR01|AR02|AP01|AP02|DEP01|PAY01|PAY02|APPAY01|APPAY02)\b/g,
        (value) => prefix + value,
      );
  const preview = expectStatus(await call("/preview", input), 201);
  const reviewed = expectStatus(
    await call(`/${preview.id}/review`, {
      revision: preview.revision,
      previewFingerprint: preview.previewFingerprint,
      mappings,
      documentLinks,
      note: "Reviewed exact fictional source and target identities.",
    }),
    200,
  );
  const approved = expectStatus(
    await call(`/${preview.id}/approve`, {
      revision: reviewed.revision,
      reviewFingerprint: reviewed.reviewFingerprint,
      confirmHistoricalOnly: true,
      confirmQuickBooksAuthority: true,
    }),
    200,
  );
  return { input, preview, reviewed, approved };
}
async function preserved() {
  const tables = [
    "invoices",
    "quickbooks_sync_jobs",
    "quickbooks_entity_mappings",
    "inventory_movements",
    "material_usage",
    "jobs",
  ];
  return Promise.all(
    tables.map(async (name) => ({
      name,
      rows: (await pg.query(`select * from ${name} order by id`)).rows,
    })),
  );
}
beforeAll(async () => {
  pg = new PGlite();
  const migrationRunner = await import(
    new URL("../../../../lib/db/scripts/migration-runner.mjs", import.meta.url)
      .href
  );
  await migrationRunner.runMigrations(pg, {
    migrations: await migrationRunner.loadMigrations(),
    expectedColumns: await migrationRunner.loadExpectedColumns(),
    expectedForeignKeys: await migrationRunner.loadExpectedForeignKeys(),
  });
  database = drizzle(pg, { schema });
  state.db = database;
  const time = "2026-12-10T12:00:00Z";
  await database.insert(schema.usersTable).values({
    id: owner,
    email: "fixture-owner@example.invalid",
    passwordHash: "not-a-real-credential",
    name: "Fictional Owner",
    role: "owner",
    active: true,
    createdAt: time,
    updatedAt: time,
  });
  await database.insert(schema.sessionsTable).values({
    id: randomUUID(),
    userId: owner,
    tokenHash: hashToken(token),
    csrfToken: csrf,
    expiresAt: "2099-01-01T00:00:00Z",
    createdAt: time,
  });
  await database.insert(schema.customersTable).values([
    {
      id: customer1,
      name: "Fictional Customer One",
      createdAt: time,
      updatedAt: time,
    },
    {
      id: customer2,
      name: "Fictional Customer Two",
      createdAt: time,
      updatedAt: time,
    },
  ]);
  await database.insert(schema.suppliersTable).values([
    {
      id: supplier1,
      name: "Fictional Supplier One",
      nameKey: "fictional supplier one",
      createdAt: time,
      updatedAt: time,
    },
    {
      id: supplier2,
      name: "Fictional Supplier Two",
      nameKey: "fictional supplier two",
      createdAt: time,
      updatedAt: time,
    },
  ]);
  await database.insert(schema.jobsTable).values({
    id: job,
    customerId: customer1,
    jobNumber: "LEGACY-JOB-01",
    customerName: "Fictional Customer One",
    flooringType: "Carpet",
    materialStatus: "Not Ordered",
    priorityLevel: "Normal",
    riskLevel: "Low",
    status: "Accepted",
    createdAt: time,
    updatedAt: time,
    actualRevenue: null,
    actualMaterialCost: null,
  });
}, 60000);
afterAll(async () => {
  await pg?.close();
});
describe("historical register real-SQL + authenticated HTTP workflow", () => {
  it("blocks unauthenticated, Sales preview and missing CSRF before writes", async () => {
    expect((await request(app).get("/financial-cutover-imports")).status).toBe(
      401,
    );
    expect(
      (
        await request(app)
          .post("/financial-cutover-imports/preview")
          .set("Cookie", `knox_session=${token}`)
          .send(cutoverFixture())
      ).status,
    ).toBe(403);
    await database.update(schema.sessionsTable).set({ previewRole: "sales" });
    expect((await get("")).status).toBe(403);
    await database.update(schema.sessionsTable).set({ previewRole: null });
    expect(
      (await pg.query("SELECT count(*)::int n FROM financial_cutover_batches"))
        .rows[0].n,
    ).toBe(0);
  });
  it("commits one exact graph; uncertain-reply replay is identical and source bytes survive", async () => {
    const before = await preserved(),
      s = await staged("CASE-ONE");
    const commit = {
      revision: s.approved.revision,
      reviewFingerprint: s.approved.reviewFingerprint,
      approvalId: s.approved.approval.id,
    };
    const saved = expectStatus(
      await call(`/${s.preview.id}/commit`, commit),
      200,
    );
    expect(saved.result.documentIds).toHaveLength(4);
    expect(saved.graph.totals.arOpenCents).toBe(50000);
    expect(saved.graph.totals.apOpenCents).toBe(50000);
    expect(saved.graph.totals.arDepositCents).toBe(20000);
    expect(saved.acceptance).toBeNull();
    expect(
      expectStatus(await call(`/${s.preview.id}/commit`, commit), 200).result,
    ).toEqual(saved.result);
    expect(expectStatus(await call("/preview", s.input), 201).id).toBe(
      s.preview.id,
    );
    const source = await get(`/${s.preview.id}/source/documents`);
    expect(source.status).toBe(200);
    expect(source.text ?? source.body.toString("utf8")).toBe(
      s.input.files.documents.csv,
    );
    expect(await preserved()).toEqual(before);
    expect(
      (
        await pg.query(
          "SELECT count(*)::int n FROM financial_cutover_allocations",
        )
      ).rows[0].n,
    ).toBe(5);
    const changed = structuredClone(s.input);
    changed.files.documents.csv = changed.files.documents.csv.replace(
      "OLD-INV-01",
      "DIFFERENT",
    );
    expect((await call("/preview", changed)).status).toBe(409);
    const another = { ...s.input, batchKey: "SAME-SOURCE-ANOTHER-BATCH" };
    expect((await call("/preview", another)).status).toBe(409);
    const reconcile = expectStatus(
      await call(`/${saved.id}/reconciliations`, {
        requestKey: randomUUID(),
        expectedArOpenCents: 50000,
        expectedApOpenCents: 50000,
        evidenceReference: "Fictional control report AR500/AP500",
        note: "Compared the source controls, not a live provider read.",
      }),
      200,
    );
    expect(reconcile.reconciliations[0].matches).toBe(true);
    expect(reconcile.reconciliations[0].providerVerified).toBe(false);
    expect(
      (
        await call(`/${saved.id}/acceptance`, {
          reconciliationId: reconcile.reconciliations[0].id,
          note: "Attempted approval without complete credits/refunds.",
          confirmSourceReconciled: true,
        })
      ).status,
    ).toBe(409);
    await expect(
      pg.query(
        "UPDATE financial_cutover_documents SET open_cents=0 WHERE id=$1",
        [saved.result.documentIds[0]],
      ),
    ).rejects.toThrow(/immutable/);
    await expect(
      pg.query("UPDATE financial_cutover_batches SET files='{}' WHERE id=$1", [
        saved.id,
      ]),
    ).rejects.toThrow(/cannot be removed or rewritten/);
  });
  it("rejects a changed mapped record and an Owner demotion after approval", async () => {
    const s = await staged("CASE-STALE");
    const input = {
      revision: s.approved.revision,
      reviewFingerprint: s.approved.reviewFingerprint,
      approvalId: s.approved.approval.id,
    };
    await database
      .update(schema.customersTable)
      .set({ revision: 2 })
      .where(eq(schema.customersTable.id, customer1));
    expect((await call(`/${s.preview.id}/commit`, input)).status).toBe(409);
    await database
      .update(schema.customersTable)
      .set({ revision: 1 })
      .where(eq(schema.customersTable.id, customer1));
    await database
      .update(schema.usersTable)
      .set({ role: "sales" })
      .where(eq(schema.usersTable.id, owner));
    await expect(
      commitFinancialCutover(s.preview.id, input, owner),
    ).rejects.toMatchObject({ status: 403 });
    await database
      .update(schema.usersTable)
      .set({ role: "owner" })
      .where(eq(schema.usersTable.id, owner));
    expect(
      (
        await pg.query(
          "SELECT count(*)::int n FROM financial_cutover_documents WHERE batch_id=$1",
          [s.preview.id],
        )
      ).rows[0].n,
    ).toBe(0);
  });
  it("rolls the complete new graph back when a later allocation insert fails", async () => {
    const s = await staged("CASE-ROLLBACK");
    await pg.exec(
      "CREATE FUNCTION fixture_fail_allocation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fictional interruption'; END $$; CREATE TRIGGER fixture_fail_allocation BEFORE INSERT ON financial_cutover_allocations FOR EACH ROW EXECUTE FUNCTION fixture_fail_allocation();",
    );
    const result = await call(`/${s.preview.id}/commit`, {
      revision: s.approved.revision,
      reviewFingerprint: s.approved.reviewFingerprint,
      approvalId: s.approved.approval.id,
    });
    expect(result.status).toBe(500);
    for (const table of [
      "financial_cutover_documents",
      "financial_cutover_settlements",
      "financial_cutover_allocations",
    ])
      expect(
        (
          await pg.query(
            `SELECT count(*)::int n FROM ${table} WHERE batch_id=$1`,
            [s.preview.id],
          )
        ).rows[0].n,
      ).toBe(0);
    await pg.exec(
      "DROP TRIGGER fixture_fail_allocation ON financial_cutover_allocations; DROP FUNCTION fixture_fail_allocation();",
    );
    expect(expectStatus(await get(`/${s.preview.id}`), 200).status).toBe(
      "approved",
    );
  });

  it("freezes exact provider attribution and refuses both native and legacy reuse", async () => {
    const connection = randomUUID(),
      time = "2026-12-10T14:00:00Z";
    await database.insert(schema.quickbooksConnectionsTable).values({
      id: connection,
      realmId: "999001",
      environment: "sandbox",
      encryptedAccessToken: "fictional-not-a-token",
      encryptedRefreshToken: "fictional-not-a-token",
      accessTokenExpiresAt: "2099-01-01",
      refreshTokenExpiresAt: "2099-01-01",
      createdAt: time,
      updatedAt: time,
    });
    const link = {
      sourceDocumentId: "AR01",
      connectionId: connection,
      realmId: "999001",
      environment: "sandbox",
      entityId: "987",
    };
    const stagedPacket = await staged("CASE-PROVIDER", [link]);
    await database
      .update(schema.quickbooksConnectionsTable)
      .set({ environment: "production" })
      .where(eq(schema.quickbooksConnectionsTable.id, connection));
    const commit = {
      revision: stagedPacket.approved.revision,
      reviewFingerprint: stagedPacket.approved.reviewFingerprint,
      approvalId: stagedPacket.approved.approval.id,
    };
    expect(
      (await call(`/${stagedPacket.preview.id}/commit`, commit)).status,
    ).toBe(409);
    await database
      .update(schema.quickbooksConnectionsTable)
      .set({ environment: "sandbox" })
      .where(eq(schema.quickbooksConnectionsTable.id, connection));
    const saved = expectStatus(
      await call(`/${stagedPacket.preview.id}/commit`, commit),
      200,
    );
    expect(saved.documentLinks).toEqual([link]);
    expect(
      saved.mappedTargets.some(
        (item: { providerVerified?: boolean }) =>
          item.providerVerified === false,
      ),
    ).toBe(true);
    await expect(
      database.insert(schema.quickbooksEntityMappingsTable).values({
        id: randomUUID(),
        entityType: "invoice",
        localId: randomUUID(),
        quickbooksId: "987",
        realmId: "999001",
        environment: "sandbox",
        createdAt: time,
        updatedAt: time,
      }),
    ).rejects.toThrow();
    const another = cutoverFixture();
    another.batchKey = "NATIVE-ALREADY-LINKED";
    another.sourceSystem = "native-already-linked";
    const preview = expectStatus(await call("/preview", another), 201);
    expect(
      (
        await call(`/${preview.id}/review`, {
          revision: preview.revision,
          previewFingerprint: preview.previewFingerprint,
          mappings,
          documentLinks: [link],
          note: "Cannot attribute the same provider entity to a second source packet.",
        })
      ).status,
    ).toBe(409);
  });
  it("returns HTTP409 for a provider collision after preflight and rolls back its entire attempted graph", async () => {
    const [connection] = await database
      .select({ id: schema.quickbooksConnectionsTable.id })
      .from(schema.quickbooksConnectionsTable)
      .where(eq(schema.quickbooksConnectionsTable.realmId, "999001"));
    const s = await staged("HTTP-PROVIDER-COLLISION", [
      {
        sourceDocumentId: "AR01",
        connectionId: connection.id,
        realmId: "999001",
        environment: "sandbox",
        entityId: "98777",
      },
    ]);
    const before = await preserved();
    const mappingId = randomUUID(),
      localId = randomUUID();
    // A test-only ordering hook makes a binding visible after the real service's
    // successful recapture and before its real production INSERT guard. This
    // exercises the exact conflict/HTTP boundary, not independent concurrency.
    await pg.exec(
      `CREATE FUNCTION fixture_bind_before_historical() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.provider_entity_id='98777' THEN INSERT INTO quickbooks_entity_mappings(id,entity_type,local_id,quickbooks_id,realm_id,environment,created_at,updated_at) VALUES('${mappingId}','invoice','${localId}','98777','999001','sandbox','2026-12-10','2026-12-10'); END IF; RETURN NEW; END $$; CREATE TRIGGER aaa_fixture_bind_before_historical BEFORE INSERT ON financial_cutover_documents FOR EACH ROW EXECUTE FUNCTION fixture_bind_before_historical();`,
    );
    try {
      const response = await call(`/${s.preview.id}/commit`, {
        revision: s.approved.revision,
        reviewFingerprint: s.approved.reviewFingerprint,
        approvalId: s.approved.approval.id,
      });
      expect(response.status, JSON.stringify(response.body)).toBe(409);
      expect(response.body.error).toMatch(/Review the existing record/i);
      for (const table of [
        "financial_cutover_documents",
        "financial_cutover_settlements",
        "financial_cutover_allocations",
      ])
        expect(
          (
            await pg.query(
              `SELECT count(*)::int n FROM ${table} WHERE batch_id=$1`,
              [s.preview.id],
            )
          ).rows[0].n,
        ).toBe(0);
      expect(
        (
          await pg.query(
            "SELECT count(*)::int n FROM quickbooks_entity_mappings WHERE quickbooks_id='98777'",
          )
        ).rows[0].n,
      ).toBe(0);
      expect(expectStatus(await get(`/${s.preview.id}`), 200).status).toBe(
        "approved",
      );
      expect(await preserved()).toEqual(before);
    } finally {
      await pg.exec(
        "DROP TRIGGER IF EXISTS aaa_fixture_bind_before_historical ON financial_cutover_documents; DROP FUNCTION IF EXISTS fixture_bind_before_historical();",
      );
    }
    // The opposite production guard has the same deliberate SQLSTATE.
    await expect(
      pg.query(
        "INSERT INTO quickbooks_entity_mappings(id,entity_type,local_id,quickbooks_id,realm_id,environment,created_at,updated_at) VALUES($1,'invoice',$2,'987','999001','sandbox','2026-12-10','2026-12-10')",
        [randomUUID(), randomUUID()],
      ),
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("rejects an explicit job mapped to a different source customer", async () => {
    const input = cutoverFixture();
    input.batchKey = "WRONG-CUSTOMER";
    input.sourceSystem = "wrong-customer";
    const preview = expectStatus(await call("/preview", input), 201);
    const wrong = structuredClone(mappings);
    wrong[0].partyId = customer2;
    expect(
      (
        await call(`/${preview.id}/review`, {
          revision: preview.revision,
          previewFingerprint: preview.previewFingerprint,
          mappings: wrong,
          documentLinks: [],
          note: "A source job cannot silently switch to another customer.",
        })
      ).status,
    ).toBe(409);
  });

  it("rejects a second already-reviewed batch when another approval consumed the same source identities", async () => {
    const first = await staged("PREPARED-SOURCE-A", [], "prepared-source");
    const second = await staged("PREPARED-SOURCE-B", [], "prepared-source");
    const commit = (s: typeof first) => ({
      revision: s.approved.revision,
      reviewFingerprint: s.approved.reviewFingerprint,
      approvalId: s.approved.approval.id,
    });
    expectStatus(await call(`/${first.preview.id}/commit`, commit(first)), 200);
    expect(
      (await call(`/${second.preview.id}/commit`, commit(second))).status,
    ).toBe(409);
    expect(expectStatus(await get(`/${second.preview.id}`), 200).status).toBe(
      "approved",
    );
    expect(
      (
        await pg.query(
          "SELECT count(*)::int n FROM financial_cutover_documents WHERE batch_id=$1",
          [second.preview.id],
        )
      ).rows[0].n,
    ).toBe(0);
  });
  it("detects retained-source corruption instead of presenting a signed-looking snapshot", async () => {
    const s = await staged("TAMPER-CHECK");
    const [original] = await database
      .select()
      .from(schema.financialCutoverBatchesTable)
      .where(eq(schema.financialCutoverBatchesTable.id, s.preview.id));
    await expect(
      pg.query(
        "UPDATE financial_cutover_approvals SET payload='{}' WHERE batch_id=$1",
        [s.preview.id],
      ),
    ).rejects.toThrow(/immutable/);
    await pg.exec(
      "ALTER TABLE financial_cutover_batches DISABLE TRIGGER financial_cutover_batch_guard",
    );
    try {
      await pg.query(
        "UPDATE financial_cutover_batches SET source_hashes='{}' WHERE id=$1",
        [s.preview.id],
      );
      expect((await get(`/${s.preview.id}`)).status).toBe(409);
    } finally {
      await pg.query(
        "UPDATE financial_cutover_batches SET source_hashes=$1 WHERE id=$2",
        [JSON.stringify(original.sourceHashes), s.preview.id],
      );
      await pg.exec(
        "ALTER TABLE financial_cutover_batches ENABLE TRIGGER financial_cutover_batch_guard",
      );
    }
    expect((await get(`/${s.preview.id}`)).status).toBe(200);
  });
  it("preserves original FIFO and rejects a reused stock source across committed batches", async () => {
    const first = expectStatus(await get(""), 200).find(
      (b: { batchKey: string }) => b.batchKey === "CASE-ONE",
    );
    const later = await staged("OTHER-OPENING-BATCH", [], "case-one", "ALT-");
    const second = expectStatus(
      await call(`/${later.preview.id}/commit`, {
        revision: later.approved.revision,
        reviewFingerprint: later.approved.reviewFingerprint,
        approvalId: later.approved.approval.id,
      }),
      200,
    );
    const product = randomUUID(),
      opening = randomUUID(),
      receipt = randomUUID(),
      otherProduct = randomUUID(),
      otherOpening = randomUUID();
    const old = "2026-11-01T00:00:00Z",
      recent = "2026-12-01T00:00:00Z";
    await database.insert(schema.productsTable).values([
      {
        id: product,
        name: "FIFO original opening",
        category: "Carpet",
        unit: "sqft",
        quantityOnHand: 300,
        createdAt: old,
        updatedAt: recent,
      },
      {
        id: otherProduct,
        name: "Other unpriced opening",
        category: "Carpet",
        unit: "sqft",
        quantityOnHand: 200,
        createdAt: old,
        updatedAt: recent,
      },
    ]);
    await database.insert(schema.inventoryMovementsTable).values([
      {
        id: opening,
        productId: product,
        kind: "opening",
        quantity: 200,
        reason: "Original200sf",
        idempotencyKey: opening,
        createdAt: old,
      },
      {
        id: receipt,
        productId: product,
        kind: "receipt",
        quantity: 100,
        reason: "Later100sf at different price",
        idempotencyKey: receipt,
        createdAt: recent,
        acquisitionUnitCost: "3.000000",
        costAllocations: [
          {
            layerId: `${receipt}:0`,
            sourceMovementId: receipt,
            quantity: 100,
            unitCost: "3.000000",
            acquiredAt: recent,
            source: "purchase_order",
          },
        ],
      },
      {
        id: otherOpening,
        productId: otherProduct,
        kind: "opening",
        quantity: 200,
        reason: "Separate unpricedstock",
        idempotencyKey: otherOpening,
        createdAt: old,
      },
    ]);
    const body = (movement: string) => ({
      sourceStockId: "ST-FIFO",
      openingMovementId: movement,
      sourceQuantity: "200",
      sourceValueCents: 40000,
      evidenceReference: "Fictional stock source ST-FIFO",
      note: "Original opening rate2 precedes later receipt rate3.",
    });
    await database
      .update(schema.inventoryMovementsTable)
      .set({
        costAllocations: [
          {
            layerId: `${receipt}:0`,
            sourceMovementId: receipt,
            quantity: 100,
            unitCost: "3.000000",
            acquiredAt: old,
            source: "purchase_order",
          },
        ],
      })
      .where(eq(schema.inventoryMovementsTable.id, receipt));
    expect(
      (await call(`/${first.id}/opening-costs/review`, body(opening))).status,
    ).toBe(409);
    await database
      .update(schema.inventoryMovementsTable)
      .set({
        costAllocations: [
          {
            layerId: `${receipt}:0`,
            sourceMovementId: receipt,
            quantity: 100,
            unitCost: "3.000000",
            acquiredAt: recent,
            source: "purchase_order",
          },
        ],
      })
      .where(eq(schema.inventoryMovementsTable.id, receipt));
    const a = expectStatus(
        await call(`/${first.id}/opening-costs/review`, body(opening)),
        200,
      ),
      b = expectStatus(
        await call(`/${second.id}/opening-costs/review`, body(otherOpening)),
        200,
      );
    expectStatus(
      await call(`/${first.id}/opening-costs/${a.id}/commit`, {
        fingerprint: a.fingerprint,
        confirmNoQuantityChange: true,
      }),
      200,
    );
    expect(
      (
        await call(`/${second.id}/opening-costs/${b.id}/commit`, {
          fingerprint: b.fingerprint,
          confirmNoQuantityChange: true,
        })
      ).status,
    ).toBe(409);
    const withdrawal = await database.transaction((tx) =>
      withdrawStockCosts(
        tx as never,
        { productId: product, warehouseId: null, binId: null },
        100,
      ),
    );
    expect(withdrawal.slices).toHaveLength(1);
    expect(withdrawal.slices[0]).toMatchObject({
      quantity: 100,
      unitCost: "2.000000",
      acquiredAt: old,
    });
    expect(
      (
        await pg.query(
          "SELECT sum(quantity)::float8 quantity FROM inventory_movements WHERE product_id=$1",
          [product],
        )
      ).rows[0].quantity,
    ).toBe(300);
    await database.insert(schema.inventoryMovementsTable).values({
      id: randomUUID(),
      productId: otherProduct,
      jobId: job,
      kind: "consume",
      quantity: -10,
      reason: "Fictional priorissue",
      idempotencyKey: randomUUID(),
      createdAt: recent,
    });
    await database
      .update(schema.productsTable)
      .set({ quantityOnHand: 190 })
      .where(eq(schema.productsTable.id, otherProduct));
    expect(
      (
        await call(`/${second.id}/opening-costs/review`, {
          ...body(otherOpening),
          sourceStockId: "DIFFERENT-ST",
        })
      ).status,
    ).toBe(409);
  });
  it("reviews an existing 200sf/$400 opening cost without adding quantity and safely replays", async () => {
    const batch = expectStatus(await get(""), 200).find(
      (b: { batchKey: string }) => b.batchKey === "CASE-ONE",
    );
    const product = randomUUID(),
      opening = randomUUID(),
      receipt = randomUUID(),
      time = "2026-12-10T13:00:00Z";
    await database.insert(schema.productsTable).values({
      id: product,
      name: "Fictional opening flooring",
      category: "Carpet",
      unit: "sqft",
      quantityOnHand: 300,
      createdAt: time,
      updatedAt: time,
    });
    await database.insert(schema.inventoryMovementsTable).values([
      {
        id: opening,
        productId: product,
        kind: "opening",
        quantity: 200,
        reason: "Fictional original stock",
        idempotencyKey: opening,
        createdAt: time,
      },
      {
        id: receipt,
        productId: product,
        kind: "receipt",
        quantity: 100,
        reason: "Fictional later new stock",
        idempotencyKey: receipt,
        createdAt: "2026-12-11T13:00:00Z",
        acquisitionUnitCost: "2.000000",
        costAllocations: [
          {
            layerId: `${receipt}:0`,
            sourceMovementId: receipt,
            quantity: 100,
            unitCost: "2.000000",
            acquiredAt: "2026-12-11T13:00:00Z",
            source: "purchase_order",
          },
        ],
      },
    ]);
    const review = expectStatus(
      await call(`/${batch.id}/opening-costs/review`, {
        sourceStockId: "ST01",
        openingMovementId: opening,
        sourceQuantity: "200.000000",
        sourceValueCents: 40000,
        evidenceReference: "Fictional ST01 count and cost worksheet",
        note: "Reviewed old opening quantity; later100sf is separate.",
      }),
      200,
    );
    const first = expectStatus(
      await call(`/${batch.id}/opening-costs/${review.id}/commit`, {
        fingerprint: review.fingerprint,
        confirmNoQuantityChange: true,
      }),
      200,
    );
    expect(first.movementId).toBeTruthy();
    expect(
      expectStatus(
        await call(`/${batch.id}/opening-costs/${review.id}/commit`, {
          fingerprint: review.fingerprint,
          confirmNoQuantityChange: true,
        }),
        200,
      ).movementId,
    ).toBe(first.movementId);
    expect(
      (
        await pg.query(
          "SELECT sum(quantity)::float8 q FROM inventory_movements WHERE product_id=$1",
          [product],
        )
      ).rows[0].q,
    ).toBe(300);
    expect(
      (
        await pg.query(
          "SELECT quantity,cost_allocations FROM inventory_movements WHERE id=$1",
          [first.movementId],
        )
      ).rows[0],
    ).toMatchObject({
      quantity: 0,
      cost_allocations: [
        { quantity: 200, unitCost: "2.000000", source: "reviewed_opening" },
      ],
    });
    expect(
      (
        await pg.query(
          "SELECT sum((layer->>'quantity')::numeric*(layer->>'unitCost')::numeric)::float8 value FROM inventory_movements m CROSS JOIN LATERAL jsonb_array_elements(m.cost_allocations) layer WHERE product_id=$1",
          [product],
        )
      ).rows[0].value,
    ).toBe(600);
    expect(
      (
        await pg.query("SELECT quantity_on_hand FROM products WHERE id=$1", [
          product,
        ])
      ).rows[0].quantity_on_hand,
    ).toBe(300);
    expect(
      (
        await call(`/${batch.id}/opening-costs/review`, {
          sourceStockId: "ST01",
          openingMovementId: opening,
          sourceQuantity: "200",
          sourceValueCents: 40000,
          evidenceReference: "same",
          note: "Refuse to value the same old stock twice.",
        })
      ).status,
    ).toBe(409);
  });
  it("records later completeness only as explicit append-only Owner evidence", async () => {
    const saved = expectStatus(await get(""), 200).find(
      (b: { batchKey: string }) => b.batchKey === "CASE-ONE",
    );
    const reconciled = expectStatus(
      await call(`/${saved.id}/reconciliations`, {
        requestKey: randomUUID(),
        expectedArOpenCents: 50000,
        expectedApOpenCents: 50000,
        evidenceReference:
          "Additional fictional report covering credits and refunds",
        note: "Fixture Owner explicitly confirms source completeness for this isolated test only.",
        creditsAndRefundsCompletenessConfirmed: true,
      }),
      200,
    );
    const report = reconciled.reconciliations.find(
      (row: { creditsAndRefundsCompletenessConfirmed: boolean }) =>
        row.creditsAndRefundsCompletenessConfirmed,
    );
    const accepted = expectStatus(
      await call(`/${saved.id}/acceptance`, {
        reconciliationId: report.id,
        note: "Recorded the actual fictional Owner review; no independent bookkeeper supplied.",
        confirmSourceReconciled: true,
      }),
      200,
    );
    expect(accepted.graph.warnings).toHaveLength(1);
    expect(accepted.acceptance.acceptedBy).toBe(owner);
    expect(accepted.acceptance.independentBookkeeperSignoff).toBe(false);
    expect(accepted.reconciliations.at(-1).providerVerified).toBe(false);
  });
  it("keeps historical reads available during recovery and blocks every new business write", async () => {
    const old = process.env.READ_ONLY_RECOVERY;
    process.env.READ_ONLY_RECOVERY = "true";
    try {
      const before = await preserved();
      const b = expectStatus(await get(""), 200).find(
        (row: { batchKey: string }) => row.batchKey === "CASE-ONE",
      );
      for (const path of [
        "",
        `/${b.id}`,
        `/${b.id}/source/documents`,
        `/${b.id}/opening-costs`,
        `/${b.id}/opening-costs/choices`,
      ]) {
        expect((await get(path)).status).toBe(200);
        expect(
          (
            await request(app)
              .head(`/financial-cutover-imports${path}`)
              .set("Cookie", `knox_session=${token}`)
          ).status,
        ).toBe(200);
      }
      for (const path of [
        "/preview",
        `/${b.id}/review`,
        `/${b.id}/approve`,
        `/${b.id}/commit`,
        `/${b.id}/reconciliations`,
        `/${b.id}/acceptance`,
        `/${b.id}/opening-costs/review`,
        `/${b.id}/opening-costs/${randomUUID()}/commit`,
      ])
        expect((await call(path, {})).status).toBe(503);
      expect(
        (
          await request(app)
            .get("/sms-preferences")
            .set("Cookie", `knox_session=${token}`)
        ).status,
      ).toBe(503);
      expect(await preserved()).toEqual(before);
    } finally {
      if (old === undefined) delete process.env.READ_ONLY_RECOVERY;
      else process.env.READ_ONLY_RECOVERY = old;
    }
  });
  it("uses the selected company database instead of client-supplied record identities", async () => {
    const original = expectStatus(await get(""), 200).find(
        (b: { batchKey: string }) => b.batchKey === "CASE-ONE",
      ),
      before = await preserved();
    const other = new PGlite();
    try {
      const runner = await import(
        new URL(
          "../../../../lib/db/scripts/migration-runner.mjs",
          import.meta.url,
        ).href
      );
      await runner.runMigrations(other, {
        migrations: await runner.loadMigrations(),
      });
      const otherDb = drizzle(other, { schema });
      await otherDb.insert(schema.usersTable).values({
        id: owner,
        email: "other-owner@example.invalid",
        passwordHash: "fixture-only",
        name: "Other Company Owner",
        role: "owner",
        active: true,
        createdAt: "2026-12-10",
        updatedAt: "2026-12-10",
      });
      await otherDb.insert(schema.sessionsTable).values({
        id: randomUUID(),
        userId: owner,
        tokenHash: hashToken(token),
        csrfToken: csrf,
        expiresAt: "2099-01-01T00:00:00Z",
        createdAt: "2026-12-10",
      });
      state.db = otherDb;
      expect((await get(`/${original.id}`)).status).toBe(404);
      expectStatus(await get(""), 200);
      const input = cutoverFixture();
      input.batchKey = "OTHER-COMPANY";
      const preview = expectStatus(await call("/preview", input), 201);
      expect(
        (
          await call(`/${preview.id}/review`, {
            revision: preview.revision,
            previewFingerprint: preview.previewFingerprint,
            mappings,
            documentLinks: [],
            note: "These customer and job IDs belong only to another database.",
          })
        ).status,
      ).toBe(409);
    } finally {
      state.db = database;
      await other.close();
    }
    expect(await preserved()).toEqual(before);
  }, 60000);
});
