# QBO-06 invoice review verification — November 30, 2026

Implemented in the candidate checkout only. This is local regression evidence, not a claim of live Intuit acceptance or deployment.

## Fix

- Every saved invoice, including zero-tax, zero-discount, zero-deposit and zero-payment invoices, can reach owner accounting review from the Finance → Invoices QuickBooks button (desktop and mobile).
- The owner sees invoice number/customer, connected company and sandbox/production designation, saved queue state, warnings, errors, and the company-scoped linked QuickBooks invoice when available. Approved/processing/retry requests refresh every five seconds while the dialog is open.
- Accounting preview retains mapped customer/items, invoice number and dates, quantities, unit prices, line amounts, totals, adjustments, and explicit owner confirmation. Opening the view or previewing does not export.
- Settings identifies invoice requests by invoice number/customer and uses accurate Intuit sandbox wording. All source invoice requests are excluded from new generic batch approvals and use the dedicated review instead.
- Existing reviewed-company gates, owner permissions, fingerprints, source/cutover validation, approved attempt reconciliation and worker retry safeguards remain. Previously approved legacy plain invoices without a valid accounting review now pause for owner review before any provider write. An immutable earlier create attempt can only reconcile read-only in its original company: exact successful results retain their remote identifier; absent or different results are never recreated or overwritten. A recovered link with changed/unknown local source version returns to approval. New production approvals require the existing reviewed-invoice production feature flag and company allowlist; this does not enable a production company automatically.

## Local verification

From `artifacts/api-server`:

```text
node node_modules/vitest/vitest.mjs run src/routes/quickbooks-invoice-accounting.test.ts src/routes/quickbooks-generic-approval.test.ts src/lib/quickbooks-legacy-invoice.test.ts src/lib/quickbooks-invoice-review.test.ts src/lib/quickbooks-invoice-create.test.ts
```

**32 tests passed across five files.** The new four Express route tests exercise the real `prepareReviewedInvoice` logic against mocked provider reads and a fixture database: zero-adjustment preview and explicit approval; generic approval exclusion; stale fingerprint, owner, company and missing mapping rejection; saved errors and provider destination. Seven additional worker regressions cover legacy approved/retry pausing, prevention of legacy updates, exact read-only recovery, already-reviewed duplicate recovery, missing/different provider results, cross-company attempts, and changed local sources. Existing generic snapshot and invoice retry/tax/reconciliation regression suites also pass. Loopback HTTP was allowed for Supertest after the restricted runner returned EACCES. No Intuit calls or provider writes occurred.

From `artifacts/knox-flooring`:

```text
node node_modules/vitest/vitest.mjs run --config vitest.config.ts src/components/invoices/InvoiceAccountingButton.test.tsx src/components/settings/QuickBooksInvoiceReview.test.tsx src/components/settings/QuickBooksSettings.test.tsx src/pages/invoices.acceptance.test.tsx
```

**17 tests passed across four files.** Coverage includes direct plain-invoice review, human-readable sandbox line preview, explicit confirmation, processing refresh, saved failures, linked invoice, readiness and role-preview denial, and existing invoice financial totals.

From repository root:

```text
node node_modules/typescript/bin/tsc -p artifacts/knox-flooring/tsconfig.json --noEmit --pretty false
node node_modules/typescript/bin/tsc -p artifacts/api-server/tsconfig.json --noEmit --pretty false
```

Both passed with no diagnostics.

## Compatibility tradeoff

Older generic invoice approvals may return to pending approval instead of automatically resuming. This is intentional: those approvals did not authorize the newly required accounting preview, and compiling current values from a legacy approval could post unreviewed changes. Saved successful provider transactions and immutable create attempts remain intact. An owner reviews the current invoice and, when already posted, links the existing matching QuickBooks invoice. No blanket approval or migration auto-posts these records.

## Remaining live verification

After deployment, use a fictional zero-adjustment invoice with the approved Intuit sandbox connection and approved customer/item mappings. Open Finance → Invoices → QuickBooks; inspect Preview accounting, explicitly approve, wait for processing completion, confirm the linked sandbox invoice and repeat-safe behavior. Also exercise error correction and a changed invoice after preview. The external invoice deep link and actual provider processing still require authenticated sandbox/browser verification. Tax, payment, credit and refund scenario acceptance remains separate; local tests do not clear those live cases. No shared checklist status was changed by this slice.
