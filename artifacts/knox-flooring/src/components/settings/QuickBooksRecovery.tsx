import { useState } from "react";
import { Button } from "@/components/ui/button";

export type RetryPolicy = {
  mode: "held" | "scheduled" | "reconcile" | "corrected_validation";
  available: boolean;
  message: string;
};

export function QuickBooksRetryControls({ policy, nextAttemptAt, disabled, onRetry }: {
  policy?: RetryPolicy;
  nextAttemptAt?: string | null;
  disabled: boolean;
  onRetry: (confirmCorrection: boolean) => Promise<unknown>;
}) {
  const [corrected, setCorrected] = useState(false);
  if (!policy) return <p className="text-sm text-muted-foreground">No safe retry is established. Refresh these exceptions and review the original accounting record.</p>;
  const correction = policy.mode === "corrected_validation";
  return <div className="space-y-2 text-sm">
    <p role="status">{policy.message}</p>
    {policy.mode === "scheduled" && nextAttemptAt && <p>Next attempt: <time dateTime={nextAttemptAt}>{new Date(nextAttemptAt).toLocaleString()}</time></p>}
    {correction && <label className="flex items-start gap-2">
      <input type="checkbox" checked={corrected} disabled={disabled} onChange={event => setCorrected(event.target.checked)} />
      I corrected the reported issue in the intended accounting source.
    </label>}
    {policy.mode !== "held" && <Button size="sm" variant="outline" disabled={disabled || !policy.available || (correction && !corrected)} onClick={() => { setCorrected(false); void onRetry(correction); }}>
      {policy.mode === "reconcile" ? "Reconcile original export" : correction ? "Retry corrected export" : "Retry when due"}
    </Button>}
  </div>;
}

export type QuickBooksConflict = {
  id: string;
  entityType: string;
  localId: string;
  quickbooksId: string;
  localSnapshot: Record<string, unknown>;
  quickbooksSnapshot: Record<string, unknown>;
  status: string;
  version: string;
  createdAt: string;
  resolution?: string | null;
};
export type ConflictReviewChoice = "keep_knox" | "accept_quickbooks";

function value(value: unknown) {
  return typeof value === "string" || typeof value === "number" ? String(value) : "—";
}

export function QuickBooksConflictReview({ conflict, disabled, onResolve }: {
  conflict: QuickBooksConflict;
  disabled: boolean;
  onResolve: (resolution: ConflictReviewChoice, version: string) => Promise<unknown>;
}) {
  const [choice, setChoice] = useState<ConflictReviewChoice | "">("");
  const [reviewed, setReviewed] = useState(false);
  const local = conflict.localSnapshot;
  const { _worksConflictScope: scope, ...provider } = conflict.quickbooksSnapshot;
  const company = scope && typeof scope === "object" ? scope as Record<string, unknown> : undefined;
  const providerBase = company?.environment === "sandbox" ? "https://sandbox.qbo.intuit.com" : company?.environment === "production" ? "https://qbo.intuit.com" : undefined;
  const providerUrl = providerBase && /^\d{1,30}$/.test(conflict.quickbooksId) ? `${providerBase}/app/invoice?txnId=${conflict.quickbooksId}` : undefined;
  const rows: [string, unknown, unknown][] = [
    ["Invoice number", local.invoiceNumber, provider.DocNumber],
    ["Invoice date", local.issueDate, provider.TxnDate],
    ["Due date", local.dueDate, provider.DueDate],
    ["Total", local.total, provider.TotalAmt],
    ["Balance", local.balanceAmount, provider.Balance],
  ];
  const open = conflict.status === "open" && conflict.entityType === "invoice";
  return <div className="space-y-3 rounded-lg border p-3 text-sm">
    <div>
      <p className="font-medium">{value(local.invoiceNumber)} · QuickBooks record {conflict.quickbooksId}</p>
      <p>{open ? "Accounting changes require review" : conflict.status === "resolved" ? "Review decision recorded; financial values remain held pending reconciliation" : conflict.status === "reconciled" ? "Exact existing-invoice reconciliation verified" : "Earlier source review retained"}</p>
    </div>
    <table className="w-full text-left">
      <thead><tr><th>Saved field</th><th>Works</th><th>QuickBooks</th></tr></thead>
      <tbody>{rows.map(([label, works, quickbooks]) => <tr key={String(label)}><th className="font-normal">{label}</th><td>{value(works)}</td><td>{value(quickbooks)}</td></tr>)}</tbody>
    </table>
    <details><summary className="cursor-pointer underline">Review retained source details</summary>
      <div className="grid gap-2 sm:grid-cols-2"><div><p>Works</p><pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all text-xs">{JSON.stringify(local, null, 2)}</pre></div><div><p>QuickBooks</p><pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all text-xs">{JSON.stringify(provider, null, 2)}</pre></div></div>
    </details>
    <div className="flex flex-wrap gap-3">
      <a className="underline" href="/invoices" target="_blank" rel="noopener noreferrer">Open Works invoices (new tab)</a>
      {typeof local.jobId === "string" && local.jobId && <a className="underline" href={`/jobs/${encodeURIComponent(local.jobId)}`} target="_blank" rel="noopener noreferrer">Open this job (new tab)</a>}
      {providerUrl && <a className="underline" href={providerUrl} target="_blank" rel="noopener noreferrer">Open original QuickBooks invoice (new tab)</a>}
    </div>
    <p className="text-muted-foreground">Review invoice {value(local.invoiceNumber)} and original QuickBooks record {conflict.quickbooksId}{company ? ` in company ${value(company.realmId)}` : " in the intended connected company"}. A new accounting approval is separate from this review.</p>
    {open ? <fieldset disabled={disabled} className="space-y-2">
      <legend className="font-medium">Choose the source you intend to reconcile</legend>
      <label className="flex items-start gap-2"><input type="radio" name={`conflict-source-${conflict.id}`} checked={choice === "keep_knox"} onChange={() => { setChoice("keep_knox"); setReviewed(false); }} />Keep the reviewed Works source</label>
      <label className="flex items-start gap-2"><input type="radio" name={`conflict-source-${conflict.id}`} checked={choice === "accept_quickbooks"} onChange={() => { setChoice("accept_quickbooks"); setReviewed(false); }} />Use the reviewed QuickBooks source</label>
      <p>Saving records your review decision and preserves both original records. It does not change either accounting source, apply cash or credits, or approve a new export. Reconcile the intended invoice before requesting another approval.</p>
      <label className="flex items-start gap-2"><input type="checkbox" checked={reviewed} onChange={event => setReviewed(event.target.checked)} />I reviewed both saved sources and understand that accounting reconciliation remains a separate step.</label>
      <Button size="sm" disabled={!choice || !reviewed || disabled} onClick={() => { if (choice) void onResolve(choice, conflict.version); }}>Record reviewed decision</Button>
    </fieldset> : conflict.resolution && <p>Reviewed source: {conflict.resolution === "keep_knox" ? "Works" : "QuickBooks"}. The original accounting records are retained.{conflict.status === "resolved" && " Reconcile the intended source before preparing a new accounting approval."}</p>}
  </div>;
}
