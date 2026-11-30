# Acceptance repair candidate — November 30, 2026

This candidate repairs the reproduced defects behind the original 28 failed acceptance cases, plus two additional accounting issues found during ongoing testing. It does not mark a hosted acceptance case passed merely because a local regression passes. The original scanned-invoice OCR failure remains open pending the exact failing fixture.

## Changes

| Cases | Resulting behavior |
|---|---|
| NAV-10, LED-05, JOB-02, FIN-04, SEC-08 | Lead/job/invoice edits require the version opened. A stale save fails explicitly and retains the draft. Negative job quantities/revenue and invalid email are rejected. |
| NAV-11, TOD-05, JOB-11 | Calendar-only dates preserve their day. Reviewed Employee/Vendor labor entries remain visible in the ordinary labor list. |
| BRF-01, BRF-06, FIN-08, RPT-05 | Material exceptions, active jobs, overdue balances, recorded payments and upcoming confirmed bookings reconcile to the same source rules. |
| LED-09, LED-10 | Samples can be corrected in place and tasks save their boolean completion value. Collection edits retain the original snapshot. |
| EST-10 | Catalog repricing preserves the estimator's custom margin and provides explicit labor-rate review. |
| PRO-02 | Deposits require an explicit valid save. Unsupported direct pricing patches reject rather than silently succeeding. A requested deposit does not create a payment. |
| PRO-10, JOB-14 | Draft-only invoices cannot make a project appear paid. Credits and actual paid amounts are described distinctly. |
| CUS-04 | Existing customer locations can be corrected with conflict protection and before/after audit evidence. |
| JOB-03 | Unused drafts with untouched automatic accounting suggestions can be deleted transactionally; reviewed/exported/linked history remains protected. Customer approval and deletion share a safe lock order. |
| PIP-03, MAT-03, MAT-05, JOB-05 | Readiness flags stay coherent; requirement changes invalidate old blanket receipt confirmation; delivery dates and stale edits are checked; prerequisite links retain the job. |
| SCH-08 | Saved tasks expose their actual linked job/lead. |
| INV-14 | Reviewed opening costs are immutable ledger layers. Catalog price edits do not revalue acquired stock. |
| MIG-07, MIG-08 | Job detail rerenders do not duplicate scope sections; skipped imported orders do not submit hidden incomplete lines. |
| TRN-09 | 29 contextual guides have stable targets, correct workflow descriptions, readable missing-target captions and keyboard focus restoration. |
| QBO-06 | Every invoice has owner accounting preview and approval, including plain invoices. Queue entries identify invoices/customers and show sandbox scope, failures and links. Older unreviewed approvals pause for review; prior immutable attempts can reconcile read-only. |
| QBO-11 | A missing company display name no longer blocks receipt review when the actual connection, realm and environment are valid. |

## Verification

Detailed local evidence is in the adjacent acceptance verification documents. Final API suite: **696 tests across 72 files passed**. Final frontend suite: **551 tests across 104 files passed**. Real PostgreSQL release: **60 checks passed** after the final accounting changes, including backup/restore across 99 tables. Complete database/import suite: **29/29 passed**, including the active-job fixture with 44 detailed checks and observed-lock receipt/bill races. The separate SMS-consent PostgreSQL workflow passed all 15 detailed checks with zero external provider requests. Both application TypeScript checks, shared library build, generated contracts, whitespace checks and frontend/API production builds passed. Provider adapters in automated tests use synthetic transport; local tests do not establish successful hosted Intuit, Microsoft, email/SMS, AI or narration behavior. Windows release tests use the documented isolated authentication adapter; native Linux authentication and image checks belong to the CI run.

## Release requirements and remaining acceptance

- Deploy additive migration 0032 with the matching application. It does not invent acquisition prices for historical unreviewed stock.
- Existing unreviewed invoice approvals intentionally need owner preview/approval again. A previously attempted invoice can only recover its existing result read-only until a current review is saved.
- Preserve the current environment, database, files, sessions and integration scope. No demo reset or business-data migration accompanies this repair.
- Verify the actual hosting resource, release revision and existing deployment method. Old DigitalOcean instructions do not establish the current Azure deployment process.
- Capture and rehearse a protected current hosted database/file backup before release; the successful 99-table synthetic restore is separate evidence.
- Repeat the affected cases on the identified deployed build. Keep the private checklist's history and concurrent tester observations intact.
- Reproduce scanned-invoice OCR with the original failing document. No tolerance relaxation or guessed accounting values is included here.
- Remaining blocked acceptance needs dedicated hosted role accounts and a second company, reachable isolated practice, approved sandbox/accounting mappings, selected Microsoft test resources, protected AI/voice test configuration, and actual iPhone/scanner/printer checks. Existing verified provider evidence should be reused rather than repeated unnecessarily.

## Deposit draft protection follow-up

An explicit deposit Save now protects unfinished work when closing, switching proposals, following links, or using supported browser navigation. Closing is disabled while the request is pending; successful saves clear the guard. Eight new page regressions cover canceled/confirmed discard, proposal switching, pending-save protection, saved closure, route/query navigation and reload. Together with existing estimator, task, site, collection and deposit checks, all 27 focused tests and frontend types passed. Actual iPhone/browser behavior still requires device acceptance.

The main repair commit 31d1cd4 passed exact-head Linux CI 46474652059, including native authentication, isolated company provisioning, real PostgreSQL release checks and release/recovery container verification. The follow-up commit requires its own exact-head CI result.
