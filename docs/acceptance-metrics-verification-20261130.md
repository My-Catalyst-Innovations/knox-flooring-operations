# Acceptance metrics, date and portal fixes — November 30, 2026

Local candidate verification only. These results do not establish deployment or a passing production checklist case.

| Cases | Change | Verified locally | Remaining acceptance |
|---|---|---|---|
| NAV-11, TOD-05, JOB-11 | Calendar-only invoice/labor dates remain on the supplied date. Real timestamps use Eastern time. Labor entry defaults to Eastern today. | Invoice register component, stage formatter and winter/summer/DST date regressions. | Deployed UI and wider cross-device/date-boundary workflow. |
| BRF-01 | Count job-only delayed/damaged/missing material risks as well as delivery rows; deduplicate by active job. Candidate priorities and summary use consistent rules. | Real briefing route with mocked synthetic repository/provider boundary and a delayed job without any material row. | Deployed brief against current records; live AI is separate. |
| BRF-06 | Today and briefing share the active-job definition, excluding Completed/Invoiced/Paid/Cancelled. Briefing uses Eastern calendar date. | Active/invoiced fixture and November UTC-midnight route regression. | Deployed stage-change/rebuild/reload comparison. |
| FIN-08 | Overdue amounts, filters and display badges derive from due date and positive issued balance. Future-due manually Overdue records no longer appear past due. Recorded payment totals exclude manual deposit/credit and drafts/voids. Card scope explicitly remains all records. | Rendered invoice page reproduces $64 outstanding/$60 overdue/$0 recorded payments; changing a due date removes the row from overdue. Pure partial/refund math regression. | Actual payment/refund provider evidence; persisted deployed due-date retest. |
| RPT-05 | Upcoming starts come from confirmed bookings, including jobs without an estimated-start field. Count one next start per active job. Load failures do not show an empty success. | Component test with Dec 3 09:00–11:00 Eastern booking; missing estimated date; failure state. Date-window and duplicate-phase checks. | Deployed reports and full remaining financial/visual branches. |
| PRO-10, JOB-14 | Draft-only invoices cannot label a job paid. A zero balance established by credits is described as no outstanding balance. Job payment summary uses recorded payment fields, not invoiced minus balance. | Draft, issued, credited and fully paid summary tests. | Deployed accepted-quote conversion and customer/internal portal checks; unrelated site preservation remains separate. |

Commands (run from the named package directory using existing installed binaries):

```text
# artifacts/knox-flooring — 12 tests passed, 5 files
node node_modules/vitest/vitest.mjs run --config vitest.config.ts src/lib/acceptance-metrics.test.ts src/lib/reporting.test.ts src/components/dashboard/OpenInvoicesTracker.test.tsx src/pages/invoices.acceptance.test.tsx src/components/dashboard/DashboardCharts.acceptance.test.tsx

# artifacts/api-server — 1 test passed, 1 file
node node_modules/vitest/vitest.mjs run src/routes/ai-operations.test.ts
```

The route test opens only a temporary loopback server, uses synthetic records, disables real OpenAI, and does not connect to a business database. The first sandboxed route run failed with loopback EACCES; the same isolated test passed when permitted to bind locally. Typechecking initially encountered the checkout's stale built database declarations and missing current dependencies (@zxing/browser, stripe); a complete dependency/library rebuild is needed for release verification.
