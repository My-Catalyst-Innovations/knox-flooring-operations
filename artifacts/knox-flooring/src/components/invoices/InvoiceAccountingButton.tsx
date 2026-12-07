import { useEffect, useState } from "react";
import { Link } from "wouter";
import { useAuth } from "@/contexts/auth";
import { useOperation } from "@/lib/operations";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { QuickBooksInvoiceReview } from "@/components/settings/QuickBooksInvoiceReview";

export type InvoiceAccountingState = {
  invoiceNumber: string; customerName: string; enabled: boolean; connected: boolean;
  company: string | null; environment: string | null; realmId: string | null;
  providerUrl: string | null; lastSyncedAt: string | null;
  paymentReview?: string | null;
  payment?: { paidAmount: number; balanceAmount: number; paidAt: string | null; reference: string | null } | null;
  queue: Array<{ id: string; status: string; action: string; lastError: string | null; warnings: string[]; updatedAt: string }>;
};

const paymentMoney = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

function AccountingPanel({ invoiceId }: { invoiceId: string }) {
  const query = useOperation<InvoiceAccountingState>(`/quickbooks/invoices/${encodeURIComponent(invoiceId)}/accounting`, ["owner"]);
  const pending = query.data?.queue.some(row => ["approved", "processing", "retry"].includes(row.status));
  useEffect(() => {
    if (!pending) return;
    const interval = window.setInterval(() => void query.refetch(), 5000);
    return () => window.clearInterval(interval);
  }, [pending, query.refetch]);
  if (query.isLoading) return <p role="status">Loading saved accounting status…</p>;
  if (query.isError || !query.data) return <div><p role="alert">{query.error instanceof Error ? query.error.message : "Accounting status is unavailable."}</p><Button variant="outline" onClick={() => void query.refetch()}>Retry loading</Button></div>;
  const state = query.data;
  return <div className="space-y-4">
    <p className="font-medium">{state.invoiceNumber} · {state.customerName}</p>
    <p>{state.connected ? `${state.company} · ${state.environment === "sandbox" ? "Intuit sandbox — test accounting" : "QuickBooks production company"}` : "QuickBooks is disconnected. No export will run."}</p>
    {!state.enabled && <p className="text-sm text-muted-foreground">Owner accounting review must be enabled for the connected company. <Link className="underline" href="/settings">Open QuickBooks settings</Link> to check connection and readiness.</p>}
    {state.providerUrl && <p><a className="text-primary underline" href={state.providerUrl} target="_blank" rel="noopener noreferrer">Open invoice in QuickBooks {state.environment === "sandbox" ? "sandbox" : "Online"}</a>{state.lastSyncedAt && <span className="block text-xs text-muted-foreground">Last synchronized {new Date(state.lastSyncedAt).toLocaleString()}</span>}</p>}
    {state.paymentReview && <p role="alert" className="text-sm text-destructive">{state.paymentReview}</p>}
    {state.payment && <dl aria-label="Recorded payment and balance" className="grid grid-cols-2 gap-3 rounded-lg border p-3 text-sm">
      <div><dt>Payment recorded</dt><dd>{paymentMoney.format(state.payment.paidAmount)}</dd></div>
      <div><dt>Balance due</dt><dd>{paymentMoney.format(state.payment.balanceAmount)}</dd></div>
      {state.payment.paidAmount > 0 && <>
        <div><dt>Payment date</dt><dd>{state.payment.paidAt?.slice(0, 10) ?? "Unavailable"}</dd></div>
        <div><dt>Payment reference</dt><dd className="break-words">{state.payment.reference ?? "Unavailable"}</dd></div>
      </>}
    </dl>}
    {state.queue.length === 0 && <p>No accounting request is saved for this invoice. Save the invoice before reviewing its export.</p>}
    {state.queue.map(row => <section key={row.id} className="space-y-2 rounded-lg border p-3">
      <p className="font-medium capitalize">{row.action} invoice · {row.status.replaceAll("_", " ")}</p>
      {["approved", "processing", "retry"].includes(row.status) && <p role="status" className="text-sm">Approved accounting request is awaiting processing. Status refreshes automatically.</p>}
      {row.lastError && <p role="alert" className="text-sm text-destructive">{row.lastError}</p>}
      {row.warnings.map(warning => <p key={warning} className="text-sm text-amber-700">{warning}</p>)}
      {state.enabled && ["pending_approval", "failed"].includes(row.status) && ["create", "update", "upsert"].includes(row.action) && <QuickBooksInvoiceReview jobId={row.id} onApproved={async () => { await query.refetch(); }} />}
    </section>)}
    <Button variant="outline" onClick={() => void query.refetch()}>Refresh accounting status</Button>
  </div>;
}

export function InvoiceAccountingButton({ invoiceId, invoiceNumber }: { invoiceId: string; invoiceNumber: string }) {
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  if (!user || user.role !== "owner" || user.previewRole) return null;
  return <>
    <Button size="sm" variant="outline" aria-label={`QuickBooks accounting for ${invoiceNumber}`} onClick={() => setOpen(true)}>QuickBooks</Button>
    <Dialog open={open} onOpenChange={setOpen}><DialogContent className="max-w-3xl max-h-[90vh] overflow-y-auto"><DialogHeader><DialogTitle>Invoice accounting review</DialogTitle><DialogDescription>Review the saved invoice, destination, and accounting lines before approving. Opening this view does not export anything.</DialogDescription></DialogHeader>{open && <AccountingPanel invoiceId={invoiceId} />}</DialogContent></Dialog>
  </>;
}
