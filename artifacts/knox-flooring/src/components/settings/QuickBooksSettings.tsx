import { useEffect, useState } from "react";
import { QuickBooksOAuthNotice } from "./QuickBooksOAuthNotice";
import { customFetch } from "@workspace/api-client-react";
import { AlertCircle, ArrowRight, CheckCircle2, CircleDollarSign, ExternalLink, Loader2, PlayCircle, RefreshCw, ShieldCheck, Unplug } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import { InvoiceServiceMappings, type QuickBooksCatalogItem, type QuickBooksCatalogItems } from "./InvoiceServiceMappings";
import { ProductionVendorBills, VendorBillSandbox, type SandboxVendor } from "./VendorBillSandbox";
import { ProductionStockItems, SandboxStockItems, type SandboxAccount } from "./SandboxStockItems";
import { QuickBooksInvoiceReview } from "./QuickBooksInvoiceReview";
import { QuickBooksStockReconciliation } from "./QuickBooksStockReconciliation";
import { QuickBooksProjectsCapability } from "./QuickBooksProjectsCapability";
import { QuickBooksCustomerSettlements } from "./QuickBooksCustomerSettlements";
import { QuickBooksConflictReview, QuickBooksRetryControls, type QuickBooksConflict, type RetryPolicy } from "./QuickBooksRecovery";
import { useOperation } from "@/lib/operations";
import { quickBooksAuthorizationDestination } from "@/lib/quickbooks-entry";

type Status = {
  configured: boolean;
  demoAvailable: boolean;
  projects?: { verified: boolean; readiness: string; legacySubcustomersPreserved: boolean; detail: string };
  demoCompany?: { name: string; environment: string; lastFour: string } | null;
  connection: { connected: boolean; status: string; companyName?: string; realmId?: string; environment?: string; readinessStatus: string; lastSyncAt?: string; revocationRetryAvailable?: boolean };
};
type QueueItem = {
  id: string;
  entityType: string;
  localId: string;
  action: string;
  status: string;
  nextAttemptAt?: string | null;
  retryPolicy?: RetryPolicy;
  warnings: string[];
  lastError?: string;
  createdAt: string;
  accountingReviewRequired?: boolean;
  conflictReviewRequired?: boolean;
  conflictReviewReady?: boolean;
  payload?: {
    demoSimulation?: boolean;
    flowStep?: number;
    destination?: string;
    summary?: string;
    amount?: number | null;
    quickBooksPreview?: Record<string, unknown>;
    demoResult?: { id: string; direction: string; completedAt: string };
  };
};
type DecisionReview = {
  savedDecision: "unreviewed" | "linked" | "ignored" | "other_company";
  expectedMappingVersion: string;
  sourceFingerprint: string;
  savedCompany: { realmId: string | null; environment: string | null } | null;
};
type Candidate = DecisionReview & {
  entityType: string;
  localId: string;
  localName: string;
  customerId?: string | null;
  linkedQuickBooksId?: string | null;
  hasExistingLink?: boolean;
  matches: { id: string; name: string; confidence: string }[];
};
const candidateKey = (candidate: Candidate) => `${candidate.entityType}:${candidate.localId}`;
const reviewVerified = (review: DecisionReview) => ["unreviewed", "linked", "ignored", "other_company"].includes(review.savedDecision)
  && /^[a-f0-9]{64}$/.test(review.expectedMappingVersion ?? "") && /^[a-f0-9]{64}$/.test(review.sourceFingerprint ?? "");
type ReconciliationJob = { id: string; jobNumber: string; customerName: string };
type QuickBooksCustomer = { Id: string; DisplayName?: string; Active?: boolean };
type CustomerChoice = { id: string; name: string };
type ReconciledCompany = { realmId: string; environment: string; name: string | null };
const emptyCustomerChoice = { jobId: "", search: "", customerId: "" };

function reconciliationJob(candidate: Candidate, jobs?: ReconciliationJob[]) {
  const matches = jobs?.filter((job) => job.id === candidate.localId && typeof job.jobNumber === "string" && !!job.jobNumber.trim() && typeof job.customerName === "string") ?? [];
  return matches.length === 1 ? matches[0] : undefined;
}

const demoStages = ["Knox record", "Owner review", "QuickBooks posting", "Payment & balance return"];

