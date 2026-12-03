import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "wouter";
import { ApiError } from "@workspace/api-client-react";
import { ArrowDownToLine, ArrowLeft, ArrowLeftRight, ArrowUpFromLine, ClipboardCheck, PackageCheck, RotateCcw, Smartphone, Wifi, WifiOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CameraScanButton } from "@/components/inventory/CameraScanButton";
import { StockCounts } from "@/components/inventory/StockCounts";
import { useAuth } from "@/contexts/auth";
import { useStore } from "@/hooks/use-store";
import { useUnsavedChanges, useUnsavedForm } from "@/hooks/use-unsaved-changes";
import { currency, operation, useOperation, useRefreshOperations } from "@/lib/operations";
import { binName, binsInWarehouse, purchaseQuantity, type PurchaseOrder, type WarehouseBin } from "@/lib/purchasing";
import { inventoryRoles, warehouseName, type Warehouse, type WarehouseReservation, type WarehouseStockMovement, type WarehouseStockSummary, type WarehouseTransfer } from "@/lib/warehouse-inventory";
import { code128 } from "@/lib/warehouse-labels";
import { emptyPhoneForm, phoneActions, phoneActionLabels, phoneCommand, phoneQuantity, readPhoneRecovery, remainingReturn, writePhoneRecovery, type PhoneAction, type PhoneCommand, type PhoneForm, type PhoneTestKit, type PhoneTestKitState } from "@/lib/phone-warehouse";
import type { Job, Product } from "@/lib/types";

const fieldStyle = "min-h-12 w-full min-w-0 rounded-lg border border-input bg-background px-3 text-base disabled:opacity-60";
const icons = { receive: ArrowDownToLine, move: ArrowLeftRight, reserve: PackageCheck, issue: ArrowUpFromLine, return: RotateCcw, count: ClipboardCheck };
const descriptions: Record<PhoneAction, string> = {
  receive: "Record a delivery and its cost", move: "Change a shelf or warehouse", reserve: "Set material aside for a job",
  issue: "Send material and cost to a job", return: "Bring unused material back", count: "Count stock for owner review",
};
function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="block min-w-0 space-y-1.5 text-sm font-medium"><span>{label}</span>{children}</label>;
}
function useOnline() {
  const [online, setOnline] = useState(() => navigator.onLine !== false);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine !== false);
    window.addEventListener("online", update); window.addEventListener("offline", update);
    return () => { window.removeEventListener("online", update); window.removeEventListener("offline", update); };
  }, []);
  return online;
}
type CountSnapshot = { productId: string; warehouseId: string; binId: string | null; snapshotKey: string; bookedQuantity: number; unit: string };
type WorkflowProps = { action: PhoneAction; products: readonly Product[]; jobs: readonly Job[]; warehouses: readonly Warehouse[]; bins: readonly WarehouseBin[]; orders: readonly PurchaseOrder[]; unavailable: boolean; online: boolean; recoveryKey?: string | null; onExit(): void };

