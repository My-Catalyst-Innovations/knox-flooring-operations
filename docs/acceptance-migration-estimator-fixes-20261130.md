# Migration and estimator acceptance fixes — November 30, 2026

These changes are local to `codex/acceptance-fixes-20261130`, based on `d23a8bb`. They are not evidence of a deployed fix or a completed live acceptance retest.

| Case | Change | Regression evidence | Remaining acceptance |
| --- | --- | --- | --- |
| MIG-07 | Job-detail siblings use distinct component-specific keys, preserving their identity during imported-job refreshes. | Whole JobDetail render test with migration cutover present, 15 refreshed server revisions, exactly one room editor/Add Room/Save Scope, preserved unsaved scope and no duplicate-key warnings. | Reopen the existing imported live job after deployment; complete operational, forecast and billing reviews separately and test stale applications against the server. |
| MIG-08 | Order-level skips serialize only their ID, action and reason. Hidden unfinished child rows are excluded; required line actions for included orders remain strict. | UI submits mixed reviewed create plus invalid skipped order; API accepts canonical mixed payload and rejects an included line with missing action. Existing role, approval and retry tests pass. | Complete the saved live preview through review, approval, commit, replay and existing-order linkage, verifying only the five remaining boxes are ordered and no historical receipts or stock are created. |
| EST-10 | Applying catalog prices preserves the working estimate's custom target margin. The review names the retained margin and previews labor-rate changes or the retained override. | 17 boxes change from $48 to $50 while 40% margin remains: cost $1,534, quote $2,556.67, profit $1,022.67. Labor override is retained; converted estimates cannot reprice. | Repeat the price-review flow after deployment, reload the saved working draft and verify the original converted proposal remains unchanged. |

## Executed verification

- Frontend: `node node_modules/vitest/vitest.mjs run --config vitest.config.ts src/pages/open-po-imports.test.tsx src/pages/estimator.test.tsx src/pages/job-detail.render.test.tsx` from `artifacts/knox-flooring`: **17/17 passed**, three files.
- API: `node node_modules/vitest/vitest.mjs run src/routes/open-po-imports.test.ts` from `artifacts/api-server`: **8/8 passed**. This run needed loopback networking outside the restricted sandbox; the initial EACCES run was an environment failure.
- Frontend typecheck executed. These changed files have no reported errors. Full typecheck still requires the missing installed `@zxing/browser` dependency and completion of other concurrent edits; it is not recorded as passed here.

No database migration, shared-results status change, commit, push or deployment was performed by this workstream. Existing failed statuses should remain until their deployed acceptance branches are verified.