export function QuickBooksSettings() {
  const { toast } = useToast();
  const invoiceAccounting = useOperation<{ enabled: boolean; realmId: string | null; environment: string | null }>("/quickbooks/invoice-accounting/capabilities", ["owner"]);
  const jobIdentities = useOperation<ReconciliationJob[]>("/jobs", ["owner"]);
  const [status, setStatus] = useState<Status>();
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [conflicts, setConflicts] = useState<QuickBooksConflict[]>([]);
  const [conflictsUnavailable, setConflictsUnavailable] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [estimateCategories, setEstimateCategories] = useState<Record<string, string>>({});
  const [selectedDemo, setSelectedDemo] = useState<string[]>([]);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [reconciledJobs, setReconciledJobs] = useState<ReconciliationJob[]>();
  const [reconciledConnection, setReconciledConnection] = useState("");
  const [reconciledScope, setReconciledScope] = useState<ReconciledCompany>();
  const [decisionMessages, setDecisionMessages] = useState<Record<string, string>>({});
  const [reviewingIgnored, setReviewingIgnored] = useState<string[]>([]);
  const [companyReplacements, setCompanyReplacements] = useState<string[]>([]);
  const [vendors, setVendors] = useState<SandboxVendor[]>([]);
  const [accounts, setAccounts] = useState<SandboxAccount[]>([]);
  const [catalog, setCatalog] = useState<QuickBooksCatalogItems>();
  const [customerCatalog, setCustomerCatalog] = useState<{
    connectionId: string; company: ReconciledCompany; customers: CustomerChoice[];
  }>();
  const [customerCatalogNeedsRefresh, setCustomerCatalogNeedsRefresh] = useState(false);
  const [manualCustomer, setManualCustomer] = useState(emptyCustomerChoice);
  const [manualItem, setManualItem] = useState({ productId: "", itemId: "" });
  const [busy, setBusy] = useState("");
  const load = async () => {
    const [s, q, accountingConflicts] = await Promise.all([
      customFetch<Status>("/api/quickbooks/status", { responseType: "json" }),
      customFetch<QueueItem[]>("/api/quickbooks/queue", { responseType: "json" }),
      customFetch<QuickBooksConflict[]>("/api/quickbooks/conflicts", { responseType: "json" }).catch(() => undefined),
    ]);
    setStatus(s);
    setQueue(q);
    setConflicts(Array.isArray(accountingConflicts) ? accountingConflicts : []);
    setConflictsUnavailable(!Array.isArray(accountingConflicts));
  };
  useEffect(() => { load().catch(() => undefined); }, []);
  const run = async (name: string, task: () => Promise<unknown>, success: string) => {
    setBusy(name);
    try {
      await task();
      toast({ title: success });
      await load();
      return true;
    } catch (error) {
      toast({ title: "QuickBooks action failed", description: error instanceof Error ? error.message : String(error), variant: "destructive" });
      return false;
    } finally {
      setBusy("");
    }
  };
  const connect = async () => {
    if (!status?.configured || unresolvedRevocation) throw new Error("Resolve the saved grant's revocation before reconnecting.");
    resetDecisionReview();
    setCustomerCatalog(undefined);
    setCustomerCatalogNeedsRefresh(false);
    setManualCustomer(emptyCustomerChoice);
    const result = await customFetch<{ authorizationUrl: string }>("/api/quickbooks/connect", { responseType: "json" });
    const destination = quickBooksAuthorizationDestination(result.authorizationUrl);
    if (!destination) throw new Error("QuickBooks returned an unexpected authorization destination.");
    window.location.assign(destination);
  };
  const disconnect = async (retryRevocation = false) => {
    setBusy("disconnect");
    resetDecisionReview();
    setCustomerCatalog(undefined);
    setCustomerCatalogNeedsRefresh(false);
    setManualCustomer(emptyCustomerChoice);
    try {
      const result = await customFetch<{ revocation: string; message: string }>("/api/quickbooks/disconnect", { method: "POST", body: JSON.stringify({ retryRevocation }), responseType: "json" });
      toast({ title: result.revocation === "confirmed" ? "QuickBooks access revoked" : "Intuit revocation not confirmed", description: result.message });
    } catch (error) {
      toast({ title: "Could not confirm QuickBooks disconnect", description: error instanceof Error ? error.message : String(error), variant: "destructive" });
    } finally {
      try { await load(); } catch { /* Keep the last known state if the connection is unavailable. */ }
      setBusy("");
    }
  };
  const resetDecisionReview = () => {
    setCandidates([]);
    setReconciledJobs(undefined);
    setReconciledScope(undefined);
    setDecisionMessages({});
    setReviewingIgnored([]);
    setCompanyReplacements([]);
    setManualItem({ productId: "", itemId: "" });
  };
  const reconcile = async () => {
    resetDecisionReview();
    setCustomerCatalog(undefined);
    setCustomerCatalogNeedsRefresh(false);
    setManualCustomer(emptyCustomerChoice);
    const result = await customFetch<{
      candidates: Candidate[];
      connectionId: string;
      company?: ReconciledCompany;
      lists: { vendor: SandboxVendor[]; item: QuickBooksCatalogItem[]; account: SandboxAccount[]; customer?: QuickBooksCustomer[] };
    }>("/api/quickbooks/reconcile", { method: "POST", responseType: "json" });
    const jobs = await jobIdentities.refetch();
    if (!jobs.isError && Array.isArray(jobs.data)) setReconciledJobs(jobs.data);
    setCandidates(result.candidates);
    setReconciledConnection(result.connectionId);
    setVendors(result.lists.vendor);
    setAccounts(result.lists.account ?? []);
    setCatalog({ connectionId: result.connectionId, items: result.lists.item });
    const company = result.company;
    const companyMatches = !!company?.realmId && !!company.environment && !!status?.connection.connected
      && company.realmId === status.connection.realmId && company.environment === status.connection.environment;
    if (companyMatches) setReconciledScope(company);
    const customers = (result.lists.customer ?? []).flatMap((customer) =>
      customer.Active === true && /^\d{1,30}$/.test(customer.Id) && customer.DisplayName?.trim()
        ? [{ id: customer.Id, name: customer.DisplayName }]
        : [],
    );
    if (!customers.length) return;
    if (!companyMatches || !company) {
      setCustomerCatalogNeedsRefresh(true);
      return;
    }
    setCustomerCatalog({ connectionId: result.connectionId, company, customers });
  };
  const scopeCurrent = !!status?.connection.connected && reconciledScope?.realmId === status.connection.realmId
    && reconciledScope?.environment === status.connection.environment;
  const currentCustomerCatalog = customerCatalog
    && status?.connection.connected
    && customerCatalog.connectionId === reconciledConnection
    && customerCatalog.company.realmId === status.connection.realmId
    && customerCatalog.company.environment === status.connection.environment
    ? customerCatalog
    : undefined;
  useEffect(() => {
    if (customerCatalog && !currentCustomerCatalog) {
      setCustomerCatalog(undefined);
      setCustomerCatalogNeedsRefresh(true);
      setManualCustomer(emptyCustomerChoice);
    }
  }, [customerCatalog, currentCustomerCatalog]);
  const currentCustomerChoices = currentCustomerCatalog?.customers ?? [];
  const decide = async (candidate: Candidate, decision: "link" | "ignore", quickbooksId = "", manualCustomerLink = false) => {
    const key = candidateKey(candidate);
    if (!scopeCurrent || decisionMessages[key] || !reviewVerified(candidate) ||
      (candidate.savedDecision === "other_company" && !companyReplacements.includes(key))) return;
    if (candidate.entityType === "customer") {
      const job = reconciliationJob(candidate, reconciledJobs);
      if (!job || job.customerName !== candidate.localName) {
        toast({ title: "Refresh this job identity", description: "Import & reconcile again before changing this customer link.", variant: "destructive" });
        return;
      }
    }
    const reviewedCustomer = manualCustomerLink ? currentCustomerChoices.find((customer) => customer.id === quickbooksId) : undefined;
    if (manualCustomerLink && (decision !== "link" || candidate.entityType !== "customer" || candidate.linkedQuickBooksId
      || candidate.hasExistingLink || candidate.customerId === undefined || manualCustomer.jobId !== candidate.localId || !reviewedCustomer)) return;
    setBusy(`map-${candidate.localId}`);
    try {
      const reviewedName = reviewedCustomer?.name ?? candidate.matches.find(match => match.id === quickbooksId)?.name;
      const saved = await customFetch<{ quickbooksId: string; reconciliation: DecisionReview }>(`/api/quickbooks/entity-mappings/${candidate.entityType}/${candidate.localId}`, {
        method: "PUT",
        body: JSON.stringify({
          decision, quickbooksId, connectionId: reconciledConnection,
          expectedMappingVersion: candidate.expectedMappingVersion, sourceFingerprint: candidate.sourceFingerprint, requestKey: crypto.randomUUID(),
          ...(companyReplacements.includes(key) ? { confirmCompanyReplacement: true } : {}),
          ...(decision === "link" && reviewedName?.trim() ? { expectedQuickBooksName: reviewedName } : {}),
          ...(reviewedCustomer ? { expectedCustomerName: candidate.localName, expectedCustomerId: candidate.customerId, manualCustomerLink: true } : {}),
        }), responseType: "json",
      });
      const review = saved.reconciliation;
      if (!review || !reviewVerified(review) || review.sourceFingerprint !== candidate.sourceFingerprint ||
        review.savedDecision !== (decision === "ignore" ? "ignored" : "linked") ||
        saved.quickbooksId !== (decision === "ignore" ? "ignored" : quickbooksId) ||
        review.savedCompany?.realmId !== reconciledScope?.realmId || review.savedCompany?.environment !== reconciledScope?.environment)
        throw new Error("The saved decision reply could not be verified.");
      setCandidates(value => value.map(item => candidateKey(item) !== key ? item : {
        ...item, ...review, linkedQuickBooksId: decision === "link" ? quickbooksId : null, hasExistingLink: decision === "link",
        matches: decision === "link" ? [{ id: quickbooksId, name: reviewedName ?? `QuickBooks record ${quickbooksId}`, confidence: "exact" }] : item.matches,
      }));
      setManualCustomer(emptyCustomerChoice);
      setManualItem({ productId: "", itemId: "" });
      setReviewingIgnored(value => value.filter(item => item !== key));
      setCompanyReplacements(value => value.filter(item => item !== key));
      toast({ title: decision === "ignore" ? "Ignored decision saved" : "QuickBooks link saved" });
      try { await load(); } catch { toast({ title: "Decision saved", description: "The separate status refresh did not finish. Import & reconcile to review current records." }); }
    } catch (error) {
      const detail = error instanceof Error ? error.message : "The saved decision could not be confirmed.";
      setDecisionMessages(value => ({ ...value, [key]: `Decision not confirmed. Import & reconcile to read the saved decision before trying again. ${detail}` }));
      toast({ title: "Review the saved QuickBooks decision", description: detail, variant: "destructive" });
    } finally { setBusy(""); }
  };
  const demoQueue = queue.filter((item) => item.payload?.demoSimulation).sort((a, b) => Number(a.payload?.flowStep ?? 0) - Number(b.payload?.flowStep ?? 0));
  const liveQueue = queue.filter((item) => !item.payload?.demoSimulation && !["vendor_bill", "sandbox_stock_item", "production_stock_item", "stock_return_adjustment", "labor_time", "job_expense_purchase", "job_expense_bill", "project"].includes(item.entityType));
  const pending = liveQueue.filter((item) => item.status === "pending_approval");
  const failures = liveQueue.filter((item) => ["failed", "retry"].includes(item.status));
  const needsInvoiceReview = (item: QueueItem) => item.accountingReviewRequired;
  const accountingEnabled = status?.connection.connected && invoiceAccounting.data?.enabled
    && invoiceAccounting.data.realmId === status.connection.realmId
    && invoiceAccounting.data.environment === status.connection.environment;
  const legacyJobCost = (item: QueueItem) => ["labor", "expense", "time"].includes(item.entityType);
  const selectable = pending.filter((item) => !needsInvoiceReview(item) && !legacyJobCost(item));
  const reviewedInvoice = (item: QueueItem) => item.conflictReviewRequired && !item.conflictReviewReady
    ? <p className="text-sm text-muted-foreground">This older export is held. Record the conflict review decision, correct the invoice terms, and save the fresh invoice source before opening a new exact existing-invoice review.</p>
    : accountingEnabled
      ? <QuickBooksInvoiceReview jobId={item.id} accounts={accounts} onApproved={async () => { toast({ title: "Invoice accounting approved" }); await load(); }} />
      : <p className="text-sm text-muted-foreground">This invoice requires accounting review in the connected QuickBooks company before export.</p>;
  const estimateChoice = (item: QueueItem) => item.entityType === "estimate" && <label className="block text-sm">
    Estimate sales category
    <select aria-label={`Estimate sales category for ${item.localId}`} className="ml-2 rounded border bg-background p-2" value={estimateCategories[item.id] ?? ""} onChange={(event) => setEstimateCategories((value) => ({ ...value, [item.id]: event.target.value }))}>
      <option value="">Select an approved service mapping</option><option value="Materials">Materials</option><option value="Labor">Labor</option><option value="Add-on">Add-on</option>
    </select>
    <span className="mt-1 block text-xs text-muted-foreground">Uses the selected category's approved QuickBooks service item. The exact estimate and company are frozen when approved.</span>
  </label>;
  const pendingDemo = demoQueue.filter((item) => item.status === "demo_pending");
  const completedDemo = demoQueue.filter((item) => item.status === "demo_completed");
  const markedUnresolvedRevocation = ["revocation_pending", "revocation_unknown", "revocation_failed"].includes(status?.connection.readinessStatus ?? "");
  const unresolvedRevocation = markedUnresolvedRevocation || status?.connection.status === "disconnected" && status.connection.readinessStatus !== "revocation_confirmed";
  const retryAvailable = status?.connection.revocationRetryAvailable ?? markedUnresolvedRevocation;

  return <div className="space-y-4">
    <QuickBooksOAuthNotice />
    <Card id="quickbooks-online">
      <CardHeader><div className="flex items-start justify-between gap-4"><div><CardTitle className="flex items-center gap-2">QuickBooks Online {status?.connection.connected ? <CheckCircle2 className="h-5 w-5 text-emerald-600" /> : <AlertCircle className="h-5 w-5 text-amber-600" />}</CardTitle><CardDescription>Approval-based accounting synchronization. Knox remains the operational system; QuickBooks becomes the accounting authority.</CardDescription></div><Badge variant={status?.connection.connected ? "default" : "secondary"}>{status?.connection.status?.replaceAll("_", " ") ?? "Loading"}</Badge></div></CardHeader>
      <CardContent className="space-y-4">
        <QuickBooksProjectsCapability />
        {!status?.configured && <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm">A real connection requires an Intuit developer app and a QuickBooks Online company.{status?.demoAvailable && " The interactive demo below works without either account."}</div>}
        {status?.connection.connected && <div className="grid gap-2 text-sm sm:grid-cols-2"><div><span className="text-muted-foreground">Company:</span> {status.connection.companyName || status.connection.realmId}</div><div><span className="text-muted-foreground">Environment:</span> {status.connection.environment}</div><div><span className="text-muted-foreground">Readiness:</span> {status.connection.readinessStatus.replaceAll("_", " ")}</div><div><span className="text-muted-foreground">Last import:</span> {status.connection.lastSyncAt ? new Date(status.connection.lastSyncAt).toLocaleString() : "Not yet"}</div></div>}
        {unresolvedRevocation && <div role="status" className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm">Works has stopped using this connection. Intuit has not confirmed that access was revoked. Retry revocation of this same saved grant before reconnecting. If a request is still pending, wait briefly before trying again.</div>}
        {unresolvedRevocation && !retryAvailable && <p role="status" className="text-sm">The retained grant cannot currently be retried safely. Keep new authorization paused and ask your implementation contact to review the saved state. A missing outcome is not confirmed revocation.</p>}
        {status?.connection.readinessStatus === "revocation_confirmed" && <p role="status" className="text-sm text-muted-foreground">Intuit confirmed revocation. Existing accounting history has been preserved.</p>}
        <div className="flex flex-wrap gap-2"><Button onClick={() => run("connect", connect, "Opening QuickBooks")} disabled={!status?.configured || unresolvedRevocation || busy !== ""}>{busy === "connect" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <ExternalLink className="mr-2 h-4 w-4" />}{status?.connection.connected ? "Reconnect" : "Connect a real company"}</Button>{status?.connection.connected && <Button variant="outline" disabled={busy !== ""} onClick={() => run("reconcile", reconcile, "QuickBooks lists imported for reconciliation")}>{busy === "reconcile" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-2 h-4 w-4" />}Import & reconcile</Button>}{(status?.connection.connected || status?.connection.status === "reconnect_required" || unresolvedRevocation) && <Button variant="outline" disabled={busy !== "" || unresolvedRevocation && !retryAvailable} onClick={() => void disconnect(unresolvedRevocation)}><Unplug className="mr-2 h-4 w-4" />{unresolvedRevocation ? "Retry revocation" : "Disconnect"}</Button>}</div>
      </CardContent>
    </Card>

    {status?.connection.realmId && status.connection.environment && <QuickBooksCustomerSettlements key={`customer-settlements:${status.connection.environment}:${status.connection.realmId}`} realmId={status.connection.realmId} environment={status.connection.environment} />}
    {status?.connection.connected && <InvoiceServiceMappings key={`invoice-services:${status.connection.environment}:${status.connection.realmId}`} catalog={catalog} />}
    {status?.connection.connected && status.connection.environment === "sandbox" && reconciledConnection &&
      <SandboxStockItems key={reconciledConnection} connectionId={reconciledConnection} accounts={accounts} />}
    {status?.connection.connected && status.connection.environment === "production" && reconciledConnection &&
      <ProductionStockItems key={`${status.connection.realmId}:${reconciledConnection}`} realmId={status.connection.realmId} connectionId={reconciledConnection} accounts={accounts} />}
    {status?.connection.connected && status.connection.realmId && status.connection.environment &&
      <QuickBooksStockReconciliation key={`${status.connection.environment}:${status.connection.realmId}`} realmId={status.connection.realmId} environment={status.connection.environment} />}

    {status?.demoAvailable && !status.connection.connected && <Card className="overflow-hidden border-violet-500/30" data-training-id="quickbooks-demo">
      <CardHeader className="bg-gradient-to-r from-violet-600/10 via-blue-500/10 to-sky-400/10"><div className="flex flex-wrap items-start justify-between gap-3"><div><CardTitle className="flex items-center gap-2"><PlayCircle className="h-5 w-5 text-violet-600" />Interactive QuickBooks Demo Company</CardTitle><CardDescription className="mt-1">A safe, persistent rehearsal of the exact approval and synchronization workflow Will would use. Nothing leaves Knox Ops.</CardDescription></div><Badge className="bg-violet-600 text-white">Clearly simulated</Badge></div></CardHeader>
      <CardContent className="space-y-5 pt-5">
        <div className="grid gap-2 md:grid-cols-4">{demoStages.map((stage, index) => <div key={stage} className="flex items-center gap-2 rounded-lg border bg-background p-3 text-sm font-medium"><span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary text-xs text-primary-foreground">{index + 1}</span><span>{stage}</span>{index < demoStages.length - 1 && <ArrowRight className="ml-auto hidden h-4 w-4 text-muted-foreground md:block" />}</div>)}</div>
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-muted/50 p-3"><div><p className="font-medium">{status.demoCompany?.name}</p><p className="text-xs text-muted-foreground">Fictional company · demo chart of accounts · no Intuit login required</p></div><Button disabled={busy !== ""} onClick={() => run("load-demo", () => customFetch("/api/quickbooks/demo/load", { method: "POST", responseType: "json" }), demoQueue.length ? "QuickBooks demonstration restarted" : "QuickBooks demonstration loaded").then(() => { setSelectedDemo([]); })}>{busy === "load-demo" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <PlayCircle className="mr-2 h-4 w-4" />}{demoQueue.length ? "Restart demonstration" : "Load demonstration"}</Button></div>
        {demoQueue.length > 0 && <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2"><div><h4 className="font-semibold">Review and approve the sync</h4><p className="text-sm text-muted-foreground">Each card shows where the record goes and which direction the data moves.</p></div><div className="text-sm"><span className="font-semibold text-emerald-600">{completedDemo.length}</span> completed · <span className="font-semibold text-amber-600">{pendingDemo.length}</span> awaiting approval</div></div>
          <div className="grid gap-3 lg:grid-cols-2">{demoQueue.map((item) => <label key={item.id} className={`rounded-xl border p-4 ${item.status === "demo_completed" ? "border-emerald-500/30 bg-emerald-500/5" : "bg-background"}`}>
            <div className="flex items-start gap-3">{item.status === "demo_pending" ? <input className="mt-1" type="checkbox" checked={selectedDemo.includes(item.id)} onChange={(event) => setSelectedDemo((value) => event.target.checked ? [...value, item.id] : value.filter((id) => id !== item.id))} /> : <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600" />}<div className="min-w-0 flex-1"><div className="flex flex-wrap items-center gap-2"><span className="font-semibold">Step {item.payload?.flowStep}: {item.payload?.destination}</span><Badge variant="outline">{item.action === "import" ? "QuickBooks → Knox" : "Knox → QuickBooks"}</Badge></div><p className="mt-1 text-sm text-muted-foreground">{item.payload?.summary}</p>{typeof item.payload?.amount === "number" && <p className="mt-2 text-sm font-semibold"><CircleDollarSign className="mr-1 inline h-4 w-4" />${item.payload.amount.toLocaleString()}</p>}{item.warnings?.map((warning) => <p key={warning} className="mt-1 text-xs text-amber-700">{warning}</p>)}{item.payload?.demoResult && <p className="mt-2 font-mono text-xs text-emerald-700">Created {item.payload.demoResult.id}</p>}</div></div>
          </label>)}</div>
          {pendingDemo.length > 0 && <Button disabled={!selectedDemo.length || busy !== ""} onClick={() => run("approve-demo", () => customFetch("/api/quickbooks/demo/approve", { method: "POST", body: JSON.stringify({ ids: selectedDemo }), responseType: "json" }), `${selectedDemo.length} simulated record(s) synchronized`).then(() => setSelectedDemo([]))}><ShieldCheck className="mr-2 h-4 w-4" />Approve selected demo records</Button>}
        </div>}
      </CardContent>
    </Card>}

    {status?.connection.connected && status.connection.environment === "sandbox" && <VendorBillSandbox key="sandbox" mode="sandbox" vendors={vendors} accounts={accounts} />}
    {status?.connection.connected && status.connection.environment === "production" && <ProductionVendorBills key={status.connection.realmId} vendors={vendors} accounts={accounts} realmId={status.connection.realmId} />}
    {status && !status.demoAvailable && <VendorBillSandbox key="review" mode="review" vendors={[]} />}
    {status?.demoAvailable && !status.connection.connected && <VendorBillSandbox key="simulated" mode="simulated" vendors={[]} />}

    {candidates.length > 0 && <Card><CardHeader><CardTitle>Reconcile existing records</CardTitle><CardDescription>Saved decisions are retained for the reviewed QuickBooks company. Importing lists does not approve or send accounting work.</CardDescription></CardHeader><CardContent className="space-y-2">
    {!scopeCurrent && <p role="status">The QuickBooks company changed. Import &amp; reconcile again before changing these saved decisions.</p>}
    {(customerCatalogNeedsRefresh || customerCatalog && !currentCustomerCatalog) &&
      <p role="status" className="text-sm text-amber-700">The connected QuickBooks company could not be confirmed for customer selection. Use Import &amp; reconcile again to load the current company's customers.</p>}
    {candidates.map((candidate) => {
      const key = candidateKey(candidate);
      const isCustomer = candidate.entityType === "customer";
      const job = isCustomer ? reconciliationJob(candidate, reconciledJobs) : undefined;
      const identityReady = !isCustomer || !!job && job.customerName === candidate.localName;
      const ignored = candidate.savedDecision === "ignored", reviewing = reviewingIgnored.includes(key), replacement = companyReplacements.includes(key);
      const actionReady = identityReady && reviewVerified(candidate) && scopeCurrent && !decisionMessages[key] && (candidate.savedDecision !== "other_company" || replacement);
      const showChoices = !ignored || reviewing;
      const canChooseCustomer = showChoices && isCustomer && !!job && actionReady && !candidate.hasExistingLink && !candidate.linkedQuickBooksId
        && candidate.customerId !== undefined && currentCustomerChoices.length > 0;
      const choosingCustomer = canChooseCustomer && manualCustomer.jobId === candidate.localId;
      const customerSearch = manualCustomer.search.trim().toLowerCase();
      const visibleCustomers = choosingCustomer ? currentCustomerChoices.filter((customer) =>
        customer.id.includes(customerSearch) || customer.name.toLowerCase().includes(customerSearch),
      ) : [];
      const selectedCustomer = visibleCustomers.find((customer) => customer.id === manualCustomer.customerId);
      const invalidItemId = manualItem.itemId.length > 0 && !/^\d{1,30}$/.test(manualItem.itemId);
      const itemHelpId = `quickbooks-item-id-${candidate.localId}`;
      return <div key={key} role="group" aria-label={isCustomer ? `Customer mapping for ${job?.jobNumber ?? "unverified job"}` : `Product mapping for ${candidate.localName}`} className="rounded-lg border p-3">
        <div className="font-medium">{job && <span>{job.jobNumber} · </span>}{candidate.localName} <span className="text-xs font-normal text-muted-foreground">({candidate.entityType})</span></div>
        {job && <a className="mt-1 inline-block text-sm underline" href={`/jobs/${encodeURIComponent(job.id)}`} target="_blank" rel="noopener noreferrer" aria-label={`Open ${job.jobNumber} in a new tab`}>Open job details (new tab)</a>}
        {isCustomer && !identityReady && <p role="status" className="mt-2 text-sm text-amber-700">{job ? "This job's customer changed after reconciliation." : "The exact job identity could not be verified."} Use Import &amp; reconcile again before changing its customer link.</p>}
        {!reviewVerified(candidate) && <p role="status">The saved decision version could not be verified. Import &amp; reconcile again before choosing a link or Ignore.</p>}
        {candidate.savedDecision === "linked" && <p className="mt-2 text-sm font-medium">Saved: Linked</p>}
        {ignored && <div className="mt-2 space-y-2 text-sm"><p className="font-medium">Saved: Ignored</p><p>Reimport keeps the saved Ignore for this QuickBooks company.</p><Button size="sm" variant="outline" disabled={busy !== "" || !actionReady} aria-expanded={reviewing} onClick={() => {
          setReviewingIgnored(value => reviewing ? value.filter(item => item !== key) : [...value, key]);
          setManualCustomer(emptyCustomerChoice);
          setManualItem({ productId: "", itemId: "" });
        }}>{reviewing ? "Keep ignored" : "Review ignored decision"}</Button></div>}
        {candidate.savedDecision === "other_company" && <div className="mt-2 space-y-2 text-sm"><p>A saved decision belongs to {candidate.savedCompany?.environment ?? "another environment"} company {candidate.savedCompany?.realmId ?? "unknown"}. It has not been applied to the connected company. Works retains one current mapping per record.</p><label className="flex items-start gap-2"><input type="checkbox" checked={replacement} disabled={busy !== "" || !identityReady || !scopeCurrent || !reviewVerified(candidate) || !!decisionMessages[key]} onChange={event => {
          setCompanyReplacements(value => event.target.checked ? [...value, key] : value.filter(item => item !== key));
          if (!event.target.checked) { setManualCustomer(emptyCustomerChoice); setManualItem({ productId: "", itemId: "" }); }
        }} />I reviewed the company and intend to replace this record's single saved decision.</label></div>}
        {decisionMessages[key] && <p role="alert" className="mt-2 text-sm text-destructive">{decisionMessages[key]}</p>}
        {showChoices && <div className="mt-2 flex flex-wrap gap-2">{candidate.matches.map((match) => <Button key={match.id} size="sm" variant="outline" disabled={busy !== "" || !actionReady} onClick={() => void decide(candidate, "link", match.id)}>Link to {match.name} · {match.confidence}</Button>)}
    {candidate.entityType === "item" && manualItem.productId !== candidate.localId && <Button size="sm" variant="ghost" disabled={busy !== "" || !actionReady} onClick={() => setManualItem({ productId: candidate.localId, itemId: "" })}>Link by item ID</Button>}
    {candidate.entityType === "item" && manualItem.productId === candidate.localId && <div className="space-y-1"><div className="flex flex-wrap gap-2"><Input className="h-8 w-36" aria-label={`Item ID for ${candidate.localName}`} aria-invalid={invalidItemId} aria-describedby={invalidItemId ? itemHelpId : undefined} value={manualItem.itemId} inputMode="numeric" disabled={busy !== "" || !actionReady} onChange={(event) => setManualItem({ productId: candidate.localId, itemId: event.target.value })} /><Button size="sm" variant="outline" disabled={busy !== "" || !actionReady || !/^\d{1,30}$/.test(manualItem.itemId)} onClick={() => void decide(candidate, "link", manualItem.itemId)}>Confirm item link</Button></div>{invalidItemId && <p id={itemHelpId} className="text-sm text-destructive">Enter the QuickBooks item ID using 1 to 30 digits.</p>}</div>}
    {canChooseCustomer && !choosingCustomer && <Button size="sm" variant="outline" disabled={busy !== ""} onClick={() => setManualCustomer({ ...emptyCustomerChoice, jobId: candidate.localId })}>Choose existing QuickBooks customer</Button>}
    {!ignored && <Button size="sm" variant="ghost" disabled={busy !== "" || !actionReady} onClick={() => void decide(candidate, "ignore")}>Ignore</Button>}{candidate.matches.length === 0 && <span className="self-center text-xs text-muted-foreground">No suggested link</span>}</div>}
      {choosingCustomer && job && <div className="mt-3 space-y-2 rounded-md border p-3">
        <Input
          type="search"
          aria-label={`Find QuickBooks customer for ${job.jobNumber}`}
          placeholder="Search customer name or ID"
          value={manualCustomer.search}
          onChange={(event) => setManualCustomer({ ...manualCustomer, search: event.target.value, customerId: "" })}
          disabled={busy !== ""}
        />
        <select
          aria-label={`QuickBooks customer for ${job.jobNumber}`}
          className="w-full rounded border bg-background p-2 text-sm"
          value={manualCustomer.customerId}
          onChange={(event) => setManualCustomer({ ...manualCustomer, customerId: event.target.value })}
          disabled={busy !== ""}
        >
          <option value="">Choose a customer</option>
          {visibleCustomers.map((customer) => <option key={customer.id} value={customer.id}>{customer.name} · ID {customer.id}</option>)}
        </select>
        {visibleCustomers.length === 0 && <p className="text-sm text-muted-foreground">No active customers match your search.</p>}
        {selectedCustomer && currentCustomerCatalog && <p className="text-sm">Link {job.jobNumber} to {selectedCustomer.name} (ID {selectedCustomer.id}) in {currentCustomerCatalog.company.name || currentCustomerCatalog.company.realmId}.</p>}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={busy !== "" || !selectedCustomer} onClick={() => selectedCustomer && void decide(candidate, "link", selectedCustomer.id, true)}>Link selected customer</Button>
          <Button size="sm" variant="ghost" disabled={busy !== ""} onClick={() => setManualCustomer(emptyCustomerChoice)}>Cancel customer selection</Button>
        </div>
      </div>}
    </div>;
    })}</CardContent></Card>}

    <Card><CardHeader><CardTitle>Real-company accounting approval queue</CardTitle><CardDescription>Operational edits never export automatically. These records remain parked until an owner connects and approves a real QuickBooks company.</CardDescription></CardHeader><CardContent className="space-y-3">
      {pending.length === 0 ? <p className="text-sm text-muted-foreground">No real-company records are awaiting approval.</p> : pending.map((item) => <div key={item.id} className="space-y-3 rounded-lg border p-3"><label className="flex items-start gap-3">{!needsInvoiceReview(item) && !legacyJobCost(item) && <input className="mt-1" type="checkbox" checked={selected.includes(item.id)} disabled={!status?.connection.connected} onChange={(event) => setSelected((value) => event.target.checked ? [...value, item.id] : value.filter((id) => id !== item.id))} />}<div className="min-w-0 flex-1"><div className="font-medium capitalize">{item.entityType} · {item.action}</div><div className="text-xs text-muted-foreground">Local record {item.localId}</div>{item.warnings?.map((warning) => <div key={warning} className="mt-1 text-xs text-amber-600">{warning}</div>)}</div></label>{estimateChoice(item)}{needsInvoiceReview(item) && reviewedInvoice(item)}{legacyJobCost(item) && <p className="text-sm text-muted-foreground">Open this job's actuals to review an individual time entry or receipt-backed expense. Generic approval cannot export this legacy request.</p>}</div>)}
      {selectable.length > 0 && <Button disabled={!status?.connection.connected || !selected.some((id) => selectable.some((item) => item.id === id)) || selected.some((id) => queue.find((item) => item.id === id)?.entityType === "estimate" && !estimateCategories[id]) || busy !== ""} onClick={() => { const ids = selectable.filter((item) => selected.includes(item.id)).map((item) => item.id); void run("approve", () => customFetch("/api/quickbooks/queue/approve", { method: "POST", body: JSON.stringify({ ids, ...(ids.some((id) => queue.find((item) => item.id === id)?.entityType === "estimate") ? { estimateCategories: Object.fromEntries(ids.filter((id) => queue.find((item) => item.id === id)?.entityType === "estimate").map((id) => [id, estimateCategories[id]])) } : {}) }), responseType: "json" }), `${ids.length} record(s) approved`).then(() => setSelected([])); }}>Approve selected for real QuickBooks</Button>}
    </CardContent></Card>
    {(failures.length > 0 || conflicts.length > 0 || conflictsUnavailable) && <Card><CardHeader><CardTitle>Exceptions</CardTitle><CardDescription>Correct validation errors, review uncertain exports, and wait for scheduled transient retries.</CardDescription></CardHeader><CardContent className="space-y-3">
      <Button size="sm" variant="outline" disabled={busy !== ""} onClick={() => void run("refresh-exceptions", async () => undefined, "Exceptions refreshed")}>Refresh exceptions</Button>
      {failures.map((item) => <div key={`${item.id}-${item.status}-${item.retryPolicy?.mode}-${item.nextAttemptAt}`} className="space-y-3 rounded-lg border border-destructive/30 p-3">
        <div><div className="font-medium capitalize">{item.entityType} · {item.localId}</div><div className="text-xs text-destructive">{item.lastError}</div></div>
        {!needsInvoiceReview(item) && !legacyJobCost(item) && <QuickBooksRetryControls policy={item.retryPolicy} nextAttemptAt={item.nextAttemptAt} disabled={busy !== "" || !status?.connection.connected} onRetry={confirmCorrection => run(`retry-${item.id}`, () => customFetch(`/api/quickbooks/queue/${item.id}/retry`, { method: "POST", responseType: "json", headers: { "Content-Type": "application/json" }, body: JSON.stringify(confirmCorrection ? { confirmCorrection: true } : {}) }), "Retry scheduled")} />}
        {item.status === "failed" && needsInvoiceReview(item) && reviewedInvoice(item)}
        {legacyJobCost(item) && <p className="text-sm text-muted-foreground">Use the job's reviewed time or receipt expense workflow before exporting.</p>}
      </div>)}
      {conflictsUnavailable && <p role="alert">Accounting conflicts could not be loaded. Refresh exceptions before recording a decision.</p>}
      {conflicts.length > 0 && <section aria-label="Accounting conflicts" className="space-y-3"><h3 className="font-semibold">Accounting conflicts</h3>
        {conflicts.map(conflict => <QuickBooksConflictReview key={`${conflict.id}-${conflict.version}`} conflict={conflict} disabled={busy !== "" || !status?.connection.connected} onResolve={(resolution, expectedVersion) => run(`conflict-${conflict.id}`, () => customFetch(`/api/quickbooks/conflicts/${conflict.id}/resolve`, { method: "POST", responseType: "json", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ resolution, expectedVersion, confirmReviewed: true }) }), "Review decision recorded; accounting reconciliation remains separate")} />)}
      </section>}
    </CardContent></Card>}
  </div>;
}
