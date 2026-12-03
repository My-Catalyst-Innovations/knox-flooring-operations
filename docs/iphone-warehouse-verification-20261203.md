# iPhone Warehouse verification — December 3, 2026

The new phone workflow is implemented and locally verified. Hosted deployment and a physical iPhone camera test remain open. This record does not change the acceptance status of unrelated live-site defects.

## Verified candidate

- Branch `codex/iphone-warehouse-mode`, based on `2edf26a` / PR #16. The PR commit identifies the exact candidate.
- 36 focused frontend tests passed: phone commands, all six actions, explicit confirmation, pending-write recovery, stale count recovery, navigation and mocked camera lifecycle.
- 14 focused backend tests passed: exact code identity and training guide definitions.
- API, frontend and shared-library typechecks passed. Frontend production build and isolated API build passed. Existing Vite sourcemap/chunk-size warnings remain nonfatal.
- Authenticated PostgreSQL workflow passed all seven groups: authorization/CSRF/practice gates, transactional preparation, normal catalog/job serialization, identity matching, partial receipts, duplicate/concurrent submissions, cost conservation and count review.
- The CI-compatible disposable database wrapper passed locally. Linux verification is enabled for this branch; consult the associated Actions run for its separate result.

## Actual browser walkthrough

A signed-in owner completed the built application at a 390×844 desktop browser viewport, with a fresh isolated PostgreSQL database. This is responsive browser verification, not a physical Safari or camera result.

1. Prepared the fictional kit through the UI, starting with zero stock.
2. Matched `CW-PHONE-LVP-001`, received 50 boxes on the practice PO at $48 each into Receiving A, and confirmed the review.
3. Moved all 50 to Staging B.
4. Reserved 30 for `PRACTICE-PHONE-001` and confirmed 50 on hand / 30 reserved / 20 available.
5. Issued that reservation from Staging B; confirmed 20 remaining.
6. Returned 2 against the original issue; confirmed 22 remaining.
7. Submitted a 22-box count and, as owner, confirmed the zero-variance review. The record displayed Reconciled.
8. Reloaded the built app and verified the persistent results panel displayed 22 boxes and $1,344.00 net job material cost.

Independent authenticated readback confirmed one issue, one linked return and one reconciled count. **$1,056 remaining inventory + $1,344 net job material = $2,400 acquired.**

A separate padding fixture tested manufacturer-part lookup, direct receipt of 3 units at $20, truck dispatch of 1 unit and explicit arrival confirmation. Final totals were 2 at the warehouse + 1 at the truck = 3 units / $60, with no additional job consumption cost. The unknown-code path rejected `CW-PHONE-UNKNOWN` and disabled review. The contextual Page Guide opened with written captions.

## Findings corrected during verification

- The first kit used category/flooring/unit values outside the generated response schemas, causing catalog and job reads to fail. Corrected those values, validated inserted fixtures inside their creation transaction, and added normal catalog/job API regression checks. Retested using fresh databases without repairing records by hand.
- Lost-response recovery preserves the original request and idempotency key, including when a retry encounters a browser-storage failure. It survives same-tab reload and requires explicit retry.
- Added a persistent practice-results panel so the final quantity and job cost remain visible when changing tasks.

## Evidence and remaining acceptance

Local evidence is under `.cache/iphone-warehouse-20261203/` in Daniel's workspace; private database/user configuration files are deliberately excluded from Git. The repository contains the reproducible HTTP/SQL test and disposable-database CI wrapper. Shared checklist evidence was appended through revision **741**, retaining existing statuses, prior notes and both testers' access.

Local UI testing used a loopback proxy and a test-only Node Argon2 adapter. It does not establish trusted hosted HTTPS, native production authentication, hosting isolation, or physical iPhone camera behavior. Deep-link loading under this local `.cache` path was not used as hosted acceptance.

Before Daniel's phone rehearsal, deploy the candidate and its prerequisite release to a separate authenticated practice environment following `iphone-warehouse-mode.md`. Verify database/file/session isolation, trusted HTTPS, practice gates, disabled outbound providers/workers, the exact deployed revision, and owner login. Then run the six actions on the actual iPhone and record camera decoding, permission denial/manual fallback, cancellation, backgrounding, reconnect/retry and touch usability. No dedicated scanner or printer is required; display the sample barcode on a computer or use manual product selection.
