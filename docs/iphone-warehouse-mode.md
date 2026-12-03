# iPhone Warehouse Mode

Warehouse Mode adds a phone-oriented interface at `/inventory/phone` for Receive, Move, Reserve, Issue, Return, and Count. It uses the existing authenticated inventory APIs, PostgreSQL movement ledger, receipt-cost allocation, reservations, and count approvals. It does not create a separate inventory database or require a dedicated scanner or label printer.

This document describes the implementation and its acceptance procedure. It does not certify a hosted deployment or a successful physical iPhone camera test. Record the final release commit, test results, deployed revision, and device observations separately.

## Release dependency

The feature branch is `codex/iphone-warehouse-mode`, based on `2edf26ac24a407b4cf695be4d7af16ac58d0ab97` from [PR #16](https://github.com/My-Catalyst-Innovations/knox-flooring-operations/pull/16). That base targets `codex/works-receipt-bill-coverage-20261123`; it is not an assertion that the changes exist on the repository's default branch or in the running service.

This feature adds **no database migration**. It depends on the existing base schema, including migration `0032_reviewed_opening_cost.sql`. Verify the target's migration ledger with the normal migration checker. Do not copy only the phone page into an older deployment, force schema synchronization, or use sample-data resets to convert a real company into a practice environment.

The application hosting notes identify Azure App Service and private Blob storage. Follow the currently authorized hosting process after verifying its actual resource and running release. The private testing checklist is a separate Sites application; updating that checklist does not deploy Catalyst Works.

## Access and operating boundaries

- Owner and Operations can use Warehouse Mode. Existing server authorization and company database selection still apply.
- Only an actual Owner can prepare the fictional practice kit. Persona preview does not grant this permission.
- Count submission records an observation. An actual Owner must reconcile or dismiss it before a variance changes stock.
- Internet connectivity is required. There is no offline inventory queue and no automatic replay when connectivity returns.
- A scan identifies a product. The user must select the action, quantity, location, and any required job, then review and confirm the transaction.
- A known code matches exactly against internal SKU, approved supplier SKU, or manufacturer part number. Leading zeroes remain significant. Unknown or ambiguous codes fail instead of choosing the first product.
- The first release generates Code 128 practice barcodes. It does not allocate GS1 identifiers or claim that fictional manufacturer codes are real manufacturer records.

Warehouse Mode can operate on ordinary reviewed inventory. Preparing practice data has a stricter boundary: it is permitted only in the isolated practice deployment described below. All practice transactions affect that practice workspace's real persisted inventory and reports; they are not browser-only simulations.

## Strict practice deployment configuration

`trainingPracticeAccess` is the server authority for whether the kit is available. Every condition must hold:

| Setting or condition | Required value |
| --- | --- |
| Workspace selection | Standalone practice deployment, with no configured client-company workspace selected |
| `PRACTICE_WORKSPACE_URL` | Valid HTTPS origin with a dotted hostname, root path, and no explicit port, credentials, query, or fragment |
| `APP_BASE_URL` | The same valid HTTPS origin |
| Request Host | Matches the practice hostname; preserve it through the reverse proxy |
| `DEMO_MODE` | `true` |
| `BACKGROUND_WORKERS_ENABLED` | `false` |
| `COMMS_DELIVERY_MODE` | `capture` |
| `DEMO_ACCESS_ENABLED` | Not `true`; normal authentication remains required |
| Business-provider configuration | Absent/empty for the provider names checked below |

The gate rejects any nonempty environment setting starting with `QUICKBOOKS_`, `OUTLOOK_`, `MICROSOFT_FILES_`, `GOOGLE_CALENDAR_`, `MEASURE_SQUARE_`, `TWILIO_`, `SIGNALWIRE_`, `RESEND_`, `AZURE_EMAIL_`, or `SMTP_`, and the connector settings `REPLIT_CONNECTORS_HOSTNAME`, `REPL_IDENTITY`, and `WEB_REPL_RENEWAL`. This includes provider configuration flags, not just passwords.

Configure a separate practice database, private file storage, sessions, secrets, and queues, and verify that separation before allowing access. The environment gate cannot itself prove that an operator supplied a separate database. Never enable these settings against Knoxville's real company database to make the practice button appear.

A production workspace returns an unavailable explanation and, when configured, a link to the practice origin. It must not silently create the kit in the production company. The practice URL must be reachable over trusted HTTPS from the actual iPhone before camera acceptance can begin.

## Fictional practice kit

The owner chooses **Prepare practice inventory**. Preparation is transactional and serialized with a database advisory lock. Concurrent or repeated preparation reopens the same kit; it does not reset or duplicate the saved transactions. An incomplete or colliding kit returns an error instead of repairing or overwriting unrelated records automatically.

The kit version is `phone-warehouse-v1`. It records origin metadata and one creation audit event. It creates no opening stock, supplier communication, or accounting export.

| Practice product | Internal SKU / barcode payload | Manufacturer part | Supplier code | Stock unit | Practice acquisition cost |
| --- | --- | --- | --- | --- | --- |
| PRACTICE · Harbor Oak LVP | `CW-PHONE-LVP-001` | `DEMO-LVP-001` | `DEMO-SUP-LVP-001` | box | $48 |
| PRACTICE · Quiet Step Padding | `CW-PHONE-PAD-001` | `DEMO-PAD-001` | `DEMO-SUP-PAD-001` | each | $20 |

Other records:

- Supplier: `Fictional Phone Practice Supply`.
- Warehouse: `PRACTICE · Phone warehouse`; bins `PRACTICE Receiving A` and `PRACTICE Staging B`.
- Truck: `PRACTICE · Phone truck`; bin `PRACTICE Truck bay`.
- Job: `PRACTICE-PHONE-001`, for `PRACTICE · Fictional phone customer`, with no external contact details.
- One Ordered purchase order for 50 LVP boxes at $48 each. Use its displayed generated PO number; do not assume a specific number.

Expand **Practice barcodes and test instructions** on a computer and scan the screen with the iPhone. With only one phone, choose the product by name or type the code and select **Find code**. A phone cannot point its rear camera at its own display. Neither method requires a printer.

For future real rolls/remnants, retain an individual physical identifier. A handwritten tag is sufficient for initial manual lookup. A generic product barcode or photograph does not establish a specific roll, dye lot, or remnant identity.

## Six-action acceptance walkthrough

Use a fresh, zero-stock practice kit for this sequence. If the kit has already been used, inspect its saved balances first; **Prepare practice inventory** does not rewind it. Do not repeat the 50-box receipt merely to restart a demonstration.

Use `CW-PHONE-LVP-001`, the practice warehouse, and `PRACTICE-PHONE-001` throughout. Each write requires **Review action** followed by **Confirm and save**. Check the saved balance after every step.

| Step | Phone action | Expected saved result |
| --- | --- | --- |
| 1. Receive | Choose **Purchase order delivery**, the kit PO and its LVP line, `PRACTICE Receiving A`, quantity **50**, and a fictional packing-slip reference. The order's cost is $48 per box. | 50 boxes on hand; $2,400 stock value; PO received; zero job material consumption cost. |
| 2. Move | Move **50** from `PRACTICE Receiving A` to `PRACTICE Staging B` within the same warehouse; enter a reason. | Receiving A = 0; Staging B = 50; company stock remains 50 and $2,400; job cost remains zero. |
| 3. Reserve | Reserve **30** for the practice job at the practice warehouse. | On hand = 50; reserved = 30; available = 20; job cost remains zero. |
| 4. Issue | Select the practice job, its **30-box reservation**, and Staging B. The reserved quantity is fixed for whole-reservation issuance. | On hand = 20; active reservation cleared; saved job material cost = **$1,440**. |
| 5. Return | Select the original job issue, return **2** to Staging B, and enter an unused-material reason. | On hand = **22**; stock value = **$1,056**; net job material cost = **$1,344**. Original issue remains linked to the return. |
| 6. Count | Select Staging B, **Start count**, enter **22**, review, and save. As actual Owner, open the pending count's **Review** and **Confirm count**. | Submission is Pending; zero-variance confirmation changes no quantity or cost. Final stock remains 22 and job cost $1,344. |

The conservation check is **$1,056 remaining stock + $1,344 net issued material = $2,400 acquired**. Catalog price or cost changes must not replace the saved receipt cost for this issue or return.

The Move action also supports warehouse-to-warehouse dispatch. A dispatched transfer remains in transit until **Receive transfer** is confirmed. This phone action currently receives the transfer into the destination warehouse's **Unbinned** stock, as shown in its review. Move it into a named destination bin afterward. Transfers do not create job consumption expenses. Test this separately from the six-step walkthrough so its location expectations remain clear.

Use **Stock receipt without a purchase order** only for a separately justified direct receipt. It is not an alternative way to receive the same already-recorded PO delivery.

## Error and recovery checks

1. Enter an unknown code, then an ambiguous-code fixture. Both must report a problem without choosing or moving stock. Scan the padding label and confirm that it identifies padding, not LVP. Re-select LVP before continuing.
2. Edit a product code after matching it. The old match must not authorize the unverified code. Use Find code or clear the edited input.
3. Attempt zero/negative quantities, over-reservation, a same-bin move, excessive return, and a return against the wrong job issue. Verify no partial stock or cost changes.
4. Simulate a lost save response in an isolated test. The UI must freeze the original review and retain the same request identity for explicit retry. Reloading the same browser tab should recover it without automatically posting. Do not clear browser storage while the outcome is unresolved.
5. If the server acknowledges a save but balances fail to reload, show the successful-save/refresh warning. Refresh the data; do not enter the transaction again.
6. Start a count, cause an intervening stock movement in a separate fixture, and submit the stale count. Recover with **Restart count with fresh balance**. Operations must not approve a count variance.
7. Disconnect the phone. Saving must be unavailable while offline, and reconnection must not silently post a queued transaction.

Recovery storage is per-user, per-origin session storage, retained within that browser tab. It is not a cross-device offline queue. A closed/cleared tab can lose this recovery context; unresolved outcomes require checking saved inventory history before attempting a new transaction.

## Verification and checklist evidence

Automated coverage is provided in:

- `src/lib/phone-warehouse.test.ts` and `src/pages/phone-warehouse.test.tsx` under the frontend: command construction, six actions, validation, deliberate confirmations, retry identity, storage recovery, scan state, and count recovery.
- `src/components/inventory/CameraScanButton.test.tsx`: camera lifecycle and error handling with a test decoder; this does not exercise an actual iPhone camera.
- `artifacts/api-server/src/lib/inventory-product-code.test.ts`: exact lookup and ambiguity handling.
- `artifacts/api-server/test-support/phone-warehouse-workflow.ts`: actual authenticated HTTP and PostgreSQL transactions against a newly created, loopback-only disposable test database. It rejects an unrelated database name or unsafe environment and blocks external fetches. Its sequence tests partial receipts, duplicates/concurrency, costs, count review, kit preservation, and permission/environment gates.

Run the frontend/backend typechecks and focused tests, build the reviewed candidate, and record the final command results with the exact source revision. The PostgreSQL workflow requires its isolated database and practice environment harness; never point it at an existing company database. Record any Windows test-only Argon2 build separately from native production authentication verification.

The existing shared checklist has a fixed manifest. Append evidence to existing related cases rather than inventing case IDs in a saved log:

| Evidence | Existing checklist cases |
| --- | --- |
| Product identities and locations | INV-08, INV-09, INV-10 |
| Bin movement | INV-11 |
| PO receiving | PUR-04; PUR-05 for partial-delivery coverage |
| Reserve, issue, return | WMS-01, WMS-03, WMS-04 |
| Mismatch, duplicate, quantity and ledger safety | WMS-05, WMS-06, WMS-07, WMS-14 |
| Warehouse transfers | WMS-09 |
| Count submission and actual-owner review | WMS-11, WMS-12 |
| Phone camera and manual fallback | INV-13 |

Keep old observations, run metadata, access settings, and other testers' work intact. Save with the current shared revision using merge semantics and verify each saved update. A passing local subtest does not establish all the expected results of its broader canonical case.

Physical iPhone acceptance remains separate: record model, iOS/browser, practice URL, deployed revision, camera permission, actual barcode decoding, cancellation/release of the camera, manual fallback, portrait layout, touch controls, and all six saved actions. Browser viewport emulation, mocked decoder tests, local API results, and a successful deployment alone do not prove those device behaviors. Printed-label/hardware cases INV-12 and ROL-08 are not passed by this printer-free workflow.

