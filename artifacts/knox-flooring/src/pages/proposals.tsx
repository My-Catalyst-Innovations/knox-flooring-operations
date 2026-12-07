import { DepositEditor, type DepositEditState } from "@/components/proposals/DepositEditor";
import { openProposalPrint } from "@/components/proposals/proposal-print";
import { DataBoundary } from "@/components/layout/DataBoundary";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { useCommunications, useStore } from "@/hooks/use-store";
import { useAuth } from "@/contexts/auth";
import { useToast } from "@/hooks/use-toast";
import { useUnsavedChanges } from "@/hooks/use-unsaved-changes";
import { Card, CardContent, CardHeader, CardTitle, CardFooter } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SelectOrOther } from "@/components/ui/select-or-other";
import { PAYMENT_TERMS } from "@/lib/options";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Download,
  Check,
  Eye,
  MapPin,
  Clock,
  ShieldCheck,
  ListChecks,
  XCircle,
  FileText,
  Send,
  MessageSquare,
  Link as LinkIcon,
  Copy,
  PenLine,
  ArrowRightCircle,
  Wallet,
  Package,
  Plus,
  Trash2,
  Briefcase,
  ExternalLink,
  User,
} from "lucide-react";
import { Proposal, ProposalStatus, DepositType, ProposalLineItem } from "@/lib/types";
import { useUrlState, useQueryControls } from "@/hooks/use-url-state";
import { FilterSummary } from "@/components/layout/FilterSummary";
import { CompanyBrand } from "@/components/layout/Brand";
import { CommunicationsHistory, EmailComposeDialog, SmsComposeDialog } from "@/components/communications";

const STATUS_FLOW: ProposalStatus[] = ["Draft", "Sent", "Viewed", "Accepted"];

function statusVariant(status: ProposalStatus) {
  switch (status) {
    case "Accepted":
      return "secondary" as const;
    case "Declined":
      return "destructive" as const;
    case "Sent":
    case "Viewed":
      return "default" as const;
    default:
      return "outline" as const;
  }
}

function depositAmount(p: Pick<Proposal, "depositType" | "depositValue" | "estimatedPrice">) {
  if (p.depositType === "percent") {
    return Math.round(p.estimatedPrice * p.depositValue) / 100;
  }
  if (p.depositType === "amount") {
    return p.depositValue;
  }
  return 0;
}

function lineItemsTotal(items: ProposalLineItem[]): number {
  return items.reduce((sum, li) => sum + (li.lineTotal ?? (li.quantity || 0) * (li.unitPrice || 0)), 0);
}