export function PhoneWarehouseWorkflow({ action, products, jobs, warehouses, bins, orders, unavailable, online, recoveryKey = null, onExit }: WorkflowProps) {
  const recovered = useRef(readPhoneRecovery(recoveryKey));
  const [form, setForm] = useState<PhoneForm>(() => recovered.current?.form ?? emptyPhoneForm());
  const [scanCode, setScanCode] = useState("");
  const [lookupBusy, setLookupBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [review, setReview] = useState<{ command: PhoneCommand; rows: [string, string][] } | undefined>(recovered.current?.review);
  const [uncertain, setUncertain] = useState(Boolean(recovered.current));
  const [snapshot, setSnapshot] = useState<CountSnapshot>();
  const inFlight = useRef(false);
  const lookupSequence = useRef(0);
  const request = useRef<{ body: string; key: string } | undefined>(recovered.current?.request);
  const refresh = useRefreshOperations();
  const changes = useUnsavedForm(true, form);
  useUnsavedChanges(uncertain || busy, () => false);
  const product = products.find(p => p.id === form.productId);
  const selectedJob = jobs.find(j => j.id === form.jobId);
  const warehouse = warehouses.find(w => w.id === form.warehouseId);
  const productRoles = form.productId ? inventoryRoles : [];
  const summaries = useOperation<WarehouseStockSummary[]>("/inventory/summary", inventoryRoles);
  const movementQuery = useOperation<WarehouseStockMovement[]>(`/inventory/movements?productId=${encodeURIComponent(form.productId)}`, productRoles);
  const reservationQuery = useOperation<WarehouseReservation[]>(`/inventory/reservations?productId=${encodeURIComponent(form.productId)}`, productRoles);
  const transferQuery = useOperation<WarehouseTransfer[]>(`/inventory/transfers?productId=${encodeURIComponent(form.productId)}`, productRoles);
  const movements = movementQuery.data ?? [];
  const reservations = reservationQuery.data ?? [];
  const summary = summaries.data?.find(s => s.productId === form.productId);
  const locationStock = summary?.locations.find(l => l.warehouseId === form.warehouseId);
  const stockUnavailable = unavailable || summaries.isError || summaries.isLoading || (Boolean(form.productId) && (movementQuery.isError || movementQuery.isLoading || reservationQuery.isError || reservationQuery.isLoading));
  const locked = busy || lookupBusy || !online || unavailable;
  const unverifiedTypedCode = Boolean(scanCode.trim() && scanCode.trim() !== form.labelCode);
  const openOrders = orders.filter(o => ["Ordered", "Partially received"].includes(o.status) && o.lines.some(l => l.productId === form.productId && l.receivedQuantity < l.quantity));
  const order = openOrders.find(o => o.id === form.orderId);
  const line = order?.lines.find(l => l.id === form.lineId);
  const matchingReservations = reservations.filter(r => r.status === "Active" && r.warehouseId === form.warehouseId && r.jobId === form.jobId);
  const issues = movements.filter(m => m.kind === "consume" && m.jobId === form.jobId && remainingReturn(m, movements) > 0);
  useEffect(() => () => { lookupSequence.current += 1; }, []);

  const change = (patch: Partial<PhoneForm>) => { setForm(current => ({ ...current, ...patch })); setError(""); setNotice(""); setReview(undefined); };
  const selectProduct = (id: string, labelCode = "", invalidateLookup = true) => {
    if (invalidateLookup) lookupSequence.current += 1;
    setForm({ ...emptyPhoneForm(), productId: id, labelCode });
    setSnapshot(undefined); setReview(undefined); setError(""); setNotice("");
  };
  async function lookup(code: string) {
    if (inFlight.current || !online || !code.trim()) return;
    if (changes.dirty && !changes.confirmDiscard()) return;
    const sequence = ++lookupSequence.current;
    setLookupBusy(true); setError(""); setNotice(""); setScanCode(code.trim());
    try {
      const found = await operation<{ productId: string; code: string; name: string; sku: string }>(`/inventory/resolve-code?${new URLSearchParams({ code: code.trim() })}`);
      if (sequence !== lookupSequence.current) return;
      const matched = products.find(p => p.id === found.productId && p.active && p.inventoryType === "Inventory");
      if (!matched) throw new Error("This code is not an active stocked product in the loaded catalog. Refresh or choose the correct product manually.");
      selectProduct(matched.id, found.code, false);
      setNotice(`Matched ${matched.name}. Review the product and quantity before saving.`);
    } catch (failure) {
      if (sequence !== lookupSequence.current) return;
      setForm(emptyPhoneForm()); setSnapshot(undefined); setReview(undefined);
      setError(failure instanceof Error ? failure.message : "The code could not be matched. Choose the product manually.");
    } finally { if (sequence === lookupSequence.current) setLookupBusy(false); }
  }
  function selectOrder(id: string) {
    const selected = openOrders.find(o => o.id === id);
    const lines = selected?.lines.filter(l => l.productId === form.productId && l.receivedQuantity < l.quantity) ?? [];
    change({ orderId: id, lineId: lines.length === 1 ? lines[0].id : "", warehouseId: selected?.warehouseId ?? "", binId: "", quantity: "" });
  }
  async function prepare(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current || locked || stockUnavailable || !product || !warehouse) return;
    setError(""); setNotice("");
    try {
      if (action === "count" && !snapshot) {
        inFlight.current = true; setBusy(true);
        const query = new URLSearchParams({ productId: product.id, warehouseId: warehouse.id });
        if (form.binId) query.set("binId", form.binId);
        setSnapshot(await operation<CountSnapshot>(`/inventory/stock-counts/snapshot?${query}`));
        return;
      }
      const rows: [string, string][] = [["Action", phoneActionLabels[action]], ["Product", `${product.name} · ${product.sku}`], ["Warehouse", warehouse.name], ["Bin", binName(bins, form.binId || null)]];
      let command: PhoneCommand;
      if (action === "count") {
        if (!snapshot) return;
        const countedQuantity = phoneQuantity(form.quantity, true);
        const difference = Number((countedQuantity - snapshot.bookedQuantity).toFixed(6));
        if (difference !== 0 && !form.reason.trim()) throw new Error("Explain the difference before submitting this count.");
        command = { path: "/inventory/stock-counts", method: "POST", body: { productId: snapshot.productId, warehouseId: snapshot.warehouseId, binId: snapshot.binId, snapshotKey: snapshot.snapshotKey, countedQuantity, reason: "count", note: form.reason.trim() }, result: "Count saved for owner review. Stock changes only after owner reconciliation." };
        rows.push(["Booked at start", `${purchaseQuantity(snapshot.bookedQuantity)} ${product.unit}`], ["Counted", `${purchaseQuantity(countedQuantity)} ${product.unit}`], ["Difference", `${purchaseQuantity(difference)} ${product.unit}`]);
      } else {
        command = phoneCommand(action, form, { orders, reservations, movements });
        rows.push(["Quantity", `${purchaseQuantity(Number(form.quantity))} ${product.unit}`]);
      }
      if (action === "receive") {
        rows.push(["Receipt", form.receiptMode === "order" ? order?.orderNumber ?? "" : "Stock receipt without a purchase order"], ["Unit cost", currency(Number(form.receiptMode === "order" ? line?.unitCost : form.unitCost))]);
      }
      if (["reserve", "issue", "return"].includes(action)) rows.push(["Job", jobs.find(j => j.id === form.jobId)?.jobNumber ?? form.jobId]);
      if (action === "issue") rows.push(["Issue type", form.reservationId ? "Whole selected reservation" : "Unreserved available stock"]);
      if (action === "return") rows.push(["Original issue", form.issueId]);
      if (action === "move") rows.push(["Destination", `${warehouseName(warehouses, form.destinationWarehouseId)} · ${form.destinationWarehouseId === form.warehouseId ? binName(bins, form.destinationBinId || null) : "In transit until received"}`]);
      const savedReference = action === "count" ? command.body.note : command.body.reason ?? command.body.reference;
      if (typeof savedReference === "string" && savedReference.trim()) rows.push(["Reference", savedReference]);
      setReview({ command, rows });
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Review the entered information."); }
    finally { inFlight.current = false; setBusy(false); }
  }
  async function saveReview() {
    if (!review || inFlight.current || locked || stockUnavailable) return;
    inFlight.current = true; setBusy(true); setError("");
    const { command } = review;
    let sent = false;
    try {
      const body = JSON.stringify({ path: command.path, method: command.method, ...command.body });
      if (request.current?.body !== body) request.current = { body, key: crypto.randomUUID() };
      try { writePhoneRecovery(recoveryKey, { version: 1, action, form, review, request: request.current }); }
      catch { throw new Error("This browser could not preserve a recovery record. Enable session storage before saving inventory."); }
      sent = true;
      await operation(command.path, command.method, command.method === "POST" ? { ...command.body, idempotencyKey: request.current.key } : command.body);
      try { writePhoneRecovery(recoveryKey, null); } catch { /* A retained recovery replays the same request safely. */ }
      request.current = undefined;
      setUncertain(false);
      const cleared = { ...form, quantity: "", reason: "", issueId: "", reservationId: "", labelCode: "" };
      setForm(cleared); setScanCode(""); changes.reset(cleared); setReview(undefined); setSnapshot(undefined); setNotice(command.result);
      try { await refresh(); }
      catch { setError("The action was saved, but balances could not refresh. Retry data; do not enter the transaction again."); }
    } catch (failure) {
      const definiteRejection = !uncertain && (!sent || (failure instanceof ApiError && failure.status >= 400 && failure.status < 500 && ![408, 429].includes(failure.status)));
      if (definiteRejection) { try { writePhoneRecovery(recoveryKey, null); } catch { /* No write was acknowledged. */ } }
      else setUncertain(true);
      setError(failure instanceof Error ? failure.message : "The save could not be confirmed. Retry this same action before starting another.");
    }
    finally { inFlight.current = false; setBusy(false); }
  }
  async function receiveTransfer(transfer: WarehouseTransfer) {
    if (inFlight.current || locked) return;
    setReview({ command: { path: `/inventory/transfers/${encodeURIComponent(transfer.id)}/receive`, method: "POST", body: { destinationBinId: null }, result: "Transfer received into the destination warehouse's unbinned stock." }, rows: [["Action", "Receive transfer"], ["Product", product?.name ?? ""], ["Quantity", `${purchaseQuantity(transfer.quantity)} ${product?.unit ?? ""}`], ["Destination", `${warehouseName(warehouses, transfer.destinationWarehouseId)} · Unbinned`]] });
  }
  function leave() { if (!inFlight.current && !lookupBusy && !uncertain && changes.confirmDiscard()) onExit(); }
  const binOptions = (warehouseId: string) => <><option value="">Unbinned</option>{binsInWarehouse(bins, warehouseId).map(b => <option key={b.id} value={b.id}>{b.code}</option>)}</>;
  const warehouseOptions = <><option value="">Choose a warehouse</option>{warehouses.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}</>;
  return <section aria-label={`${phoneActionLabels[action]} inventory`} className="space-y-4">
    <Button type="button" variant="outline" className="min-h-12" disabled={busy || lookupBusy || uncertain} onClick={leave}><ArrowLeft className="mr-2 h-4 w-4" />Change task</Button>
    <div><h2 className="text-xl font-semibold">{phoneActionLabels[action]} inventory</h2><p className="mt-1 text-sm text-muted-foreground">{descriptions[action]}. Select locations by name; a printed label is optional.</p></div>
    {notice && <p role="status" className="rounded-xl border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-950">{notice}</p>}
    {error && <p role="alert" className="rounded-xl border border-red-300 bg-red-50 p-3 text-sm text-red-950">{error}</p>}
    {uncertain && <p role="alert" className="rounded-xl border border-amber-400 bg-amber-50 p-3 text-sm text-amber-950">This save has not been confirmed. Keep its details unchanged and retry the same action below. The recovery record is retained in this browser tab so a reload can resume safely.</p>}
    {stockUnavailable && <p role="status" className="text-sm text-muted-foreground">Inventory data is loading or unavailable. <Button type="button" variant="link" onClick={() => void refresh()}>Retry data</Button></p>}
    {review ? <section aria-label="Review warehouse action" className="space-y-4 rounded-xl border bg-card p-4">
      <h3 className="text-lg font-semibold">Review before saving</h3><dl className="space-y-3">{review.rows.map(([title, value]) => <div key={title}><dt className="text-xs text-muted-foreground">{title}</dt><dd className="break-words text-base font-medium">{value}</dd></div>)}</dl>
      <p className="text-sm text-muted-foreground">This saves a real inventory record in the current workspace. Scanning alone never changes stock.</p>
      <div className="grid grid-cols-2 gap-3"><Button className="min-h-12" variant="outline" disabled={busy || uncertain} onClick={() => setReview(undefined)}>Back to edit</Button><Button className="min-h-12" disabled={locked || stockUnavailable} onClick={() => void saveReview()}>{busy ? "Saving…" : "Confirm and save"}</Button></div>
    </section> : <form onSubmit={prepare} className="space-y-4 rounded-xl border bg-card p-4">
      <fieldset disabled={locked} className="min-w-0 space-y-4">
        {!snapshot && <>
          <Field label="Scan or type a product code"><Input className={fieldStyle} autoCapitalize="none" autoCorrect="off" value={scanCode} maxLength={200} onChange={e => setScanCode(e.target.value)} onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); void lookup(scanCode); } }} /></Field>
          <div className="flex flex-wrap gap-2"><CameraScanButton disabled={locked} onScan={code => void lookup(code)} /><Button type="button" variant="outline" className="min-h-12" disabled={locked || !scanCode.trim()} onClick={() => void lookup(scanCode)}>{lookupBusy ? "Matching…" : "Find code"}</Button></div>
          {unverifiedTypedCode && <p className="text-sm text-amber-800 dark:text-amber-300">Select Find code to verify this code, or clear it and choose the product manually.</p>}
          <Field label="Or choose a product"><select className={fieldStyle} value={form.productId} required onChange={e => { if (changes.confirmDiscard()) { selectProduct(e.target.value); setScanCode(""); } }}><option value="">Choose a stocked product</option>{products.map(p => <option key={p.id} value={p.id}>{p.sku || "No SKU"} · {p.name}</option>)}</select></Field>
        </>}
        {product && <>
          <div className="rounded-lg bg-muted/50 p-3 text-sm"><p className="font-semibold break-words">{product.name} · {product.sku}</p><p className="mt-1">Stock unit: <strong>{product.unit}</strong></p><p className="mt-1">{summary ? `${purchaseQuantity(summary.onHand)} on hand · ${purchaseQuantity(summary.reserved)} reserved · ${purchaseQuantity(summary.available)} available` : "Checking saved balances…"}</p>{form.labelCode && <p className="mt-1 break-all">Verified code: {form.labelCode}</p>}</div>
          {action === "receive" && <>
            <Field label="Receipt source"><select className={fieldStyle} value={form.receiptMode} onChange={e => change({ receiptMode: e.target.value as PhoneForm["receiptMode"], orderId: "", lineId: "", warehouseId: "", binId: "", quantity: "" })}><option value="order">Purchase order delivery</option><option value="stock">Stock receipt without a purchase order</option></select></Field>
            {form.receiptMode === "order" && <><Field label="Purchase order"><select className={fieldStyle} value={form.orderId} required onChange={e => selectOrder(e.target.value)}><option value="">Choose an outstanding order</option>{openOrders.map(o => <option key={o.id} value={o.id}>{o.orderNumber} · {o.supplier}</option>)}</select></Field>{!openOrders.length && <p className="text-sm">No outstanding order for this product. Prepare the practice kit or create a <Link className="underline" href="/inventory/purchase-orders">purchase order</Link>.</p>}{order && <Field label="Purchase order line"><select className={fieldStyle} value={form.lineId} required onChange={e => change({ lineId: e.target.value, quantity: "" })}><option value="">Choose a line</option>{order.lines.filter(l => l.productId === product.id && l.receivedQuantity < l.quantity).map(l => <option key={l.id} value={l.id}>{purchaseQuantity(l.quantity - l.receivedQuantity)} {l.unit} outstanding · {currency(Number(l.unitCost))} each</option>)}</select></Field>}</>}
            {form.receiptMode === "stock" && <Field label={`Acquisition cost per ${product.unit}`}><Input className={fieldStyle} inputMode="decimal" required maxLength={19} value={form.unitCost} onChange={e => change({ unitCost: e.target.value })} /></Field>}
          </>}
          <Field label={action === "move" ? "Source warehouse" : "Warehouse"}><select className={fieldStyle} required value={form.warehouseId} disabled={!!snapshot || (action === "receive" && form.receiptMode === "order")} onChange={e => change({ warehouseId: e.target.value, binId: "", reservationId: "" })}>{warehouseOptions}</select></Field>
          {form.warehouseId && action !== "reserve" && <Field label={action === "move" ? "Source bin" : action === "return" ? "Return to bin" : "Bin"}><select className={fieldStyle} value={form.binId} disabled={!!snapshot || !!reservations.find(r => r.id === form.reservationId)?.stagedBinId} onChange={e => change({ binId: e.target.value })}>{binOptions(form.warehouseId)}</select></Field>}
          {locationStock && <p className="text-sm text-muted-foreground">At this warehouse: {purchaseQuantity(locationStock.onHand)} on hand · {purchaseQuantity(locationStock.available)} available {product.unit}.</p>}
          {action === "move" && <><Field label="Destination warehouse"><select className={fieldStyle} value={form.destinationWarehouseId} required onChange={e => change({ destinationWarehouseId: e.target.value, destinationBinId: "" })}>{warehouseOptions}</select></Field>{form.destinationWarehouseId === form.warehouseId && form.warehouseId && <Field label="Destination bin"><select className={fieldStyle} value={form.destinationBinId} onChange={e => change({ destinationBinId: e.target.value })}>{binOptions(form.warehouseId)}</select></Field>}{form.destinationWarehouseId && form.destinationWarehouseId !== form.warehouseId && <p className="text-sm">A warehouse transfer stays in transit until you confirm arrival below. It does not create job consumption.</p>}</>}
          {["reserve", "issue", "return"].includes(action) && <Field label="Job"><select className={fieldStyle} required value={form.jobId} onChange={e => change({ jobId: e.target.value, issueId: "", reservationId: "" })}><option value="">Choose a job</option>{jobs.map(j => <option key={j.id} value={j.id}>{j.jobNumber} · {j.customerName}</option>)}</select></Field>}
          {selectedJob && typeof selectedJob.trackedMaterialCost === "number" && <p className="rounded-lg bg-muted/50 p-3 text-sm">Saved job material cost: <strong>{currency(selectedJob.trackedMaterialCost)}</strong> · <Link className="underline" href={`/jobs/${encodeURIComponent(selectedJob.id)}`}>View job</Link></p>}
          {action === "issue" && form.jobId && <Field label="Reservation to issue"><select className={fieldStyle} value={form.reservationId} onChange={e => { const reservation = matchingReservations.find(r => r.id === e.target.value); change({ reservationId: e.target.value, quantity: reservation ? String(reservation.quantity) : "", ...(reservation?.stagedBinId ? { binId: reservation.stagedBinId } : {}) }); }}><option value="">Use unreserved available stock</option>{matchingReservations.map(r => <option key={r.id} value={r.id}>{purchaseQuantity(r.quantity)} {product.unit} reserved{r.stagedBinId ? ` · ${binName(bins, r.stagedBinId)}` : ""}</option>)}</select></Field>}
          {action === "return" && <Field label="Original job issue"><select className={fieldStyle} required value={form.issueId} onChange={e => change({ issueId: e.target.value, quantity: "" })}><option value="">Choose the original issue</option>{issues.map(m => <option key={m.id} value={m.id}>{new Date(m.createdAt).toLocaleDateString()} · {purchaseQuantity(remainingReturn(m, movements))} {product.unit} returnable · {m.reason}</option>)}</select></Field>}
          {snapshot && <><p className="rounded-lg bg-muted p-3 text-sm">Booked at count start: <strong>{purchaseQuantity(snapshot.bookedQuantity)} {snapshot.unit}</strong>. Enter what you physically count.</p><Button type="button" variant="outline" className="min-h-12" onClick={() => { setSnapshot(undefined); change({ quantity: "", reason: "" }); }}>Restart count with fresh balance</Button></>}
          {(action !== "count" || snapshot) && <><Field label={`${action === "count" ? "Counted quantity" : "Quantity"} (${product.unit})`}><Input className={fieldStyle} type="number" inputMode="decimal" min={action === "count" ? "0" : "0.000001"} max="1000000" step="0.000001" required value={form.quantity} disabled={action === "issue" && !!form.reservationId} onChange={e => change({ quantity: e.target.value })} /></Field>{action !== "reserve" && !(action === "issue" && form.reservationId) && <Field label={action === "count" ? "Count note (required if different)" : "Reference or reason"}><Input className={fieldStyle} maxLength={action === "count" ? 500 : 200} value={form.reason} onChange={e => change({ reason: e.target.value })} /></Field>}</>}
          {action === "count" && <p className="text-sm text-muted-foreground">Counts are submitted for owner review. They never silently overwrite stock.</p>}
        </>}
      </fieldset>
      <Button type="submit" className="min-h-12 w-full text-base" disabled={locked || stockUnavailable || unverifiedTypedCode || !product || !warehouse}>{busy ? "Loading…" : action === "count" && !snapshot ? "Start count" : "Review action"}</Button>
    </form>}
    {action === "move" && product && <section aria-label="Transfers awaiting arrival" className="space-y-3"><h3 className="font-semibold">Transfers awaiting arrival</h3>{transferQuery.isError && <p role="alert">Transfers could not load. Refresh before receiving a transfer.</p>}{(transferQuery.data ?? []).filter(t => t.status === "In transit").map(t => <article key={t.id} className="space-y-2 rounded-xl border bg-card p-3 text-sm"><p>{warehouseName(warehouses, t.sourceWarehouseId)} → {warehouseName(warehouses, t.destinationWarehouseId)}</p><p>{purchaseQuantity(t.quantity)} {product.unit}</p><Button className="min-h-12" type="button" variant="outline" disabled={locked || !!review} onClick={() => void receiveTransfer(t)}>Receive transfer</Button></article>)}{!transferQuery.isLoading && !transferQuery.isError && !(transferQuery.data ?? []).some(t => t.status === "In transit") && <p className="text-sm text-muted-foreground">No transfers awaiting arrival for this product.</p>}</section>}
    {action === "count" && warehouse && <StockCounts warehouse={warehouse} bins={binsInWarehouse(bins, warehouse.id)} products={products} productsUnavailable={unavailable} jobs={jobs} />}
    <p className="text-sm text-muted-foreground">For individually tracked rolls or remnants, use <Link href="/inventory/physical-pieces" className="underline">Rolls & remnants</Link> and select the specific piece.</p>
  </section>;
}

