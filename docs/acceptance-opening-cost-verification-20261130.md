# INV-14 reviewed opening acquisition cost — November 30, 2026

The catalog CSV import now saves the explicitly reviewed `unit_cost` on each positive opening movement, with a matching cost layer, reviewer, timestamp and preview fingerprint. FIFO issues, transfers and linked returns reuse that layer. Editing catalog prices no longer revalues those opening quantities. Existing unknown historical costs remain unknown; the migration does not backfill from catalog prices.

The additive `0032_reviewed_opening_cost` migration extends the acquisition-cost constraint to opening movements and verifies matching source provenance. Reviewed opening rows are immutable at database level. The migration journal, application readiness list and schema snapshot are updated. Every preexisting migration remains unchanged.

Verified on a new disposable PostgreSQL database, through real sign-in, CSRF, authorization and HTTP routes:

1. Import three MAIN boxes and two TRUCK boxes at $48: five boxes and $240 recorded acquisition value.
2. Change catalog cost to $60: still $240, original movement rows unchanged.
3. Replay original CSV and a CSV with $99 cost: zero new products/quantity/layers; $240 remains.
4. Issue two boxes: stock becomes three boxes/$144; job gets $96 using original $48. Replay creates no duplicate job cost.
5. Return one linked box: four boxes/$192; net job cost $48. Replay remains unchanged. Stock plus job cost reconciles to $240.
6. Database rejects rewriting/deleting a reviewed opening movement.
7. Unreviewed old-style openings retain null acquisition cost and visibly estimated valuation.

No external provider calls occurred. The isolated test database was removed after verification. No live customer database, shared checklist, hosting environment or provider was changed.

Commands/results:

```text
# Candidate repository; TEST_DATABASE_URL supplied privately for loopback port 55433
node --test lib/db/scripts/opening-cost-postgres.test.mjs
# 1 test passed; seven real HTTP/SQL workflow checks; providerCalls=0

node --test lib/db/scripts/opening-cost-schema.test.mjs
# 1 test passed; legacy row preservation, migration replay, invalid source rejection, immutability

node --test lib/db/scripts/migration-runner.test.mjs
# 10 tests passed
```

Release still requires deployment of migration 0032 and the matching application, then the original INV-14 browser scenario against that verified release. These local results do not justify changing a production checklist status to Pass before retesting it there.
