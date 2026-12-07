# Acceptance repair candidate — December 7, 2026

This candidate builds on the iPhone warehouse release (`f96f9c1`, PR #17) and its acceptance-fix prerequisite (PR #16). It repairs observed defects without treating local tests as completed hosted acceptance. It must not replace the running company database with a test database or reset existing phone practice results.

## Changes

- Enforce role-specific financial responses, salesperson scope, owner-only financial administration, and query-cache isolation when accounts or previews change.
- Validate AI recommendation structure and catalog grounding; invalid recommendations use the explicitly labeled deterministic fallback.
- Require proposal edit revisions and positive quantities. Record proposal, job and invoice changes transactionally with an owner-visible actor/version history.
- Prevent duplicate lead/task creation after lost responses through durable scoped request receipts. Provide deliberate estimate discard with concurrency and delayed-autosave protection.
- Keep occupied lead stages visible by rejecting unsafe stage removal transactionally.
- Fix Eastern appointment handling, all-day dates, daylight-saving ambiguities, overnight agenda visibility and cancelled-event labels.
- Restore invoice dialog focus, scope notifications by workspace/account/role, recover inventory load errors, and improve public logo legibility and settings access.
- Add restricted Installer training and assigned-job field controls. Material observations record field evidence; warehouse stock and costs still require authorized stock transactions. Completion requests go to office review.
- Capture SMS safely in demo mode, exclude draft documents from customer portals, and preserve quote privacy during concurrent unpublishing or token revocation.
- Report integration configuration separately from verified activity, preserve explicit disconnected states, and expose safe recovery diagnostics. QuickBooks conflict detection compares timestamp instants rather than text order.

## Database and rollout

Migration `0033_creation_request_receipts` adds the durable creation request table. Existing identifiers and historical migrations remain unchanged. Apply versioned migrations to a backed-up, designated practice database before starting the matching API/UI build. Verify native Argon2 login, roles, schema readiness and the exact deployed revision before replaying acceptance cases.

No provider credentials or production data are part of this change. No runtime deployment, integration reconnect, accounting post or external message was performed during this repair verification.

## Local verification

| Check | Result |
| --- | --- |
| Full API suite | 840 passed; no failures or skips |
| Full frontend suite | 710 passed; no failures or skips |
| Database migrations and import/concurrency suite with PostgreSQL | 30 passed; no failures or skips |
| Full real PostgreSQL release workflow suite | 67 passed; no failures or skips |
| Additional public-quote privacy races in PostgreSQL | 5 passed |
| Calendar regressions across Eastern, Pacific and London | 45 passed in each zone |
| Installer responsive browser workflows | 2 passed at 320/390px |
| Public branding browser checks | 8 passed at 320/1280px |
| Generated contracts, shared/API/frontend/domain types, API and frontend builds | Passed |

The release suite covers authentication, concurrent updates, request replay, audit-write rollback, two-company/session separation, inventory cost conservation and backup restoration. Local provider transports remain synthetic where explicitly identified. Physical phone acceptance comes from the tester's separately recorded iPhone results, not browser emulation.

## Follow-up from actual practice retesting

The repaired `654bf85` release was subsequently exercised through actual owner and independent-role sessions on the existing temporary HTTPS practice environment. Shared revision 913 records **161 Pass, 45 Fail and 55 Blocked**. Fourteen originally failed cases have now passed their complete canonical checks: LED-02/05/09/10, CUS-04, EST-10, PRO-02/03/10/12, SCH-08/09, SET-04 and SEC-01. Each case retains its earlier observations and identifies the temporary practice release. Azure production and provider acceptance are not implied. Daniel's successful physical iPhone scanning remains recorded separately as INV-13.

This follow-up repairs additional defects discovered in those actual retests:

- Jobs tolerates empty imported crew/city values in dropdown options without rewriting saved assignments.
- Calendar month overflow opens the full selected-day agenda, retaining filters and a browser Back path.
- Closing first-use Training restores keyboard focus to the persistent visible launcher.
- Messages Page Guide uses the actual communications route; page headings provide visible guide targets when desktop navigation is hidden.
- Daily briefing balances, finance explanations and AI inputs retain cents. The actual $4,338.37 fixture previously displayed $4,338.

The release requires no additional migration beyond 0033. Operator packaging uses a new guarded artifact directory and reuses the current repair database and credentials by reference. The previous 654bf85 package remains available for rollback against that same database. Do not restore the original phone backup over newer acceptance work.

The current API/UI typechecks pass. The unrelated `knox-ad` package fails the repository-wide typecheck with pre-existing DOM/motion typings; it is outside the deployed application and the scoped Linux release checks. A Windows-sandbox API-suite attempt was denied loopback access; that evidence is retained separately from the successful permitted execution. Follow-up acceptance results must be recorded only after its identified build is deployed and retested.

## Remaining acceptance

The initial repair baseline had 147 Pass, 59 Fail and 55 Blocked. The current practice retest results are listed above; they are end-to-end acceptance cases, not unit-test counts. Do not promote a case to Pass until all of its required checks have been executed on the identified environment.

- Recheck every repaired original case on the deployed candidate with applicable independent roles, mobile controls, failure recovery and preserved evidence.
- Preserve the existing sandbox partial-payment fixture. The timestamp defect is a verified source issue, not a proven explanation for the original missing payment import. Payment history, credits, refunds, voids and deletions require separate provider verification and remaining implementation where absent.
- Recover the original failing image-only supplier invoice before closing its OCR regression. A replacement fixture does not prove that original case.
- Reproduce the Outlook update/cancel conflict against dedicated test calendars. Added diagnostics do not establish its original provider cause.
- Verify Azure database/file/session separation, backups and recovery on the actual hosting. The current practice App Service is stopped and lacks a database connection; its dedicated database is not provisioned on the existing server.
- Test actual connected services, selected Microsoft resource boundaries, live test delivery, true QuickBooks Projects capability and accountant-approved mappings separately.

Detailed local evidence is stored outside Git in `.cache/testing-status-20261207`. Shared notes preserve previous observations, account privacy and the original run. Linux verification is enabled for this repair branch; consult its exact GitHub Actions run rather than assuming it has passed from these local results.