export function PhoneTestLabels({ state }: { state: PhoneTestKitState }) {
  if (!state.kit) return null;
  return <details className="rounded-xl border bg-card p-4"><summary className="min-h-10 cursor-pointer font-semibold">Practice barcodes and test instructions</summary><div className="mt-3 space-y-4">
    <p className="text-sm">These codes are fictional. Open this panel on your computer and scan its screen with your iPhone. If you only have one phone, choose the product or type its code instead. No printer is needed.</p>
    {state.kit.products.map(product => { const barcode = code128(product.barcode); return <article key={product.id} className="min-w-0 space-y-2 rounded-xl border bg-white p-4 text-slate-950"><p className="text-xs font-semibold uppercase tracking-wider">Practice product</p><h3 className="font-semibold break-words">{product.name}</h3>{barcode && <svg role="img" aria-label={`Practice barcode ${product.barcode}`} viewBox={`0 0 ${barcode.width} ${barcode.height}`} className="h-auto min-h-16 w-full max-w-xl bg-white" shapeRendering="crispEdges"><path d={barcode.path} fill="black" /></svg>}<p className="break-all font-mono text-base">{product.barcode}</p><p className="break-words text-sm">Internal SKU: {product.sku}<br />Manufacturer part: {product.manufacturerPartNumber}<br />Supplier code: {product.supplierSku}</p></article>; })}
    <ol className="list-decimal space-y-2 pl-5 text-sm"><li>Receive 50 boxes on {state.kit.purchaseOrder.orderNumber} at $48 per box into the receiving bin.</li><li>Move those 50 boxes to the other bin in {state.kit.warehouse.name}.</li><li>Reserve 30 boxes for job {state.kit.job.jobNumber}.</li><li>Issue that reservation from the bin holding the stock. Expect 20 boxes on hand and $1,440 job material cost.</li><li>Return 2 boxes against the saved issue. Expect 22 boxes and $1,344 net job material cost.</li><li>Count 22 boxes in that bin, submit, and have the owner confirm the count.</li></ol>
    <p className="text-sm text-muted-foreground">Use the second product for a wrong-product scan. Starting this kit again reopens the same records; it does not reset completed transactions.</p>
  </div></details>;
}

