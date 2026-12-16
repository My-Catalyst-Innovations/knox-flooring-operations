import { useRef, useState, type FormEvent } from "react";
import { CameraScanButton } from "@/components/inventory/CameraScanButton";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useUnsavedForm } from "@/hooks/use-unsaved-changes";
import { operation } from "@/lib/operations";
import {
  binsInWarehouse,
  inventorySelect,
  purchaseOrdersPath,
  purchaseQuantity,
  purchaseUnitCostPattern,
  useInventoryRequestKey,
  type PurchaseOrder,
  type PurchaseReceipt,
  type PurchaseReceiptDestination,
  type PurchaseReceiptScanMatch,
  type WarehouseBin,
} from "@/lib/purchasing";
import type { Job } from "@/lib/types";

type ReceiptRow = { key: number; lineId: string; quantity: string; binId: string; unitCost: string; destination?: PurchaseReceiptDestination };
type ReceiptDamage = { quantity: string; note: string };
type ReceiptLine = {
  lineId: string;
  quantity: number;
  binId: string | null;
  unitCost?: string;
  damagedQuantity?: number;
  damageNote?: string;
  destination?: PurchaseReceiptDestination;
  labelCode?: string;
};
type ScannedLine = { code: string; lineId: string };
const destinationKey = (line: ReceiptLine) => JSON.stringify([
  line.binId,
  line.destination?.kind ?? "stock",
  line.destination && line.destination.kind !== "stock" ? line.destination.jobId : null,
]);
const balance = (quantity: number, received: number) => Number((quantity - received).toFixed(6));