function formatDate(iso?: string) {
  if (!iso) return "—";
  return new Date(iso).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export default function Proposals() {
  const { user } = useAuth();
  const {
    queryState,
    proposals,
    jobs,
    products,
    salespeople,
    updateProposal,
    convertProposal,
    settings,
  } = useStore();
  const { toast } = useToast();
  const [, setLocation] = useLocation();

  const [selectedQuery, setSelectedQuery] = useUrlState<string>("proposal", "");
  const selectedId = selectedQuery || null;
  const [openedProposal, setOpenedProposal] = useState<Proposal | null>(null);
  const [lineDrafts, setLineDrafts] = useState<Record<string, string>>({});
  const [termsDraft, setTermsDraft] = useState<string | null>(null);
  const [editError, setEditError] = useState("");
  const [editBusy, setEditBusy] = useState(false);
  const editBusyRef = useRef(false);
  const [reloadEpoch, setReloadEpoch] = useState(0);
  const [addProductId, setAddProductId] = useState("");
  const [addQty, setAddQty] = useState("1");
  const otherDirty = Object.keys(lineDrafts).length > 0 || termsDraft !== null || Boolean(addProductId);
  const [depositEdit, setDepositEdit] = useState<DepositEditState & { proposalId: string | null }>({ proposalId: null, dirty: false, busy: false });
  const activeDepositEdit = depositEdit.proposalId === selectedId ? depositEdit : { dirty: false, busy: false };
  const depositEditRef = useRef<DepositEditState>(activeDepositEdit);
  depositEditRef.current = { dirty: activeDepositEdit.dirty || otherDirty, busy: activeDepositEdit.busy || editBusy };
  const canLeaveDeposit = useCallback(() => !depositEditRef.current.busy && (!depositEditRef.current.dirty || window.confirm("Discard your unsaved proposal changes?")), []);
  const confirmDepositDiscard = useUnsavedChanges(activeDepositEdit.dirty || activeDepositEdit.busy || otherDirty || editBusy, canLeaveDeposit);
  const onDepositEditStateChange = useCallback((state: DepositEditState) => {
    depositEditRef.current = { dirty: state.dirty || otherDirty, busy: state.busy || editBusy };
    setDepositEdit({ proposalId: selectedId, ...state });
  }, [selectedId, otherDirty, editBusy]);
  const setSelectedId = (id: string | null) => {
    if (id === selectedId || !confirmDepositDiscard()) return;
    // Clear the guard synchronously after confirmation so the query navigation
    // for this same close/switch cannot ask a second time.
    depositEditRef.current = { dirty: false, busy: false };
    setDepositEdit({ proposalId: id, dirty: false, busy: false });
    setLineDrafts({}); setTermsDraft(null); setAddProductId(""); setAddQty("1"); setEditError("");
    setSelectedQuery(id ?? "");
  };
  const [search, setSearch] = useUrlState<string>("q", "");
  const [status, setStatus] = useUrlState<string>("status", "All");
  const query = useQueryControls();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [converting, setConverting] = useState(false);
  const [quoteEmailOpen, setQuoteEmailOpen] = useState(false);
  const [smsQuoteId, setSmsQuoteId] = useState<string | null>(null);
  const latestProposal = proposals.find((p) => p.id === selectedId) ?? null;
  // A refetched list must not replace the version against which this editor's
  // line arrays and terms were composed. Only a successful save or explicit
  // reload advances the open editor's baseline.
  const selected = openedProposal?.id === selectedId ? openedProposal : latestProposal;
  useEffect(() => {
    if (!selectedId) setOpenedProposal(null);
    else if (openedProposal?.id !== selectedId && latestProposal) setOpenedProposal(latestProposal);
  }, [selectedId, latestProposal, openedProposal?.id]);

  const saveProposal = async (record: Proposal, patch: Partial<Proposal>) => {
    if (editBusyRef.current) throw new Error("Wait for the current proposal save to finish.");
    editBusyRef.current = true; setEditBusy(true); setEditError("");
    try {
      const saved = await updateProposal(record.id, { ...patch, revision: patch.revision ?? record.revision });
      if (record.id === selectedId) setOpenedProposal(saved ?? { ...record, ...patch, revision: (record.revision ?? 0) + 1 });
      return saved;
    } catch (cause) {
      setEditError(cause instanceof Error ? cause.message : "Proposal changes were not saved. Your draft is still here.");
      throw cause;
    } finally { editBusyRef.current = false; setEditBusy(false); }
  };
  const reloadProposal = async () => {
    if (!confirmDepositDiscard()) return;
    try {
      const result = await queryState.proposals.refetch();
      const current = result.data?.find(p => p.id === selectedId);
      if (!current) throw new Error("This proposal could not be reloaded. Your draft is still here.");
      setOpenedProposal(current as Proposal); setLineDrafts({}); setTermsDraft(null); setAddProductId(""); setAddQty("1");
      setEditError(""); setDepositEdit({ proposalId: selectedId, dirty: false, busy: false }); setReloadEpoch(epoch => epoch + 1);
    } catch (cause) { setEditError(cause instanceof Error ? cause.message : "Reload failed. Your draft is still here."); }
  };
  const quoteMessages = useCommunications(selected ? { customerKey: `quote:${selected.id}` } : {});
  const quoteReadyToShare = selected && ["Sent", "Viewed"].includes(selected.status) && Boolean(selected.shareToken);
  const selectedJob = selected && jobs.find((job) => job.id === (selected.convertedJobId ?? selected.jobId));
  const activeProducts = products.filter((p) => p.active);
  const filtered = proposals.filter((proposal) => (status === "All" || proposal.status === status) && [proposal.customerName, proposal.projectLocation, proposal.flooringType].some((value) => value.toLowerCase().includes(search.trim().toLowerCase())));

  const quoteLink = (token: string) =>
    `${window.location.origin}${import.meta.env.BASE_URL}q/${token}`;

  const copyLink = async (token: string) => {
    const url = quoteLink(token);
    try {
      await navigator.clipboard.writeText(url);
      toast({ title: "Quote link copied", description: url });
    } catch {
      toast({ title: "Copy failed", description: url, variant: "destructive" });
    }
  };

  const enableQuoteLink = async (p: Proposal) => {
    try {
    await saveProposal(p, { status: "Sent" });
    toast({
      title: "Customer link is ready",
      description: "Open the quote to email or copy the link.",
    });
    } catch (error) { toast({ title: "Status was not saved", description: error instanceof Error ? error.message : "Please try again.", variant: "destructive" }); }
  };

  const handleAddLineItem = async () => {
    if (!selected || !addProductId) return;
    const product = products.find((p) => p.id === addProductId);
    if (!product) return;
    const quantity = Number(addQty);
    if (!addQty.trim() || !Number.isFinite(quantity) || quantity <= 0) {
      setEditError("Enter a quantity greater than zero. No item was added."); return;
    }
    if (selected.lineItems.some((li) => li.productId === product.id)) {
      toast({ title: "Already added", description: `${product.name} is already on this quote.` });
      return;
    }
    const item: ProposalLineItem = {
      id: crypto.randomUUID(),
      productId: product.id,
      name: product.name,
      category: product.category,
      sku: product.sku,
      unit: product.unit,
      quantity,
      unitPrice: product.price,
    };
    try {
      await saveProposal(selected, { lineItems: [...selected.lineItems, item] });
      setAddProductId(""); setAddQty("1");
    } catch { /* The rejected selection and quantity remain available. */ }
  };

  const handleRemoveLineItem = async (itemId: string) => {
    if (!selected) return;
    try { await saveProposal(selected, {
      lineItems: selected.lineItems.filter((li) => li.id !== itemId),
    }); } catch { /* Show the conflict without deleting the open line. */ }
  };

  const handleUpdateQty = async (itemId: string, raw: string) => {
    if (!selected) return;
    const qty = Number(raw);
    if (!raw.trim() || !Number.isFinite(qty) || qty <= 0) { setEditError("Enter a quantity greater than zero. Your change has not been saved."); return; }
    if (selected.lineItems.find(item => item.id === itemId)?.quantity === qty) {
      setLineDrafts(drafts => { const next = { ...drafts }; delete next[itemId]; return next; }); return;
    }
    try { await saveProposal(selected, {
      lineItems: selected.lineItems.map((li) =>
        li.id === itemId ? { ...li, quantity: qty, ...(li.lineTotal === undefined ? {} : { lineTotal: Math.round(qty * li.unitPrice * 100) / 100 }) } : li,
      ),
    });
      setLineDrafts(drafts => { const next = { ...drafts }; delete next[itemId]; return next; });
    } catch { /* Preserve the exact unsaved quantity for conflict review. */ }
  };

  const handleSalesperson = async (value: string) => {
    if (!selected) return;
    try { await saveProposal(selected, {
      salespersonId: value === "unassigned" ? null : value,
    }); } catch { /* The server error and existing assignment remain visible. */ }
  };

  const handleConvert = async () => {
    if (!selected) return;
    if (selectedJob?.migrationCutover) { toast({ title: "Review remaining work on the imported job", description: "Create an explicit remaining-work draft from that job after billing cutover review. This conversion does not establish legacy balances." }); return; }
    setConverting(true);
    try {
      const job = await convertProposal(selected.id);
      toast({
        title: "Converted to job + invoice",
        description: `Job ${job.jobNumber} is ready for material and crew planning. A draft invoice carries the agreed price; payments remain unrecorded.`,
      });
      setConfirmOpen(false);
      setSelectedId(null);
      setLocation(`/jobs/${job.id}`);
    } catch (err) {
      toast({
        title: "Convert failed",
        description:
          err instanceof Error ? err.message : "This quote may already be a job.",
        variant: "destructive",
      });
    } finally {
      setConverting(false);
    }
  };

  const isLocked = (status: ProposalStatus) =>
    status === "Accepted" || status === "Declined" || status === "Expired";

  return (
    <DataBoundary query={queryState.proposals} name="proposals">
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 data-training-id="nav-proposals" className="text-3xl font-bold tracking-tight text-foreground">Proposals</h1>
          <p className="text-muted-foreground mt-1">
            Send signable quotes, track their status, and convert accepted ones into jobs.
          </p>
        </div>
        <Button asChild><Link href="/estimator"><Plus className="h-4 w-4" />New estimate</Link></Button>
      </div>
      <div className="flex flex-col gap-3 rounded-lg border bg-white p-4 sm:flex-row"><Input aria-label="Search proposals" placeholder="Search customer, location, flooring" value={search} onChange={(event) => setSearch(event.target.value)} className="sm:max-w-sm" /><Select value={status} onValueChange={setStatus}><SelectTrigger aria-label="Filter proposals by status" className="sm:w-48"><SelectValue /></SelectTrigger><SelectContent>{["All", "Draft", "Sent", "Viewed", "Accepted", "Declined", "Expired"].map((item) => <SelectItem key={item} value={item}>{item === "All" ? "All statuses" : item}</SelectItem>)}</SelectContent></Select></div>
      <FilterSummary count={filtered.length} noun="proposals" filters={[...(search ? [{ label: `Search: ${search}`, clear: () => setSearch("") }] : []), ...(status !== "All" ? [{ label: status, clear: () => setStatus("All") }] : [])]} onClear={() => query.update({ q: null, status: null })} />
      <div className="grid md:grid-cols-2 lg:grid-cols-3 gap-6">
        {filtered.map((proposal) => {
          const dep = depositAmount(proposal);
          return (
            <Card key={proposal.id} className="flex flex-col">
              <CardHeader className="pb-3">
                <div className="flex justify-between items-start">
                  <CardTitle className="text-lg">{proposal.customerName}</CardTitle>
                  <Badge variant={statusVariant(proposal.status)}>{proposal.status}</Badge>
                </div>
                <div className="text-sm text-muted-foreground flex items-center gap-1">
                  <MapPin className="w-3.5 h-3.5" /> {proposal.projectLocation}
                </div>
              </CardHeader>
              <CardContent className="flex-1 space-y-4">
                <div className="grid grid-cols-2 gap-2 text-sm">
                  <div>
                    <div className="text-muted-foreground">Total Value</div>
                    <div className="font-semibold text-base">
                      ${proposal.estimatedPrice.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </div>
                  </div>
                  <div>
                    <div className="text-muted-foreground">Deposit</div>
                    <div className="font-medium">
                      {dep > 0 ? `$${dep.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "None"}
                    </div>
                  </div>
                  <div className="col-span-2">
                    <div className="text-muted-foreground">Flooring</div>
                    <div className="font-medium">{proposal.flooringType}</div>
                  </div>
                  {proposal.lineItems.length > 0 && (
                    <div className="col-span-2 flex items-center gap-1 text-muted-foreground">
                      <Package className="w-3.5 h-3.5" />
                      {proposal.lineItems.length} material{proposal.lineItems.length === 1 ? "" : "s"} selected
                    </div>
                  )}
                </div>
                {proposal.convertedJobId && (
                  <Link
                    href={`/jobs/${proposal.convertedJobId}`}
                    className="flex items-center gap-1.5 text-sm font-medium text-primary hover:underline"
                  >
                    <Briefcase className="w-3.5 h-3.5" /> View linked job
                  </Link>
                )}
              </CardContent>
              <CardFooter className="pt-4 border-t flex gap-2">
                <Button className="flex-1" variant="outline" onClick={() => setSelectedId(proposal.id)}>
                  <Eye className="w-4 h-4 mr-2" /> Open proposal
                </Button>
                {proposal.status === "Draft" && (
                  <Button variant="outline" size="icon" title="Enable customer link" aria-label="Enable customer link" onClick={() => enableQuoteLink(proposal)}>
                    <Send className="w-4 h-4" />
                  </Button>
                )}
                {proposal.status !== "Draft" && proposal.shareToken && (
                  <Button
                    variant="outline"
                    size="icon"
                    title="Copy customer link"
                    onClick={() => copyLink(proposal.shareToken)}
                  >
                    <LinkIcon className="w-4 h-4" />
                  </Button>
                )}
              </CardFooter>
            </Card>
          );
        })}
        {filtered.length === 0 && (
          <div className="col-span-full py-12 text-center text-muted-foreground">
            {proposals.length ? "No proposals match these filters." : "No proposals yet. Start with a new estimate."}
          </div>
        )}
      </div>

      <Dialog open={!!selected} onOpenChange={(o) => !o && setSelectedId(null)}>
        <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto" aria-describedby={undefined} closeDisabled={activeDepositEdit.busy || editBusy}>
          {selected && (
            <>
              <DialogHeader>
                <DialogTitle className="sr-only">Quote for {selected.customerName}</DialogTitle>
              </DialogHeader>
              {(editError || latestProposal && (latestProposal.revision ?? 0) > (selected.revision ?? 0)) && <div className="rounded border border-amber-300 bg-amber-50 p-3 space-y-2">
                <p role="alert" className="text-sm text-amber-950">{editError || "This proposal changed elsewhere. Your open version and unsaved edits are kept. Reload and review the newer proposal before saving."}</p>
                <Button type="button" variant="outline" disabled={editBusy || activeDepositEdit.busy} onClick={reloadProposal}>Reload proposal</Button>
              </div>}

              {/* Letterhead */}
              <div className="flex items-start justify-between border-b pb-4">
                <div>
                  <CompanyBrand companyName={settings.companyName} companyLogoUrl={settings.companyLogoUrl} />
                  {settings.phone && <p className="text-sm text-muted-foreground">{settings.phone}</p>}
                </div>
                <Badge variant={statusVariant(selected.status)} className="text-sm">
                  {selected.status}
                </Badge>
              </div>

              {/* Status timeline */}
              <div className="py-4 border-b">
                <div className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
                  {selected.status === "Declined" ? (
                    <div className="flex items-center gap-2 text-destructive">
                      <XCircle className="w-4 h-4" /> Declined {formatDate(selected.declinedAt)}
                    </div>
                  ) : (
                    STATUS_FLOW.map((stage) => {
                      const reachedIdx = STATUS_FLOW.indexOf(selected.status);
                      const idx = STATUS_FLOW.indexOf(stage);
                      const done = reachedIdx >= idx && reachedIdx >= 0;
                      const at =
                        stage === "Sent"
                          ? selected.sentAt
                          : stage === "Viewed"
                            ? selected.viewedAt
                            : stage === "Accepted"
                              ? selected.acceptedAt
                              : selected.createdAt;
                      return (
                        <div
                          key={stage}
                          className={`flex items-center gap-1.5 ${done ? "text-foreground" : "text-muted-foreground/50"}`}
                        >
                          <span
                            className={`w-2 h-2 rounded-full ${done ? "bg-primary" : "bg-muted-foreground/30"}`}
                          />
                          <span className="font-medium">{stage}</span>
                          {done && stage !== "Draft" && (
                            <span className="text-xs text-muted-foreground">{formatDate(at)}</span>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              {/* Customer + project */}
              <div className="grid sm:grid-cols-2 gap-4 py-4 border-b">
                <div>
                  <div className="text-xs uppercase tracking-wide text-muted-foreground">Prepared For</div>
                  <div className="font-semibold text-foreground">{selected.customerName}</div>
                  <div className="text-sm text-muted-foreground flex items-center gap-1 mt-0.5">
                    <MapPin className="w-3.5 h-3.5" /> {selected.projectLocation}
                  </div>
                </div>
                <div className="sm:text-right">
                  <div className="text-xs uppercase tracking-wide text-muted-foreground">Total Investment</div>
                  <div className="text-2xl font-bold text-primary">
                    ${selected.estimatedPrice.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </div>
                  <div className="text-sm text-muted-foreground">
                    {selected.flooringType} · {selected.totalSqFt} sq ft
                  </div>
                </div>
              </div>

              {/* Converted banner */}
              {selected.convertedJobId && (
                <div className="flex items-center justify-between gap-3 rounded-md border border-primary/30 bg-primary/5 p-3 mt-4">
                  <div className="flex items-center gap-2 text-sm">
                    <Briefcase className="w-4 h-4 text-primary" />
                    <span>This quote has been converted to a job and a draft invoice.</span>
                  </div>
                  <Button size="sm" variant="outline" asChild>
                    <Link href={`/jobs/${selected.convertedJobId}`}>
                      <ExternalLink className="w-4 h-4 mr-1.5" /> View Job
                    </Link>
                  </Button>
                </div>
              )}

              {/* Deposit + terms editor */}
              <section className="py-4 border-b space-y-3">
                <h3 className="font-semibold flex items-center gap-2">
                  <Wallet className="w-4 h-4 text-primary" /> Deposit & Payment Terms
                </h3>
                <DepositEditor key={`${selected.id}:${reloadEpoch}`} proposal={selected} disabled={isLocked(selected.status) || editBusy} onSave={patch => saveProposal(selected, patch)} onEditStateChange={onDepositEditStateChange} />
                {activeDepositEdit.busy && <p role="status" className="text-sm text-muted-foreground">Saving deposit. Keep this proposal open until the save finishes.</p>}
                <div className="space-y-1">
                  <Label className="text-xs">Payment Terms</Label>
                  <SelectOrOther
                    value={termsDraft ?? selected.paymentTerms}
                    options={PAYMENT_TERMS}
                    placeholder="Select payment terms"
                    otherPlaceholder="Custom payment terms"
                    disabled={isLocked(selected.status) || editBusy || activeDepositEdit.busy}
                    onChange={setTermsDraft}
                  />
                  {termsDraft !== null && <Button type="button" disabled={editBusy || activeDepositEdit.busy} onClick={async () => {
                    try { await saveProposal(selected, { paymentTerms: termsDraft }); setTermsDraft(null); } catch { /* Retain rejected terms. */ }
                  }}>Save payment terms</Button>}
                </div>
              </section>

              {/* Scope of work */}
              <section className="py-4 border-b space-y-2">
                <h3 className="font-semibold flex items-center gap-2">
                  <FileText className="w-4 h-4 text-primary" /> Scope of Work
                </h3>
                <p className="text-sm text-muted-foreground">{selected.scopeOfWork}</p>
              </section>

              {/* Room list */}
              <section className="py-4 border-b space-y-2">
                <h3 className="font-semibold flex items-center gap-2">
                  <ListChecks className="w-4 h-4 text-primary" /> Rooms & Areas
                </h3>
                <div className="rounded-md border divide-y">
                  {selected.roomList.map((room) => (
                    <div key={room.id} className="flex justify-between px-3 py-2 text-sm">
                      <span className="text-foreground">{room.name}</span>
                      <span className="text-muted-foreground">
                        {room.length} × {room.width} ft · {Math.round(room.length * room.width)} sq ft
                      </span>
                    </div>
                  ))}
                </div>
              </section>

              {/* Materials from catalog */}
              <section className="py-4 border-b space-y-3">
                <h3 className="font-semibold flex items-center gap-2">
                  <Package className="w-4 h-4 text-primary" /> Quoted items
                </h3>
                {selected.lineItems.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    No catalog materials selected yet. Add products below — they carry into the job on conversion.
                  </p>
                ) : (
                  <div className="rounded-md border divide-y">
                    {selected.lineItems.map((li) => (
                      <div key={li.id} className="flex flex-wrap items-center gap-3 px-3 py-2 text-sm">
                        <div className="min-w-0 flex-1">
                          <div className="font-medium truncate">{li.name}</div>
                          <div className="text-xs text-muted-foreground">
                            {li.category}
                            {li.sku ? ` · ${li.sku}` : ""}{li.lineTotal === undefined ? ` · ${li.unitPrice.toFixed(2)}/${li.unit}` : " · Quoted line amount"}
                          </div>
                        </div>
                        {!selected.convertedJobId && !selected.estimateSnapshot && !isLocked(selected.status) ? (
                          <Input
                            type="number"
                            min={Number.MIN_VALUE}
                            step="any"
                            aria-label={`Quantity for ${li.name}`}
                            aria-invalid={lineDrafts[li.id] !== undefined && (!lineDrafts[li.id].trim() || !Number.isFinite(Number(lineDrafts[li.id])) || Number(lineDrafts[li.id]) <= 0)}
                            disabled={editBusy || activeDepositEdit.busy}
                            value={lineDrafts[li.id] ?? String(li.quantity)}
                            onChange={e => setLineDrafts(drafts => ({ ...drafts, [li.id]: e.target.value }))}
                            onBlur={(e) => { if (lineDrafts[li.id] !== undefined) void handleUpdateQty(li.id, e.target.value); }}
                            className="w-20 h-8"
                          />
                        ) : (
                          <span className="w-20 text-right">{li.quantity}</span>
                        )}
                        <span className="w-12 text-muted-foreground">{li.unit}</span>
                        <span className="w-24 text-right font-medium">
                          ${(li.lineTotal ?? li.quantity * li.unitPrice).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </span>
                        {!selected.convertedJobId && !selected.estimateSnapshot && !isLocked(selected.status) && (
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8 text-destructive shrink-0"
                            aria-label={`Remove ${li.name}`}
                            disabled={editBusy || activeDepositEdit.busy}
                            onClick={() => handleRemoveLineItem(li.id)}
                          >
                            <Trash2 className="w-4 h-4" />
                          </Button>
                        )}
                      </div>
                    ))}
                    <div className="flex justify-between px-3 py-2 text-sm font-semibold bg-muted/30">
                      <span>Items subtotal</span>
                      <span>
                        ${lineItemsTotal(selected.lineItems).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </span>
                    </div>
                  </div>
                )}

                {!selected.convertedJobId && !selected.estimateSnapshot && !isLocked(selected.status) && (
                  <div className="flex flex-wrap items-end gap-2">
                    <div className="flex-1 min-w-[180px] space-y-1">
                      <Label className="text-xs">Add from catalog</Label>
                      <Select value={addProductId} onValueChange={setAddProductId} disabled={editBusy || activeDepositEdit.busy}>
                        <SelectTrigger aria-label="Add from catalog">
                          <SelectValue placeholder="Select a product" />
                        </SelectTrigger>
                        <SelectContent>
                          {activeProducts.length === 0 && (
                            <div className="px-2 py-1.5 text-sm text-muted-foreground">No active products</div>
                          )}
                          {activeProducts.map((p) => (
                            <SelectItem key={p.id} value={p.id}>
                              {p.name} (${p.price.toFixed(2)}/{p.unit})
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="w-24 space-y-1">
                      <Label className="text-xs" htmlFor="proposals-field-1">Qty</Label>
                      <Input id="proposals-field-1"
                        type="number"
                        min={Number.MIN_VALUE}
                        step="any"
                        value={addQty}
                        disabled={editBusy || activeDepositEdit.busy}
                        onChange={(e) => setAddQty(e.target.value)}
                      />
                    </div>
                    <Button onClick={handleAddLineItem} disabled={!addProductId || editBusy || activeDepositEdit.busy}>
                      <Plus className="w-4 h-4 mr-1.5" /> Add
                    </Button>
                  </div>
                )}
              </section>

              {/* Salesperson */}
              <section className="py-4 border-b space-y-2">
                <h3 className="font-semibold flex items-center gap-2">
                  <User className="w-4 h-4 text-primary" /> Salesperson
                </h3>
                <Select
                  value={selected.salespersonId || "unassigned"}
                  onValueChange={handleSalesperson}
                  disabled={user?.role !== "owner" || !!selected.convertedJobId || isLocked(selected.status) || editBusy || activeDepositEdit.busy}
                >
                  <SelectTrigger className="sm:w-72">
                    <SelectValue placeholder="Unassigned" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="unassigned">Unassigned</SelectItem>
                    {salespeople
                      .filter((sp) => sp.active || sp.id === selected.salespersonId)
                      .map((sp) => (
                        <SelectItem key={sp.id} value={sp.id}>
                          {sp.name}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
                {user?.role !== "owner" && <p className="text-xs text-muted-foreground">An owner can change the salesperson assignment.</p>}
              </section>

              {/* Timeline + assumptions */}
              <div className="grid sm:grid-cols-2 gap-4 py-4 border-b">
                <section className="space-y-1">
                  <h3 className="font-semibold flex items-center gap-2">
                    <Clock className="w-4 h-4 text-primary" /> Expected Timeline
                  </h3>
                  <p className="text-sm text-muted-foreground">{selected.expectedTimeline}</p>
                </section>
                <section className="space-y-1">
                  <h3 className="font-semibold">Material Assumptions</h3>
                  <p className="text-sm text-muted-foreground">{selected.materialAssumptions}</p>
                </section>
              </div>

              {/* Exclusions */}
              <section className="py-4 border-b space-y-2">
                <h3 className="font-semibold flex items-center gap-2">
                  <XCircle className="w-4 h-4 text-destructive" /> Exclusions
                </h3>
                <p className="text-sm text-muted-foreground">{selected.exclusions}</p>
              </section>

              {/* Warranty */}
              <section className="py-4 space-y-2 border-b">
                <h3 className="font-semibold flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-green-600" /> Warranty
                </h3>
                <p className="text-sm text-muted-foreground">{selected.warrantyNote}</p>
              </section>

              {/* Signature record */}
              {selected.status === "Accepted" && selected.signature && (
                <section className="py-4 border-b space-y-1">
                  <h3 className="font-semibold flex items-center gap-2">
                    <PenLine className="w-4 h-4 text-primary" /> Signed Acceptance
                  </h3>
                  <p className="text-sm text-muted-foreground">
                    Accepted by <span className="font-medium text-foreground">{selected.signature}</span>{" "}
                    on {formatDate(selected.acceptedAt)}
                  </p>
                </section>
              )}

              {/* Actions */}
              <div className="flex flex-wrap gap-2 pt-2">
                {selected.status === "Draft" && (
                  <Button className="flex-1 min-w-[160px]" disabled={editBusy || activeDepositEdit.busy || otherDirty || activeDepositEdit.dirty} onClick={() => enableQuoteLink(selected)}>
                    <Send className="w-4 h-4 mr-2" /> Enable customer link
                  </Button>
                )}
                {quoteReadyToShare && (
                  <Button className="flex-1 min-w-[160px]" onClick={() => setQuoteEmailOpen(true)}>
                    <Send className="w-4 h-4 mr-2" /> Email quote link
                  </Button>
                )}
                {quoteReadyToShare && (
                  <Button variant="outline" className="flex-1 min-w-[160px]" onClick={() => setSmsQuoteId(selected.id)}>
                    <MessageSquare className="w-4 h-4 mr-2" /> Text quote link
                  </Button>
                )}
                {selected.status !== "Draft" && selected.shareToken && (
                  <Button
                    variant="outline"
                    className="flex-1 min-w-[160px]"
                    onClick={() => copyLink(selected.shareToken)}
                  >
                    <Copy className="w-4 h-4 mr-2" /> Copy Customer Link
                  </Button>
                )}
                {selected.status === "Accepted" && !selected.convertedJobId && (
                  <Button
                    className="flex-1 min-w-[160px]"
                    onClick={() => setConfirmOpen(true)}
                    disabled={converting || !!selectedJob?.migrationCutover}
                  >
                    <ArrowRightCircle className="w-4 h-4 mr-2" />
                    {selected.jobId ? "Create invoice for linked job" : "Convert to Job + Invoice"}
                  </Button>
                )}
                {selectedJob?.migrationCutover && !selected.convertedJobId && <p className="text-sm">This is an imported job. Use its reviewed remaining-work invoice form; full-contract quote conversion is paused.</p>}
                {selected.convertedJobId && (
                  <Button
                    variant="secondary"
                    className="flex-1 min-w-[160px]"
                    asChild
                  >
                    <Link href={`/jobs/${selected.convertedJobId}`}>
                      <Briefcase className="w-4 h-4 mr-2" /> Go to Job
                    </Link>
                  </Button>
                )}
                <Button variant="secondary" className="flex-1 min-w-[120px]" disabled={editBusy || activeDepositEdit.busy || otherDirty || activeDepositEdit.dirty} onClick={() => {
                  try { openProposalPrint(selected, settings); }
                  catch (cause) { toast({ title: "Print preview could not open", description: cause instanceof Error ? cause.message : "Please try again.", variant: "destructive" }); }
                }}>
                  <Download className="w-4 h-4 mr-2" /> Print / PDF
                </Button>
              </div>
              {quoteMessages.communications.length > 0 && (
                <section className="space-y-2 pt-4">
                  <h3 className="font-semibold">Quote messages</h3>
                  <CommunicationsHistory communications={quoteMessages.communications} />
                </section>
              )}
            </>
          )}
        </DialogContent>
      </Dialog>

      {selected && selected.shareToken && (
        <EmailComposeDialog
          open={quoteEmailOpen}
          onOpenChange={setQuoteEmailOpen}
          toAddress={selectedJob?.email ?? ""}
          customerName={selected.customerName}
          defaultSubject={`Your flooring quote${settings.companyName ? ` from ${settings.companyName}` : ""}`}
          defaultBody={`Hi ${selected.customerName},\n\nYou can review and respond to your flooring quote at the link below.\n\n${quoteLink(selected.shareToken)}\n\nPlease reply if you have questions.`}
          onSend={quoteMessages.sendEmail}
        />
      )}
      {selected && quoteReadyToShare && (
        <SmsComposeDialog
          key={selected.id}
          open={smsQuoteId === selected.id}
          onOpenChange={(open) => { if (!open) setSmsQuoteId(null); }}
          toNumber={selectedJob?.phone ?? ""}
          customerName={selected.customerName}
          defaultBody={`Hi ${selected.customerName}, you can review and respond to your flooring quote here.\n\n${quoteLink(selected.shareToken)}`}
          onSend={quoteMessages.sendSms}
        />
      )}

      {/* Conversion confirmation */}
      <Dialog open={confirmOpen} onOpenChange={(o) => !converting && setConfirmOpen(o)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Convert quote to job</DialogTitle>
            <DialogDescription>
              {selected?.jobId ? "Create a draft invoice from this quote and keep the linked job." : "Create a job and draft invoice from this accepted quote."}
            </DialogDescription>
          </DialogHeader>
          {selected && (
            <div className="space-y-3 text-sm">
              <SummaryRow label="Customer" value={selected.customerName} />
              <SummaryRow label="Location" value={selected.projectLocation} />
              <SummaryRow label="Flooring" value={`${selected.flooringType} · ${selected.totalSqFt} sq ft`} />
              <SummaryRow label="Rooms" value={`${selected.roomList.length} room${selected.roomList.length === 1 ? "" : "s"}`} />
              <SummaryRow
                label="Materials"
                value={`${selected.lineItems.length} item${selected.lineItems.length === 1 ? "" : "s"} from catalog`}
              />
              <SummaryRow
                label="Salesperson"
                value={salespeople.find((sp) => sp.id === selected.salespersonId)?.name ?? "Unassigned"}
              />
              <SummaryRow
                label="Estimated revenue"
                value={`$${selected.estimatedPrice.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
              />
              <SummaryRow
                label="Deposit"
                value={`$${depositAmount(selected).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
              />
              <div className="rounded-md bg-muted/40 border p-3 text-xs text-muted-foreground">
                The job starts at the <span className="font-medium text-foreground">Approved</span> stage. Selected
                materials become the job's material list, a readiness record is created for tracking, and a draft
                invoice is generated with the agreed total. Requested deposits are not marked as paid.
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmOpen(false)} disabled={converting}>
              Cancel
            </Button>
            <Button onClick={handleConvert} disabled={converting}>
              <ArrowRightCircle className="w-4 h-4 mr-2" />
              {converting ? "Converting…" : "Create Job + Invoice"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
    </DataBoundary>
  );
}

function SummaryRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <span className="text-muted-foreground">{label}</span>
      <span className="font-medium text-right">{value}</span>
    </div>
  );
}