export function PhonePracticeResults({ kit }: { kit: PhoneTestKit }) {
  const job = useOperation<Pick<Job, "trackedMaterialCost">>(`/jobs/${encodeURIComponent(kit.job.id)}`, inventoryRoles);
  const stock = useOperation<WarehouseStockSummary[]>("/inventory/summary", inventoryRoles);
  const refresh = useRefreshOperations();
  const product = kit.products[0];
  const balance = stock.isError ? undefined : stock.data?.find(row => row.productId === product?.id);
  const materialCost = job.isError ? undefined : job.data?.trackedMaterialCost;
  return <section aria-label="Saved practice results" className="space-y-3 rounded-xl border bg-card p-4">
    <h2 className="font-semibold">Saved practice results</h2>
    <p className="text-sm text-muted-foreground">Current records for {kit.job.jobNumber}. These values stay visible when you change warehouse tasks.</p>
    <dl className="grid grid-cols-2 gap-3">
      <div className="min-w-0 rounded-lg bg-muted/50 p-3"><dt className="text-xs text-muted-foreground">Practice LVP on hand</dt><dd className="mt-1 break-words text-xl font-semibold">{balance ? `${purchaseQuantity(balance.onHand)} ${product.unit}` : stock.isLoading ? "Loading…" : "Unavailable"}</dd></div>
      <div className="min-w-0 rounded-lg bg-muted/50 p-3"><dt className="text-xs text-muted-foreground">Net job material cost</dt><dd className="mt-1 break-words text-xl font-semibold">{typeof materialCost === "number" ? currency(materialCost) : job.isLoading ? "Loading…" : "Not available yet"}</dd></div>
    </dl>
    {(job.isError || stock.isError) && <p role="alert" className="text-sm text-destructive">Saved practice totals could not refresh. Existing transactions remain saved.</p>}
    <div className="flex flex-wrap items-center gap-3"><Button type="button" className="min-h-11" variant="outline" onClick={() => void refresh()}>Refresh saved totals</Button><Link className="inline-flex min-h-11 items-center text-sm text-primary underline" href={`/jobs/${encodeURIComponent(kit.job.id)}`}>View practice job</Link></div>
  </section>;
}

