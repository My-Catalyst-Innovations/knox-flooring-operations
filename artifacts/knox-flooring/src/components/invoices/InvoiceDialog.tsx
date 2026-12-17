import { useEffect, useRef, useState } from "react";
import { useUnsavedForm } from "@/hooks/use-unsaved-changes";
import { businessDate } from "@/lib/reporting";
import { useStore } from "@/hooks/use-store";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Plus, Trash2 } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { invoiceSubtotal } from "@workspace/domain";
import { fmtMoney } from "@/lib/costing";
import { invoiceBalance } from "@/lib/invoices";
import { isDefinitiveInvoiceRejection } from "@/lib/active-job-import";
import type {
  Invoice,
  InvoiceLineItem,
  InvoiceLineCategory,
  InvoiceStatus,
  Job,
} from "@/lib/types";

const CATEGORIES: InvoiceLineCategory[] = ["Labor", "Materials", "Add-on"];
const STATUSES: InvoiceStatus[] = ["Draft", "Sent", "Overdue", "Voided"];

function uid() {
  return Math.random().toString(36).slice(2, 10);
}

function todayISO() {
  return businessDate();
}

function addDaysISO(days: number) {
  const d = new Date(`${businessDate()}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function defaultLineItems(job: Job): InvoiceLineItem[] {
  if (job.migrationCutover || job.estRevenue === null) return [];
  return [{ id: uid(), description: `${job.flooringType} installation — contract amount`, category: "Labor", quantity: 1, unitPrice: job.estRevenue }];
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Existing invoice to edit; omit for create mode */
  invoice?: Invoice | null;
  /** Pre-selected job (locks job picker) for create-from-job flows */
  presetJobId?: string;
  /** Customer-scoped choices; an empty list must not silently show other customers. */
  customerJobIds?: string[];
  contextLabel?: string;
  contextLoading?: boolean;
  contextKey?: string;
}

export function InvoiceDialog({
  open,
  onOpenChange,
  invoice: incomingInvoice,
  presetJobId,
  customerJobIds,
  contextLabel,
  contextLoading = false,
  contextKey = "",
}: Props) {
  const { jobs, queryState, addInvoice, updateInvoice } = useStore();
  const { toast } = useToast();
  const [openedInvoice, setOpenedInvoice] = useState<Invoice | null>(incomingInvoice ?? null);
  const invoice = openedInvoice?.id === incomingInvoice?.id ? openedInvoice : incomingInvoice;
  const isEdit = Boolean(invoice);
  const choices = !isEdit && customerJobIds ? jobs.filter(job => customerJobIds.includes(job.id)) : jobs;
  const initialized = useRef<string | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);

  const [jobId, setJobId] = useState("");
  const [status, setStatus] = useState<InvoiceStatus>("Draft");
  const [issueDate, setIssueDate] = useState(todayISO());
  const [dueDate, setDueDate] = useState(addDaysISO(30));
  const [notes, setNotes] = useState("");
  const [lineItems, setLineItems] = useState<InvoiceLineItem[]>([]);
  const [depositAmount, setDepositAmount] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [remainingConfirmed, setRemainingConfirmed] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const attempt = useRef<{ key: string; payload: Record<string, unknown> } | null>(null);
  const unsaved = useUnsavedForm(open, { jobId, status, issueDate, dueDate, notes, lineItems, depositAmount });
  const close = (nextOpen: boolean) => { if (saving || uncertain || (!nextOpen && !unsaved.confirmDiscard())) return; onOpenChange(nextOpen); };

  const initializeForm = (saved?: Invoice | null) => {
    const initialJobId = saved?.jobId ?? presetJobId ?? (customerJobIds?.length === 1 ? customerJobIds[0] : "");
    const job = jobs.find((item) => item.id === initialJobId);
    const initial = { jobId: initialJobId, status: saved?.status ?? "Draft" as InvoiceStatus, issueDate: saved ? saved.issueDate ?? "" : todayISO(), dueDate: saved ? saved.dueDate ?? "" : addDaysISO(30), notes: saved?.notes ?? "", lineItems: saved ? saved.lineItems.map((item) => ({ ...item })) : job ? defaultLineItems(job) : [], depositAmount: saved?.depositAmount ?? 0 };
    setOpenedInvoice(saved ? { ...saved, lineItems: saved.lineItems.map((item) => ({ ...item })) } : null);
    setJobId(initial.jobId); setStatus(initial.status); setIssueDate(initial.issueDate); setDueDate(initial.dueDate); setNotes(initial.notes); setLineItems(initial.lineItems); setDepositAmount(initial.depositAmount); setSaveError(""); setRemainingConfirmed(false); unsaved.reset(initial);
  };

  useEffect(() => {
    if (!open) { initialized.current = null; return; }
    if (contextLoading || queryState?.jobs.isLoading) return;
    const initializationKey = incomingInvoice?.id ?? `new:${presetJobId ?? ""}:${contextKey}`;
    if (initialized.current === initializationKey) return;
    initialized.current = initializationKey;
    initializeForm(incomingInvoice);
  }, [open, incomingInvoice?.id, presetJobId, contextKey, contextLoading, queryState?.jobs.isLoading]); // eslint-disable-line react-hooks/exhaustive-deps

  const selectedJob = jobs.find((j) => j.id === jobId);
  const imported = !!selectedJob?.migrationCutover;
  const billing = selectedJob?.migrationCutover?.billing;
  const importedEditable = !imported || (!invoice || invoice.status === "Draft" && !!invoice.invoiceFinancialFingerprint && invoice.paidAmount === 0 && invoice.depositAmount === 0 && invoice.refundedAmount === 0);
  const billingAvailable = !imported || !!billing?.current && billing.remainingCents !== null;
  const calculatedSubtotal = invoiceSubtotal(lineItems);
  const settledTermsLocked = (invoice?.creditedAmount ?? 0) > 0 || (invoice?.refundedAmount ?? 0) > 0;
  const originalTermsUnchanged = !!invoice && status === invoice.status && issueDate === (invoice.issueDate ?? "") && dueDate === (invoice.dueDate ?? "") && depositAmount === (invoice.depositAmount ?? 0) && JSON.stringify(lineItems) === JSON.stringify(invoice.lineItems);
  const notesOnly = !!invoice && originalTermsUnchanged;
  const subtotal = originalTermsUnchanged ? invoice?.subtotal ?? calculatedSubtotal : calculatedSubtotal;
  const calculatedTotal = Math.max(0, Math.max(0, subtotal - (invoice?.discountAmount ?? 0)) + (invoice?.taxAmount ?? 0));
  const total = originalTermsUnchanged ? invoice?.total ?? calculatedTotal : calculatedTotal;
  const balance = invoiceBalance({ total, depositAmount, paidAmount: invoice?.paidAmount, creditedAmount: invoice?.creditedAmount, status, ...(originalTermsUnchanged ? { balanceAmount: invoice?.balanceAmount } : {}) });

  const handleJobChange = (value: string) => {
    setJobId(value);
    setRemainingConfirmed(false);
    if (!isEdit) {
      const job = jobs.find((j) => j.id === value);
      if (job) setLineItems(defaultLineItems(job));
      if (job?.migrationCutover) { setStatus("Draft"); setDepositAmount(0); }
    }
  };

  const updateLine = (id: string, patch: Partial<InvoiceLineItem>) => {
    setLineItems((prev) =>
      prev.map((li) => (li.id === id ? { ...li, ...patch } : li)),
    );
  };

  const addLine = () => {
    setLineItems((prev) => [
      ...prev,
      { id: uid(), description: "", category: "Labor", quantity: 1, unitPrice: 0 },
    ]);
  };

  const removeLine = (id: string) => {
    setLineItems((prev) => prev.filter((li) => li.id !== id));
  };

  const handleSave = async () => {
    if (saving) return;
    setSaveError("");
    if (invoice && !invoice.editVersion) { setSaveError("Refresh the saved invoice before saving. Its current version could not be verified; your draft is still here."); return; }
    if (!selectedJob) {
      setSaveError("Select a job.");
      return;
    }
    if (!notesOnly && imported && !uncertain && (!billingAvailable || !importedEditable || !remainingConfirmed || depositAmount !== 0 || status !== "Draft")) { setSaveError("Review current remaining billing permission and explicitly confirm unpaid remaining-work lines. Imported invoices start as Draft without legacy payment or deposit credits."); return; }
    const cleaned = lineItems.filter((li) => li.description.trim() !== "");
    if (!notesOnly && cleaned.length === 0) {
      setSaveError("Add at least one line item with a description.");
      return;
    }
    if (!notesOnly && cleaned.some((line) => !Number.isFinite(line.quantity) || line.quantity <= 0 || !Number.isFinite(line.unitPrice) || line.unitPrice < 0)) { setSaveError("Every line needs a positive quantity and a non-negative unit price."); return; }
    if (!notesOnly && (!issueDate || !dueDate || dueDate < issueDate)) { setSaveError("Choose an issue date and a due date on or after it."); return; }
    if (!notesOnly && (!Number.isFinite(depositAmount) || depositAmount < 0 || depositAmount > total)) { setSaveError("The deposit must be between zero and the invoice total."); return; }
    if (!notesOnly && imported && !uncertain && Math.round(total * 100) > billing!.remainingCents! + (invoice ? Math.round(invoice.total * 100) : 0)) { setSaveError("The gross invoice exceeds the reviewed remaining ceiling. Payments and deposits cannot reduce its consumption."); return; }
    setSaving(true);
    try {
      if (invoice) {
        await updateInvoice(invoice.id, notesOnly ? { expectedEditVersion: invoice.editVersion!, notes } : {
          expectedEditVersion: invoice.editVersion!,
          customerName: selectedJob.customerName,
          lineItems: cleaned,
          depositAmount,
          status,
          issueDate,
          dueDate,
          notes,
          ...(imported ? { expectedCutoverRevision: selectedJob.migrationCutover!.revision, expectedInvoiceFingerprint: invoice.invoiceFinancialFingerprint } : {}),
        });
        toast({ title: "Invoice updated" });
      } else {
        const payload = {
          jobId: selectedJob.id,
          jobNumber: selectedJob.jobNumber,
          customerName: selectedJob.customerName,
          lineItems: cleaned,
          depositAmount,
          status,
          issueDate,
          dueDate,
          notes,
          ...(imported ? { requestKey: attempt.current?.key ?? crypto.randomUUID(), expectedCutoverRevision: selectedJob.migrationCutover!.revision } : {}),
        };
        if (imported && !attempt.current) attempt.current = { key: payload.requestKey!, payload };
        await addInvoice((imported ? attempt.current!.payload : payload) as Parameters<typeof addInvoice>[0]);
        toast({ title: "Invoice created" });
      }
      attempt.current = null; setUncertain(false);
      onOpenChange(false);
    } catch (error) {
      if (imported && !invoice && attempt.current) {
        if (isDefinitiveInvoiceRejection(error)) { attempt.current = null; setUncertain(false); setRemainingConfirmed(false); setSaveError(`This request was rejected; no new invoice was saved by this attempt. ${error instanceof Error ? error.message : "Review the current billing permission."} Reload the job and invoices, correct the input, and review the remaining-work lines again.`); }
        else { setUncertain(true); setSaveError(error instanceof Error ? error.message : "The create result could not be confirmed."); }
      } else setSaveError(`${error instanceof Error ? error.message : "Could not save the invoice."}${invoice ? " Your draft has been kept. Refresh the saved invoice and review its current details before trying again." : " Your changes are still here."}`);
    } finally {
      setSaving(false);
    }
  };

  const refreshSavedInvoice = async () => {
    if (!invoice || saving || !unsaved.confirmDiscard()) return;
    setSaving(true);
    try {
      if (!queryState?.invoices?.refetch) throw new Error("Reload this page to retrieve the saved invoice. Your current draft has been kept.");
      const result = await queryState.invoices.refetch();
      if (result.isError) throw new Error("The saved invoice could not be refreshed. Your draft has been kept; try again when the connection is available.");
      const fresh = (result.data as Invoice[] | undefined)?.find((row) => row.id === invoice.id);
      if (!fresh?.editVersion) throw new Error("The current saved invoice version could not be verified. Your draft has been kept; try refreshing again.");
      initializeForm(fresh);
      toast({ title: "Saved invoice refreshed", description: "Review its current details before saving any changes." });
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "The saved invoice could not be refreshed. Your draft has been kept.");
    } finally {
      setSaving(false);
    }
  };
  if (open && !invoice && (contextLoading || queryState?.jobs.isLoading)) return <Dialog open onOpenChange={close}><DialogContent><DialogHeader><DialogTitle>New Invoice</DialogTitle><DialogDescription>Loading the selected customer or job…</DialogDescription></DialogHeader></DialogContent></Dialog>;

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent
        className="max-w-3xl max-h-[90vh] overflow-y-auto"
        onOpenAutoFocus={() => {
          const active = document.activeElement;
          if (active instanceof HTMLElement && active !== document.body && !active.closest('[role="dialog"]')) returnFocus.current = active;
        }}
        onCloseAutoFocus={(event) => {
          if (returnFocus.current?.isConnected) {
            event.preventDefault();
            returnFocus.current.focus();
            returnFocus.current = null;
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{isEdit ? "Edit Invoice" : "New Invoice"}</DialogTitle>
          <DialogDescription>Review the customer’s selling prices. Recorded payments are kept separately.</DialogDescription>
        </DialogHeader>
        {invoice?.accountingReviewWarning && <p role="alert" className="rounded-md border border-amber-500 p-3 text-sm break-words">{invoice.accountingReviewWarning}</p>}

        <fieldset disabled={saving || uncertain || !importedEditable || settledTermsLocked} className="min-w-0 space-y-4" onChange={(event) => { if (imported && !(event.target instanceof HTMLInputElement && event.target.name === "remaining-work-confirmation")) setRemainingConfirmed(false); }}>
          {imported && <div className="space-y-2 rounded border bg-muted/30 p-3 text-sm"><p>Imported job: enter only explicitly reviewed remaining work. No full-contract lines are prefilled. Full-job forecast and legacy unpaid invoices are separate.</p><p>Available gross ceiling: {fmtMoney(billing?.current && billing.remainingCents !== null ? billing.remainingCents / 100 : null)}. Drafts consume this ceiling; voids and refunds do not replenish it.</p>{!billingAvailable && <p role="alert">The owner must complete current billing cutover review on the job before creating or editing invoices.</p>}{!importedEditable && <p role="alert">This imported invoice is no longer an untouched Draft. Financial edits require review outside this form.</p>}<label className="flex gap-2"><input name="remaining-work-confirmation" type="checkbox" checked={remainingConfirmed} onChange={(event) => setRemainingConfirmed(event.target.checked)} />I reviewed these exact lines as remaining work after all legacy invoices, including unpaid invoices.</label></div>}
          {!isEdit && contextLabel && <p className="text-sm text-muted-foreground">For {contextLabel}. {customerJobIds?.length === 0 ? "Create a job for this customer before invoicing." : "Review the job and contract amount below."}</p>}
          {contextLoading && <p role="status">Loading the selected customer or job…</p>}
          <div className="grid sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <Label>Job</Label>
              <Select
                value={jobId}
                onValueChange={handleJobChange}
                disabled={isEdit || Boolean(presetJobId) || uncertain}
              >
                <SelectTrigger aria-label="Job">
                  <SelectValue placeholder="Select a job" />
                </SelectTrigger>
                <SelectContent>
                  {choices.map((j) => (
                    <SelectItem key={j.id} value={j.id}>
                      {j.jobNumber} — {j.customerName}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>Status</Label>
              <Select
                value={status}
                disabled={imported}
                onValueChange={(v: InvoiceStatus) => setStatus(v)}
              >
                <SelectTrigger aria-label="Status">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {[...new Set([...STATUSES, ...(invoice ? [invoice.status] : [])])].map((s) => (
                    <SelectItem key={s} value={s}>
                      {s}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="invoice-issue-date">Issue Date</Label>
              <Input
                id="invoice-issue-date"
                type="date"
                value={issueDate}
                onChange={(e) => setIssueDate(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="invoice-due-date">Due Date</Label>
              <Input
                id="invoice-due-date"
                type="date"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
              />
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <Label>Line Items</Label>
              <Button type="button" variant="outline" size="sm" onClick={addLine}>
                <Plus className="w-4 h-4 mr-1" /> Add Line
              </Button>
            </div>
            <div className="space-y-2">
              {lineItems.map((li) => (
                <div
                  key={li.id}
                  className="grid grid-cols-2 sm:grid-cols-12 gap-2 items-center rounded-md border p-3 sm:border-0 sm:p-0"
                >
                  <div className="col-span-2 space-y-1 sm:col-span-5"><Label htmlFor={`invoice-description-${li.id}`} className="text-xs">Description</Label><Input
                    id={`invoice-description-${li.id}`}
                    aria-label="Line description"
                    placeholder="Description"
                    value={li.description}
                    onChange={(e) =>
                      updateLine(li.id, { description: e.target.value })
                    }
                  />{li.sku && <p className="text-xs text-muted-foreground">SKU {li.sku}</p>}</div>
                  <div className="space-y-1 sm:col-span-3"><span className="text-xs font-medium">Category</span>
                    <Select
                      value={li.category}
                      onValueChange={(v: InvoiceLineCategory) =>
                        updateLine(li.id, { category: v })
                      }
                    >
                      <SelectTrigger aria-label="Line category">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {CATEGORIES.map((c) => (
                          <SelectItem key={c} value={c}>
                            {c}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1 sm:col-span-1"><Label htmlFor={`invoice-quantity-${li.id}`} className="text-xs">Qty</Label><Input
                    id={`invoice-quantity-${li.id}`}
                    aria-label="Quantity"
                    type="number"
                    min={0}
                    value={li.quantity}
                    onChange={(e) =>
                      updateLine(li.id, { quantity: Number(e.target.value) })
                    }
                  /></div>
                  <div className="space-y-1 sm:col-span-2"><Label htmlFor={`invoice-price-${li.id}`} className="text-xs">Unit price</Label><Input
                    id={`invoice-price-${li.id}`}
                    aria-label="Unit price"
                    type="number"
                    min={0}
                    step="any"
                    value={li.unitPrice}
                    onChange={(e) =>
                      updateLine(li.id, { unitPrice: Number(e.target.value) })
                    }
                  /></div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="col-span-1"
                    aria-label="Remove line item"
                    onClick={() => removeLine(li.id)}
                  >
                    <Trash2 className="w-4 h-4 text-muted-foreground" />
                  </Button>
                </div>
              ))}
              {lineItems.length === 0 && (
                <p className="text-sm text-muted-foreground py-2">
                  No line items yet.
                </p>
              )}
            </div>
            <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pt-2 border-t">
              <div className="space-y-1.5 max-w-[220px]">
                <Label htmlFor="invoice-deposit">Deposit ($)</Label>
                <Input
                  id="invoice-deposit"
                  disabled={imported}
                  type="number"
                  min={0}
                  step="0.01"
                  value={depositAmount}
                  onChange={(e) =>
                    setDepositAmount(Math.max(0, Number(e.target.value) || 0))
                  }
                />
                <p className="text-xs text-muted-foreground">
                  Recorded deposit applied against the total. Customer credits are shown separately.
                </p>
              </div>
              <div className="text-right space-y-1">
                {invoice && (invoice.taxAmount > 0 || invoice.discountAmount > 0) && <>
                  <div className="flex justify-between gap-8 text-sm"><span className="text-muted-foreground">Subtotal</span><span>${subtotal.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span></div>
                  {invoice.discountAmount > 0 && <div className="flex justify-between gap-8 text-sm"><span className="text-muted-foreground">Recorded discount</span><span>−${invoice.discountAmount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span></div>}
                  {invoice.taxAmount > 0 && <div className="flex justify-between gap-8 text-sm"><span className="text-muted-foreground">Recorded tax</span><span>${invoice.taxAmount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span></div>}
                </>}
                <div className="flex justify-between gap-8 text-sm">
                  <span className="text-muted-foreground">Total</span>
                  <span className="font-medium">
                    ${total.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </span>
                </div>
                {depositAmount > 0 && (
                  <div className="flex justify-between gap-8 text-sm">
                    <span className="text-muted-foreground">Deposit applied</span>
                    <span className="font-medium text-green-600">
                      −${depositAmount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </span>
                  </div>
                )}
                {(invoice?.paidAmount || 0) > 0 && <div className="flex justify-between gap-8 text-sm"><span className="text-muted-foreground">Recorded cash payments</span><span>−${invoice!.paidAmount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span></div>}
                {(invoice?.creditedAmount ?? 0) > 0 && <div className="flex justify-between gap-8 text-sm"><span className="text-muted-foreground">Recorded customer credits</span><span>−${invoice!.creditedAmount!.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span></div>}
                {(invoice?.refundedAmount ?? 0) > 0 && <div className="flex justify-between gap-8 text-sm"><span className="text-muted-foreground">Recorded cash refunds</span><span>${invoice!.refundedAmount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span></div>}
                <div className="flex justify-between gap-8 items-baseline border-t pt-1">
                  <span className="text-xs text-muted-foreground uppercase tracking-wide">
                    Balance Due
                  </span>
                  <span className="text-2xl font-bold">
                    ${balance.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </span>
                </div>
              </div>
            </div>
          </div>

        </fieldset>
        {(invoice?.paidAmount ?? 0) > 0 && <dl aria-label="Recorded payment details" className="grid min-w-0 grid-cols-1 gap-2 text-sm sm:grid-cols-2">
          <div className="min-w-0"><dt className="text-muted-foreground">Recorded payment date</dt><dd>{invoice?.paidAt?.slice(0, 10) || "Not available"}</dd></div>
          <div className="min-w-0"><dt className="text-muted-foreground">Payment reference</dt><dd className="break-words">{invoice?.paymentReference || "Not available"}</dd></div>
        </dl>}

        {settledTermsLocked && <p role="status" className="text-sm text-muted-foreground">Customer credits or cash refunds are recorded. Invoice terms are read-only; you can still update notes.</p>}
          <div className="space-y-1.5">
            <Label htmlFor="invoice-notes">Notes</Label>
            <Textarea
              id="invoice-notes"
              disabled={saving || uncertain}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Payment terms, thank-you note, etc."
              rows={2}
            />
          </div>

        {invoice && !invoice.editVersion && <p role="status" className="text-sm text-destructive">Refresh the saved invoice before saving. Its current version is required to protect changes made by another person.</p>}
        {invoice && <Button type="button" variant="outline" disabled={saving || uncertain} onClick={() => void refreshSavedInvoice()}>Refresh saved invoice</Button>}
        {saveError && <p role="alert" className="text-sm text-destructive">{saveError}</p>}
        {uncertain && <p role="alert">The create result is uncertain. Inputs are frozen; retry this exact request to recover the same draft. Do not create another invoice or assume delivery failed.</p>}
        {imported && <Button type="button" variant="outline" disabled={saving} onClick={async () => { setSaving(true); try { await Promise.all([queryState?.jobs.refetch(), queryState?.invoices.refetch()]); setRemainingConfirmed(false); } catch { setSaveError("Current records could not load. Keep this saved request and retry the refresh."); } finally { setSaving(false); } }}>Reload job and saved invoices</Button>}
        <DialogFooter>
          <Button variant="outline" disabled={saving || uncertain} onClick={() => close(false)}>
            Cancel
          </Button>
          <Button onClick={handleSave} disabled={saving || !!invoice && !invoice.editVersion || !uncertain && !notesOnly && (!importedEditable || imported && (!remainingConfirmed || !billingAvailable))}>
            {saving ? "Saving…" : uncertain ? "Retry exact invoice request" : isEdit ? "Save Changes" : "Create Invoice"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