export function PurchaseOrderReceiving({ order, warehouse, bins, binsUnavailable, jobs, onClose, onReceived }: {
  order: PurchaseOrder;
  warehouse: string;
  bins: readonly WarehouseBin[];
  binsUnavailable: boolean;
  jobs: readonly Pick<Job, "id" | "jobNumber" | "customerName" | "status">[];
  onClose(): void;
  onReceived(result: { order: PurchaseOrder; receipt: PurchaseReceipt }): void;
}) {
  const outstanding = order.lines.filter((line) => balance(line.quantity, line.receivedQuantity) > 0);
  const [rows, setRows] = useState<ReceiptRow[]>(() => outstanding.map((line, key) => ({ key, lineId: line.id, quantity: "", binId: "", unitCost: "" })));
  const [damage, setDamage] = useState<Record<string, ReceiptDamage>>({});
  const [revision] = useState(order.revision);
  const [reference, setReference] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [scanCodes, setScanCodes] = useState<Record<string, string>>({});
  const [highlightedLine, setHighlightedLine] = useState<string>();
  const scanLookup = useRef<AbortSignal | undefined>(undefined);
  const pendingScan = useRef<ScannedLine | undefined>(undefined);
  const focusLine = useRef<string | undefined>(undefined);
  const receiptForm = useRef<HTMLFormElement>(null);
  const inFlight = useRef(false);
  const nextKey = useRef(rows.length);
  const requestKey = useInventoryRequestKey();
  const changes = useUnsavedForm(true, { rows, reference, damage });
  const options = binsInWarehouse(bins, order.warehouseId);
  const activeJobs = jobs.filter((job) => job.status !== "Completed" && job.status !== "Invoiced");
  const maxSplits = (options.length + 1) * (1 + 2 * activeJobs.length);
  const hasDelivery = rows.some((row) => Number(row.quantity) > 0) || Object.values(damage).some((row) => Number(row.quantity) > 0);

  function changeRow(key: number, changed: Partial<ReceiptRow>) {
    setRows((current) => current.map((row) => row.key === key ? { ...row, ...changed } : row));
  }

  async function validateScan(code: string, signal: AbortSignal) {
    pendingScan.current = undefined;
    scanLookup.current = signal;
    let match: PurchaseReceiptScanMatch;
    try {
      match = await operation<PurchaseReceiptScanMatch>(
        `${purchaseOrdersPath}/${encodeURIComponent(order.id)}/receive/scan`, "POST", { code }, signal,
      );
    } catch {
      throw new Error("This barcode could not be matched to a line on this purchase order. Check the label or fill in the receipt line manually.");
    }
    if (signal.aborted || scanLookup.current !== signal) throw new Error("This barcode check was cancelled.");
    const line = outstanding.find((item) => item.id === match.lineId && item.productId === match.productId);
    const remaining = line && balance(line.quantity, line.receivedQuantity);
    if (!line || remaining !== match.remainingQuantity) {
      throw new Error("The purchase order changed or this barcode no longer matches an outstanding line. Reopen receiving to check the order, or try another label.");
    }
    pendingScan.current = { code, lineId: line.id };
    return {
      title: line.productName,
      description: `${line.sku} · ${purchaseQuantity(remaining)} ${line.unit} remaining. Confirm to find the line, then count the delivery and choose where it goes.`,
    };
  }

  function confirmScan(code: string) {
    const scan = pendingScan.current;
    pendingScan.current = undefined;
    if (!scan || scan.code !== code || inFlight.current) return;
    setScanCodes((current) => ({ ...current, [scan.lineId]: scan.code }));
    setHighlightedLine(scan.lineId);
    focusLine.current = scan.lineId;
  }

  function focusScannedQuantity(event: Event) {
    const lineId = focusLine.current;
    focusLine.current = undefined;
    const fields = receiptForm.current?.querySelectorAll<HTMLInputElement>("input[data-receipt-line]");
    const quantity = Array.from(fields ?? []).find((field) => field.dataset.receiptLine === lineId);
    if (quantity && !quantity.matches(":disabled")) {
      event.preventDefault();
      quantity.focus();
    }
  }

  function clearScan(lineId: string) {
    setScanCodes((current) => Object.fromEntries(Object.entries(current).filter(([id]) => id !== lineId)));
    if (highlightedLine === lineId) setHighlightedLine(undefined);
  }

  function close() {
    if (!inFlight.current && changes.confirmDiscard()) onClose();
  }

  function changeDamage(lineId: string, changed: Partial<ReceiptDamage>) {
    setDamage((current) => ({ ...current, [lineId]: { ...(current[lineId] ?? { quantity: "", note: "" }), ...changed } }));
  }

  async function receive(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current || binsUnavailable) return;
    setError("");
    const lines: ReceiptLine[] = rows.filter((row) => Number(row.quantity) > 0).map(({ lineId, quantity, binId, unitCost, destination }) => ({
      lineId,
      quantity: Number(quantity),
      binId: binId || null,
      ...(unitCost.trim() ? { unitCost: unitCost.trim() } : {}),
      ...(destination && destination.kind !== "stock" ? { destination } : {}),
      ...(scanCodes[lineId] ? { labelCode: scanCodes[lineId] } : {}),
    }));
    if (lines.some(({ destination }) => destination && destination.kind !== "stock" &&
      !activeJobs.some(({ id }) => id === destination.jobId))) {
      setError("Choose an active job for each reserved or directly issued quantity.");
      return;
    }
    if (lines.some((line) => line.unitCost !== undefined && !purchaseUnitCostPattern.test(line.unitCost))) {
      setError("Enter a nonnegative unit cost with up to six decimal places.");
      return;
    }
    for (const line of outstanding) {
      const received = lines.filter((row) => row.lineId === line.id);
      const damagedQuantity = Number(damage[line.id]?.quantity || 0);
      const total = received.reduce((sum, row) => sum + row.quantity, damagedQuantity);
      if (Number(total.toFixed(6)) > balance(line.quantity, line.receivedQuantity)) {
        setError(`${line.sku || line.productName} exceeds the quantity remaining on the order.`);
        return;
      }
      if (new Set(received.map(destinationKey)).size < received.length) {
        setError(`Combine quantities going to the same bin and destination for ${line.sku || line.productName}.`);
        return;
      }
      if (damagedQuantity > 0) {
        const damageNote = damage[line.id]?.note.trim();
        const damageFields = { damagedQuantity, ...(damageNote ? { damageNote } : {}) };
        if (received.length) Object.assign(received[0], damageFields);
        else lines.push({ lineId: line.id, quantity: 0, binId: null, ...damageFields });
      }
    }
    if (!lines.length) return;
    const data = { revision, reference: reference.trim(), lines };
    inFlight.current = true;
    setSaving(true);
    try {
      const response = await operation<{ order: PurchaseOrder; receipt: PurchaseReceipt }>(
        `${purchaseOrdersPath}/${encodeURIComponent(order.id)}/receive`,
        "POST",
        { ...data, idempotencyKey: requestKey.forBody(data) },
      );
      changes.reset({ rows, reference, damage });
      onReceived(response);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not record the receipt.");
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Receive {order.orderNumber}</DialogTitle>
          <DialogDescription>Record deliveries to {warehouse}. Damaged quantities stay open for replacement. Enter the actual unit cost if it differs from the purchase order.</DialogDescription>
        </DialogHeader>
        <form ref={receiptForm} onSubmit={receive} className="space-y-4">
          <fieldset disabled={saving || binsUnavailable} className="space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <CameraScanButton buttonLabel="Scan product barcode" dialogTitle="Scan a product on this order" confirmationLabel="Use matched line"
                disabled={saving || binsUnavailable || outstanding.length === 0} validateCode={validateScan} onScan={confirmScan}
                onConfirmedCloseAutoFocus={focusScannedQuantity} />
              <p className="text-sm text-muted-foreground">Scan to find a line, or enter quantities manually.</p>
            </div>
            <label className="block space-y-1 text-sm font-medium">
              Packing slip or reference (optional)
              <Input maxLength={200} value={reference} onChange={(event) => setReference(event.target.value)} />
            </label>
            {outstanding.map((line) => {
              const lineRows = rows.filter((row) => row.lineId === line.id);
              const remaining = balance(line.quantity, line.receivedQuantity);
              return (
                <fieldset key={line.id} className={`space-y-2 rounded-lg border p-3${highlightedLine === line.id ? " border-primary ring-1 ring-primary" : ""}`}>
                  <legend className="px-1 text-sm font-semibold">{line.productName} · {line.sku}</legend>
                  {scanCodes[line.id] && <div className="flex flex-wrap items-center gap-2">
                    <p role="status" className="text-sm font-medium">Barcode matched {line.productName}. Enter the actual quantity before recording.</p>
                    <Button type="button" variant="ghost" size="sm" onClick={() => clearScan(line.id)}>Clear barcode match</Button>
                  </div>}
                  <p className="text-sm text-muted-foreground">{purchaseQuantity(remaining)} {line.unit} remaining</p>
                  {lineRows.map((row, index) => (
                    <div key={row.key} className="grid items-end gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_auto]">
                      <label className="space-y-1 text-sm font-medium">
                        Received quantity {index + 1}
                        <Input data-receipt-line={line.id} type="number" min="0" max={remaining} step="0.000001" inputMode="decimal" value={row.quantity} onChange={(event) => changeRow(row.key, { quantity: event.target.value })} />
                      </label>
                      <label className="space-y-1 text-sm font-medium">
                        Destination bin {index + 1}
                        <select className={inventorySelect} value={row.binId} onChange={(event) => changeRow(row.key, { binId: event.target.value })}>
                          <option value="">Unbinned</option>
                          {options.map((bin) => <option key={bin.id} value={bin.id}>{bin.code}</option>)}
                        </select>
                      </label>
                      <label className="space-y-1 text-sm font-medium">
                        Actual unit cost {index + 1}
                        <Input inputMode="decimal" maxLength={19} value={row.unitCost} placeholder={`Order $${purchaseQuantity(Number(line.unitCost))}`} onChange={(event) => changeRow(row.key, { unitCost: event.target.value })} />
                      </label>
                      {lineRows.length > 1 && <Button type="button" variant="ghost" size="sm" onClick={() => setRows((current) => current.filter((item) => item.key !== row.key))}>Remove split</Button>}
                      {(activeJobs.length > 0 || row.destination) && <div className="grid gap-2 sm:col-span-full sm:grid-cols-2">
                        <label className="space-y-1 text-sm font-medium">
                          Receive into {index + 1}
                          <select className={inventorySelect} value={row.destination?.kind ?? "stock"} onChange={(event) => {
                            const kind = event.target.value;
                            changeRow(row.key, { destination: kind === "reserve" || kind === "issue"
                              ? { kind, jobId: row.destination && row.destination.kind !== "stock" ? row.destination.jobId : "" }
                              : undefined });
                          }}>
                            <option value="stock">Warehouse stock</option>
                            <option value="reserve">Reserve for a job</option>
                            <option value="issue">Issue directly to a job</option>
                          </select>
                        </label>
                        {row.destination && row.destination.kind !== "stock" && <label className="space-y-1 text-sm font-medium">
                          Destination job {index + 1}
                          <select className={inventorySelect} value={row.destination.jobId} onChange={(event) => {
                            if (row.destination && row.destination.kind !== "stock") changeRow(row.key, { destination: { ...row.destination, jobId: event.target.value } });
                          }}>
                            <option value="">Choose an active job</option>
                            {activeJobs.map((job) => <option key={job.id} value={job.id}>{job.jobNumber} · {job.customerName}</option>)}
                          </select>
                        </label>}
                        {row.destination?.kind === "issue" && <p className="text-sm text-muted-foreground sm:col-span-full">Recording this receipt will also issue this quantity to the selected job.</p>}
                      </div>}
                    </div>
                  ))}
                  {lineRows.length < maxSplits && rows.length < 200 && (
                    <Button type="button" variant="outline" size="sm" onClick={() => {
                      const key = nextKey.current++;
                      setRows((current) => [...current, { key, lineId: line.id, quantity: "", binId: "", unitCost: "" }]);
                    }}>{activeJobs.length ? "Split quantity" : "Split across bins"}</Button>
                  )}
                  <div className="grid gap-2 border-t pt-2 sm:grid-cols-2">
                    <label className="space-y-1 text-sm font-medium">
                      Damaged quantity
                      <Input type="number" min="0" max={remaining} step="0.000001" inputMode="decimal" value={damage[line.id]?.quantity ?? ""} onChange={(event) => changeDamage(line.id, { quantity: event.target.value })} />
                    </label>
                    {Number(damage[line.id]?.quantity) > 0 && <label className="space-y-1 text-sm font-medium">
                      Damage note (optional)
                      <Input maxLength={240} value={damage[line.id]?.note ?? ""} onChange={(event) => changeDamage(line.id, { note: event.target.value })} />
                    </label>}
                  </div>
                </fieldset>
              );
            })}
          </fieldset>
          {binsUnavailable && <p role="alert" className="text-sm text-destructive">Warehouse bins are unavailable. Close this window and reload purchasing to try again.</p>}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <div className="flex justify-end gap-2 border-t pt-4">
            <Button type="button" variant="outline" disabled={saving} onClick={close}>Cancel</Button>
            <Button type="submit" disabled={saving || binsUnavailable || !hasDelivery}>{saving ? "Recording…" : "Record receipt"}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