export default function PhoneWarehouse() {
  const { user } = useAuth();
  const { products, jobs, queryState } = useStore();
  const online = useOnline();
  const recoveryKey = user?.id ? `catalyst-phone-warehouse:${user.id}` : null;
  const [action, setAction] = useState<PhoneAction | undefined>(() => readPhoneRecovery(recoveryKey)?.action);
  const [preparing, setPreparing] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const refresh = useRefreshOperations();
  const warehouses = useOperation<Warehouse[]>("/inventory/warehouses", inventoryRoles);
  const bins = useOperation<WarehouseBin[]>("/inventory/bins", inventoryRoles);
  const orders = useOperation<PurchaseOrder[]>("/inventory/purchase-orders", inventoryRoles);
  const kit = useOperation<PhoneTestKitState>("/inventory/phone-test-kit", inventoryRoles);
  const allowed = Boolean(user && inventoryRoles.includes(user.role));
  const canPrepare = user?.role === "owner" && !user.previewRole && (!user.actualRole || user.actualRole === "owner");
  const stockProducts = products.filter(p => p.active && p.inventoryType === "Inventory");
  const unavailable = Boolean(queryState.products.error || queryState.products.isLoading || queryState.jobs.error || queryState.jobs.isLoading || warehouses.isError || warehouses.isLoading || bins.isError || bins.isLoading || orders.isError || orders.isLoading);
  async function prepareKit() {
    if (inFlight.current || !online || !canPrepare || !kit.data?.available) return;
    inFlight.current = true; setPreparing(true); setError("");
    try { await operation("/inventory/phone-test-kit", "POST", {}); await refresh(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : "The practice kit could not be prepared."); }
    finally { inFlight.current = false; setPreparing(false); }
  }
  if (!allowed) return <p role="alert">Warehouse Mode is available to owner and operations accounts.</p>;
  return <div className="mx-auto w-full min-w-0 max-w-2xl space-y-5 pb-8" data-training-id="phone-warehouse">
    <header className="space-y-2"><div className="flex items-center gap-2"><Smartphone className="h-6 w-6 text-primary" /><h1 className="text-2xl font-semibold">Warehouse Mode</h1></div><p className="text-sm text-muted-foreground">Receive, move, reserve, issue, return, and count from your phone. Use your camera or choose records by name.</p></header>
    <p role="status" className={`flex items-center gap-2 rounded-xl border p-3 text-sm ${online ? "bg-muted/40" : "border-amber-400 bg-amber-50 text-amber-950"}`}>{online ? <Wifi className="h-4 w-4 shrink-0" /> : <WifiOff className="h-4 w-4 shrink-0" />}{online ? "Connection required. Every saved action is checked by the server." : "You are offline. Keep this screen open and reconnect before saving; no offline stock changes are queued."}</p>
    {!action && <>
      <div className="grid grid-cols-2 gap-3" aria-label="Warehouse tasks">{phoneActions.map(value => { const Icon = icons[value]; return <button key={value} type="button" aria-label={phoneActionLabels[value]} onClick={() => setAction(value)} className="min-h-32 rounded-2xl border bg-card p-4 text-left transition-colors hover:border-primary hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"><Icon className="mb-3 h-6 w-6 text-primary" /><span className="block text-lg font-semibold">{phoneActionLabels[value]}</span><span className="mt-1 block text-sm text-muted-foreground">{descriptions[value]}</span></button>; })}</div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {kit.isError && <p role="alert" className="text-sm">Practice setup status could not load. <Button variant="link" onClick={() => void kit.refetch()}>Retry</Button></p>}
      {kit.data && <section className="space-y-3 rounded-xl border bg-card p-4"><h2 className="font-semibold">Start with fictional inventory</h2><p className="text-sm text-muted-foreground">The practice kit provides sample SKUs, manufacturer codes, screen-scannable barcodes, two locations, a job, and a 50-box purchase order. It starts with zero stock so you perform the workflow.</p>{kit.data.kit ? <p className="text-sm">Practice kit ready: {kit.data.kit.purchaseOrder.orderNumber} · {kit.data.kit.job.jobNumber}</p> : kit.data.available && canPrepare ? <Button className="min-h-12 w-full" disabled={preparing || !online} onClick={() => void prepareKit()}>{preparing ? "Preparing…" : "Prepare practice inventory"}</Button> : <p className="text-sm">{kit.data.reason || (canPrepare ? "Practice inventory is unavailable in this workspace." : "Ask the owner to prepare the practice inventory.")}</p>}{!kit.data.available && kit.data.practiceUrl && <a className="inline-flex min-h-12 items-center font-medium text-primary underline" href={kit.data.practiceUrl}>Open the isolated practice workspace</a>}</section>}
      {!unavailable && !stockProducts.length && <p className="rounded-xl border border-dashed p-4 text-sm">No stocked products yet. Prepare practice inventory in the isolated practice workspace, or add your reviewed products in <Link className="underline" href="/inventory">Inventory</Link>.</p>}
    </>}
    {action && <PhoneWarehouseWorkflow key={`${user?.id}-${action}`} action={action} products={stockProducts} jobs={jobs} warehouses={warehouses.data ?? []} bins={bins.data ?? []} orders={orders.data ?? []} unavailable={unavailable} online={online} recoveryKey={recoveryKey} onExit={() => setAction(undefined)} />}
    {kit.data?.kit && <><PhonePracticeResults kit={kit.data.kit} /><PhoneTestLabels state={kit.data} /></>}
    <div className="flex flex-wrap gap-4 text-sm"><Link href="/inventory" className="inline-flex min-h-11 items-center text-primary underline">Full inventory</Link><Link href="/inventory/bins" className="inline-flex min-h-11 items-center text-primary underline">Locations and count history</Link></div>
  </div>;
}
