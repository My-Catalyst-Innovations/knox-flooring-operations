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
import { EnabledSandboxStockItems, ProductionStockItems, type SandboxAccount } from "./SandboxStockItems";
import { QuickBooksQueueBrowser } from "./QuickBooksQueueBrowser";
import { QuickBooksStockReconciliation } from "./QuickBooksStockReconciliation";
import { QuickBooksProjectsCapability } from "./QuickBooksProjectsCapability";
import { QuickBooksQuantityPolicySettings, quickBooksItemQuantityEffect, quickBooksItemTypeLabel, type QuickBooksQuantityPolicy } from "./QuickBooksQuantityPolicy";
import { useOperation } from "@/lib/operations";
import { quickBooksAuthorizationDestination } from "@/lib/quickbooks-entry";
import { QuickBooksCustomerSettlements } from "./QuickBooksCustomerSettlements";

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
  warnings: string[];
  lastError?: string;
  createdAt: string;
  accountingReviewRequired?: boolean;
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
type DecisionReview = { savedDecision: "unreviewed" | "linked" | "ignored" | "other_company"; expectedMappingVersion: string; sourceFingerprint: string; savedCompany: { realmId: string | null; environment: string | null } | null };
type Candidate = DecisionReview & { entityType: string; localId: string; localName: string; matches: { id: string; name: string; confidence: string }[] };
const candidateKey = (candidate: Candidate) => `${candidate.entityType}:${candidate.localId}`;
type ReconciliationJob = { id: string; jobNumber: string; customerName: string };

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
  const [selectedDemo, setSelectedDemo] = useState<string[]>([]);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [reconciledJobs, setReconciledJobs] = useState<ReconciliationJob[]>();
  const [reconciledConnection, setReconciledConnection] = useState("");
  const [reconciledScope, setReconciledScope] = useState<{ realmId: string; environment: string }>();
  const [decisionMessages, setDecisionMessages] = useState<Record<string, string>>({});
  const [reviewingIgnored, setReviewingIgnored] = useState<string[]>([]);
  const [companyReplacements, setCompanyReplacements] = useState<string[]>([]);
  const [vendors, setVendors] = useState<SandboxVendor[]>([]);
  const [accounts, setAccounts] = useState<SandboxAccount[]>([]);
  const [catalog, setCatalog] = useState<QuickBooksCatalogItems>();
  const [quantityPolicy, setQuantityPolicy] = useState<QuickBooksQuantityPolicy>();
  const [policyRefresh, setPolicyRefresh] = useState(0);
  const [manualItem, setManualItem] = useState({ productId: "", itemId: "" });
  const [busy, setBusy] = useState("");
  const load = async () => {
    const [s, q] = await Promise.all([
      customFetch<Status>("/api/quickbooks/status", { responseType: "json" }),
      customFetch<QueueItem[]>("/api/quickbooks/queue", { responseType: "json" }),
    ]);
    setStatus(s);
    setQueue(q);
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
    const result = await customFetch<{ authorizationUrl: string }>("/api/quickbooks/connect", { responseType: "json" });
    const destination = quickBooksAuthorizationDestination(result.authorizationUrl);
    if (!destination) throw new Error("QuickBooks returned an unexpected authorization destination.");
    window.location.assign(destination);
  };
  const disconnect = async (retryRevocation = false) => {
    setBusy("disconnect");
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
  const reconcile = async () => {
    setCandidates([]);
    setDecisionMessages({}); setReviewingIgnored([]); setCompanyReplacements([]);
    setReconciledJobs(undefined);
    const result = await customFetch<{ candidates: Candidate[]; connectionId: string; realmId: string; environment: string; lists: { vendor: SandboxVendor[]; item: QuickBooksCatalogItem[]; account: SandboxAccount[] } }>("/api/quickbooks/reconcile", { method: "POST", responseType: "json" });
    const jobs = await jobIdentities.refetch();
    if (!jobs.isError && Array.isArray(jobs.data)) setReconciledJobs(jobs.data);
    setCandidates(result.candidates);
    setReconciledConnection(result.connectionId);
    setReconciledScope({ realmId: result.realmId, environment: result.environment });
    setVendors(result.lists.vendor);
    setAccounts(result.lists.account ?? []);
    setCatalog({ connectionId: result.connectionId, items: result.lists.item });
    setPolicyRefresh((value) => value + 1);
  };
  const scopeCurrent = !!status?.connection.connected && reconciledScope?.realmId === status.connection.realmId && reconciledScope?.environment === status.connection.environment;
  const decide = async (candidate: Candidate, decision: "link" | "ignore", quickbooksId = "") => {
    const key = candidateKey(candidate);
    if (!scopeCurrent || decisionMessages[key] || !/^[a-f0-9]{64}$/.test(candidate.expectedMappingVersion ?? "") || !/^[a-f0-9]{64}$/.test(candidate.sourceFingerprint ?? "")) return;
    if (candidate.entityType === "customer") {
      const job = reconciliationJob(candidate, reconciledJobs);
      if (!job || job.customerName !== candidate.localName) {
        toast({ title: "Refresh this job identity", description: "Import & reconcile again before changing this customer link.", variant: "destructive" });
        return;
      }
    }
    if (candidate.savedDecision === "other_company" && !companyReplacements.includes(key)) return;
    setBusy(`map-${candidate.localId}`);
    try {
      const saved = await customFetch<{ reconciliation: DecisionReview }>(`/api/quickbooks/entity-mappings/${candidate.entityType}/${candidate.localId}`, {
        method: "PUT", body: JSON.stringify({ decision, quickbooksId, connectionId: reconciledConnection, expectedMappingVersion: candidate.expectedMappingVersion, sourceFingerprint: candidate.sourceFingerprint, requestKey: crypto.randomUUID(), ...(companyReplacements.includes(key) ? { confirmCompanyReplacement: true } : {}) }), responseType: "json",
      });
      if (!saved.reconciliation || !/^[a-f0-9]{64}$/.test(saved.reconciliation.expectedMappingVersion)) throw new Error("The saved decision reply could not be verified.");
      setCandidates(value => value.map(item => candidateKey(item) !== key ? item : { ...item, ...saved.reconciliation, matches: decision === "link" ? [{ id: quickbooksId, name: candidate.matches.find(match => match.id === quickbooksId)?.name ?? `QuickBooks record ${quickbooksId}`, confidence: "exact" }] : item.matches }));
      setManualItem({ productId: "", itemId: "" }); setReviewingIgnored(value => value.filter(item => item !== key)); setCompanyReplacements(value => value.filter(item => item !== key));
      toast({ title: decision === "ignore" ? "Ignored decision saved" : "QuickBooks link saved" });
      if (candidate.entityType === "item") setPolicyRefresh(value => value + 1);
      try { await load(); } catch { toast({ title: "Decision saved", description: "The separate status refresh did not finish. Import & reconcile to review current records." }); }
    } catch (error) {
      const detail = error instanceof Error ? error.message : "The saved decision could not be confirmed.";
      setDecisionMessages(value => ({ ...value, [key]: `Decision not confirmed. Import & reconcile to read the saved decision before trying again. ${detail}` }));
      toast({ title: "Review the saved QuickBooks decision", description: detail, variant: "destructive" });
    } finally { setBusy(""); }
  };  const demoQueue = queue.filter((item) => item.payload?.demoSimulation).sort((a, b) => Number(a.payload?.flowStep ?? 0) - Number(b.payload?.flowStep ?? 0));
  const accountingEnabled = status?.connection.connected && invoiceAccounting.data?.enabled
    && invoiceAccounting.data.realmId === status.connection.realmId
    && invoiceAccounting.data.environment === status.connection.environment;
  const pendingDemo = demoQueue.filter((item) => item.status === "demo_pending");
  const completedDemo = demoQueue.filter((item) => item.status === "demo_completed");
  const markedUnresolvedRevocation = ["revocation_pending", "revocation_unknown", "revocation_failed"].includes(status?.connection.readinessStatus ?? "");
  const unresolvedRevocation = markedUnresolvedRevocation || status?.connection.status === "disconnected" && status.connection.readinessStatus !== "revocation_confirmed";
  const retryAvailable = status?.connection.revocationRetryAvailable ?? markedUnresolvedRevocation;
  const quantityPolicyReady = !!quantityPolicy && quantityPolicy.realmId === status?.connection.realmId && quantityPolicy.environment === status?.connection.environment;
  const quickBooksQuantities = quantityPolicyReady && quantityPolicy.mode === "qbo_quantities";
  const itemDetail = (id: string) => catalog?.connectionId === reconciledConnection ? catalog.items.find((item) => item.Id === id) : undefined;
  const itemEffect = (id: string) => {
    const item = itemDetail(id);
    return `${quickBooksItemTypeLabel(item?.Type)} · ${quickBooksItemQuantityEffect(item?.Type)}${item?.Active === false ? " · Inactive" : ""}`;
  };
  const itemLinkBlocked = (id: string) => {
    const item = itemDetail(id);
    return item?.Active === false || quantityPolicyReady && quantityPolicy.mode === "works_only" && item?.Type === "Inventory";
  };

  return <div className="space-y-4">
    <QuickBooksOAuthNotice />
    <Card>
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

    {status?.connection.connected && status.connection.realmId && status.connection.environment && <QuickBooksQuantityPolicySettings key={`quantity-setting:${status.connection.environment}:${status.connection.realmId}`} realmId={status.connection.realmId} environment={status.connection.environment} refreshKey={policyRefresh} onChanged={setQuantityPolicy} />}
    {status?.connection.realmId && status.connection.environment && <QuickBooksCustomerSettlements key={`customer-settlements:${status.connection.environment}:${status.connection.realmId}`} realmId={status.connection.realmId} environment={status.connection.environment} />}
    {status?.connection.connected && <InvoiceServiceMappings key={`invoice-services:${status.connection.environment}:${status.connection.realmId}`} catalog={catalog} />}
    {status?.connection.connected && quickBooksQuantities && status.connection.environment === "sandbox" && reconciledConnection &&
      <EnabledSandboxStockItems key={reconciledConnection} realmId={status.connection.realmId} connectionId={reconciledConnection} accounts={accounts} />}
    {status?.connection.connected && quickBooksQuantities && status.connection.environment === "production" && reconciledConnection &&
      <ProductionStockItems key={`${status.connection.realmId}:${reconciledConnection}`} realmId={status.connection.realmId} connectionId={reconciledConnection} accounts={accounts} />}
    {status?.connection.connected && quickBooksQuantities && status.connection.realmId && status.connection.environment &&
      <QuickBooksStockReconciliation key={`stock-comparison:${status.connection.environment}:${status.connection.realmId}`} realmId={status.connection.realmId} environment={status.connection.environment} />}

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
    {candidates.map(candidate => {
      const key = candidateKey(candidate), isCustomer = candidate.entityType === "customer";
      const job = isCustomer ? reconciliationJob(candidate, reconciledJobs) : undefined;
      const identityReady = !isCustomer || !!job && job.customerName === candidate.localName;
      const reviewReady = /^[a-f0-9]{64}$/.test(candidate.expectedMappingVersion ?? "") && /^[a-f0-9]{64}$/.test(candidate.sourceFingerprint ?? "");
      const ignored = candidate.savedDecision === "ignored", reviewing = reviewingIgnored.includes(key), replacement = companyReplacements.includes(key);
      const actionReady = identityReady && reviewReady && scopeCurrent && !decisionMessages[key] && (candidate.savedDecision !== "other_company" || replacement);
      return <div key={key} role="group" aria-label={isCustomer ? `Customer mapping for ${job?.jobNumber ?? "unverified job"}` : `Product mapping for ${candidate.localName}`} className="rounded-lg border p-3">
        <div className="font-medium">{job && <span>{job.jobNumber} · </span>}{candidate.localName} <span className="text-xs font-normal text-muted-foreground">({candidate.entityType})</span></div>
        {job && <a className="mt-1 inline-block text-sm underline" href={`/jobs/${encodeURIComponent(job.id)}`} target="_blank" rel="noopener noreferrer" aria-label={`Open ${job.jobNumber} in a new tab`}>Open job details (new tab)</a>}
        {isCustomer && !identityReady && <p role="status" className="mt-2 text-sm text-amber-700">{job ? "This job's customer changed after reconciliation." : "The exact job identity could not be verified."} Use Import &amp; reconcile again before changing its customer link.</p>}
        {!reviewReady && <p role="status">The saved decision version could not be verified. Import &amp; reconcile again before choosing a link or Ignore.</p>}
        {candidate.savedDecision === "linked" && <p className="mt-2 text-sm font-medium">Saved: Linked</p>}
        {ignored && <div className="mt-2 space-y-2 text-sm"><p className="font-medium">Saved: Ignored</p><p>This company has no linked QuickBooks record for this choice. Reimport keeps the saved Ignore; it does not approve an export.</p><Button size="sm" variant="outline" disabled={busy !== "" || !actionReady} onClick={() => setReviewingIgnored(value => reviewing ? value.filter(item => item !== key) : [...value, key])}>{reviewing ? "Keep ignored" : "Review ignored decision"}</Button></div>}
        {candidate.savedDecision === "other_company" && <div className="mt-2 space-y-2 text-sm"><p>A saved decision belongs to {candidate.savedCompany?.environment ?? "another environment"} company {candidate.savedCompany?.realmId ?? "unknown"}. It has not been applied to the connected company. Works retains one current mapping per record.</p><label className="flex items-start gap-2"><input type="checkbox" checked={replacement} disabled={busy !== "" || !identityReady || !scopeCurrent || !reviewReady || !!decisionMessages[key]} onChange={event => setCompanyReplacements(value => event.target.checked ? [...value, key] : value.filter(item => item !== key))} />I reviewed the company and intend to replace this record's single saved decision.</label></div>}
        {decisionMessages[key] && <p role="alert" className="mt-2 text-sm text-destructive">{decisionMessages[key]}</p>}
        {(!ignored || reviewing) && <>
          {candidate.entityType === "item" && <p className="mt-1 text-xs text-muted-foreground">Review how the QuickBooks item tracks stock before linking. Works physical stock is unchanged by the link. Off requires an active Non-inventory or Service item.</p>}
          <div className="mt-2 flex flex-wrap gap-2">{candidate.matches.map(match => <Button key={match.id} size="sm" variant="outline" disabled={busy !== "" || !actionReady || candidate.entityType === "item" && itemLinkBlocked(match.id)} onClick={() => void decide(candidate, "link", match.id)}>Link to {match.name} · {match.confidence}{candidate.entityType === "item" && ` · ${itemEffect(match.id)}`}</Button>)}
          {candidate.entityType === "item" && manualItem.productId !== candidate.localId && <Button size="sm" variant="ghost" disabled={busy !== "" || !actionReady} onClick={() => setManualItem({ productId: candidate.localId, itemId: "" })}>Link by item ID</Button>}
          {candidate.entityType === "item" && manualItem.productId === candidate.localId && <div className="space-y-1"><div className="flex gap-2"><Input className="h-8 w-36" aria-label={`Item ID for ${candidate.localName}`} value={manualItem.itemId} inputMode="numeric" maxLength={30} disabled={busy !== "" || !actionReady} onChange={event => setManualItem({ productId: candidate.localId, itemId: event.target.value })} /><Button size="sm" variant="outline" disabled={busy !== "" || !actionReady || !/^\d{1,30}$/.test(manualItem.itemId) || itemLinkBlocked(manualItem.itemId)} onClick={() => void decide(candidate, "link", manualItem.itemId)}>Confirm item link</Button></div>{manualItem.itemId && <p className="text-xs text-muted-foreground">{itemEffect(manualItem.itemId)}{!itemDetail(manualItem.itemId) && ". This item is absent from the imported catalog; its type and eligibility must be verified by QuickBooks before the link is saved."}{itemLinkBlocked(manualItem.itemId) && ". Choose an active item compatible with the saved company quantity choice."}</p>}</div>}
          {!ignored && <Button size="sm" variant="ghost" disabled={busy !== "" || !actionReady} onClick={() => void decide(candidate, "ignore")}>Ignore</Button>}
          {candidate.matches.length === 0 && <span className="self-center text-xs text-muted-foreground">No suggested link</span>}</div>
        </>}
      </div>;
    })}</CardContent></Card>}
    <QuickBooksQueueBrowser connected={!!status?.connection.connected} companyKey={`${status?.connection.environment ?? ""}:${status?.connection.realmId ?? ""}`} accountingEnabled={!!accountingEnabled} accounts={accounts} onChanged={load} />
  </div>;
}
