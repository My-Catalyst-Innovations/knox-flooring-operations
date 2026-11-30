# Material readiness and contextual training regressions

Local evidence from November 30, 2026. These changes have not been deployed or marked passed in the shared acceptance checklist.

## PIP-03, MAT-03, MAT-05, JOB-05

- Readiness warnings link to the affected job's materials or preselected calendar booking.
- Receipt edits send a server-issued SHA-256 fingerprint of the persisted material row and job revision. The form freezes that baseline while dirty; the API rejects stale writes with 409 under a job-first transaction lock. First receipt creation requires the captured job revision. No schema migration was added.
- The API checks actual calendar dates and prevents expected or received dates preceding the order date. An early delivery before its expected date remains valid.
- Clearing damage, missing-item, and received flags derives a coherent status rather than retaining stale Damaged, Missing Items, or Received status.
- Added, changed, or removed material requirements withdraw prior receipt confirmation transactionally and increment the job revision. Existing stock reservations, movements, and cost history are retained. A new special-order requirement is never inferred to be received.
- Generated API clients and Zod contracts were refreshed by the coordinating agent. The real-PostgreSQL release harness was updated to obtain a current receipt fingerprint before its readiness write.

Verified locally: four helper tests, four mocked Express route tests, and three React receipt-form/link tests. The route tests verify stale-write rejection and rollback behavior against a transaction double, not PostgreSQL lock scheduling. API and frontend TypeScript checks pass. Real PostgreSQL concurrency and deployed browser acceptance remain separate release checks.

## TRN-09

- Expanded the registered manifest from 20 to 29 Page Guides, adding Supplier Contacts, History Archive, Import Active Jobs, Import Open Orders, Messages, Warehouse Bins, Rolls & Remnants, Purchase Orders, and Customer Record.
- Added stable targets to the corresponding page wrappers. Customer detail resolves a parameterized route and highlights its page content instead of depending on a missing sidebar target.
- Corrected Workflow guide and executive-tour copy to describe Sales, Preparation, Installation, and Closeout, with responsibility, readiness, and next actions.
- Kept captions available when a page highlight is missing, with Retry and Close still available. Contextual help closes when the user moves to another page.
- Training panels receive keyboard focus when opened; Close, Exit, and Escape restore focus to the remounted Page Guide launcher. The interactive panel is correctly exposed as modeless because page controls remain available.
- Manifest version is now `2026.5`, invalidating old narration-cache keys through the existing version mechanism. No narration-provider configuration was changed.

Verified locally: DemoCenter 21/21 tests and training manifest/practice helpers 11/11 tests. Regressions cover dynamic customer matching, warehouse guide precedence, highlight geometry, missing-target captions, navigation cleanup, and all three keyboard-focus exit paths. Both artifact TypeScript checks pass.

Required deployed follow-up: visit all nine guide pages in the correct role, verify mobile layout and keyboard traversal, test narration with real provider credentials, and verify stale-manifest mission behavior. None of these local checks establishes live voice availability or complete hands-on mission acceptance.

## Commands

Run from `artifacts/api-server`:

```text
node node_modules/vitest/vitest.mjs run src/lib/material-readiness.test.ts src/routes/material-readiness.test.ts
node node_modules/vitest/vitest.mjs run src/lib/training.test.ts
node ../../node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
```

Run from `artifacts/knox-flooring`:

```text
node node_modules/vitest/vitest.mjs run --config vitest.config.ts src/components/jobs/JobOperations.test.tsx src/pages/estimator.test.tsx src/pages/job-detail.render.test.tsx src/pages/open-po-imports.test.tsx
node node_modules/vitest/vitest.mjs run --config vitest.config.ts src/components/demo/DemoCenter.test.tsx
node ../../node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
```
