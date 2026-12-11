import { useEffect, useRef, useState } from "react";
import { useAuth } from "@/contexts/auth";
import { operation, useOperation } from "@/lib/operations";
import { financialMoney, sourceControlCents } from "@/lib/financial-cutover";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

interface OpeningChoice {
  id: string;
  productId: string;
  productName: string;
  productSku: string;
  unit: string;
  warehouseId: string | null;
  warehouseName: string | null;
  binId: string | null;
  binName: string | null;
  quantity: number;
  recordedAt: string;
  reason: string;
}
interface OpeningReview {
  id: string;
  batchId: string;
  sourceStockId: string;
  fingerprint: string;
  payload: {
    input: {
      sourceStockId: string;
      openingMovementId: string;
      sourceQuantity: string;
      sourceValueCents: number;
      evidenceReference: string;
      note: string;
    };
    snapshot: {
      productName: string;
      unit: string;
      quantity: number;
      unitCost: string;
      quantityOnHand: number;
    };
  };
  reviewedAt: string;
  movementId: string | null;
  committedAt: string | null;
}

export function FinancialOpeningCosts({ batchId }: { batchId: string }) {
  const { user } = useAuth();
  if (
    !user ||
    user.role !== "owner" ||
    (user.actualRole ?? user.role) !== "owner" ||
    user.previewRole
  )
    return null;
  return (
    <OpeningWorkspace
      key={`${(user as { workspaceScope?: string }).workspaceScope ?? window.location.origin}:${user.id}:${batchId}`}
      batchId={batchId}
    />
  );
}

function OpeningWorkspace({ batchId }: { batchId: string }) {
  const base = `/financial-cutover-imports/${encodeURIComponent(batchId)}/opening-costs`;
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const list = useOperation<OpeningReview[]>(base, open ? ["owner"] : []);
  const choices = useOperation<{
    openings: OpeningChoice[];
    truncated: boolean;
    eligibilityVerified: false;
  }>(
    `${base}/choices?${new URLSearchParams({ q: search })}`,
    open ? ["owner"] : [],
  );
  const [selection, setSelection] = useState<OpeningChoice | null>(null);
  const [sourceId, setSourceId] = useState("");
  const [sourceQuantity, setSourceQuantity] = useState("");
  const [sourceValue, setSourceValue] = useState("");
  const [reference, setReference] = useState("");
  const [note, setNote] = useState("");
  const [review, setReview] = useState<OpeningReview | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [error, setError] = useState("");
  const alive = useRef(true);
  const pending = useRef(false);
  const commitAttempt = useRef<{
    reviewId: string;
    fingerprint: string;
    confirmNoQuantityChange: true;
  } | null>(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  function edit() {
    setReview(null);
    setConfirmed(false);
    commitAttempt.current = null;
    setError("");
  }
  async function run(work: () => Promise<OpeningReview>, commit = false) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const next = await work();
      if (!alive.current) return;
      if (next.batchId !== batchId)
        throw new Error(
          "The opening review belongs to another historical batch. Reload before continuing.",
        );
      setReview(next);
      setConfirmed(false);
      setUncertain(false);
      void list.refetch();
    } catch (failure) {
      if (alive.current) {
        if (commit) setUncertain(true);
        setError(
          failure instanceof Error
            ? failure.message
            : "The opening-cost result was not confirmed. Check this saved review before retrying.",
        );
      }
    } finally {
      pending.current = false;
      if (alive.current) setBusy(false);
    }
  }
  function preview() {
    if (choices.isError || list.isError || choices.isLoading || list.isLoading)
      return;
    const cents = sourceControlCents(sourceValue);
    if (
      !selection ||
      !sourceId.trim() ||
      !/^\d{1,7}(?:\.\d{1,6})?$/.test(sourceQuantity) ||
      !(Number(sourceQuantity) > 0) ||
      cents === null ||
      !reference.trim() ||
      note.trim().length < 10
    ) {
      setError(
        "Choose the original opening record and enter its source stock ID, positive source quantity, USD source value, evidence reference and a review note of at least 10 characters.",
      );
      return;
    }
    setReview(null);
    void run(() =>
      operation<OpeningReview>(`${base}/review`, "POST", {
        sourceStockId: sourceId.trim(),
        openingMovementId: selection.id,
        sourceQuantity,
        sourceValueCents: cents,
        evidenceReference: reference.trim(),
        note: note.trim(),
      }),
    );
  }
  function commit() {
    if (!review || !confirmed) return;
    commitAttempt.current ??= {
      reviewId: review.id,
      fingerprint: review.fingerprint,
      confirmNoQuantityChange: true,
    };
    const attempt = commitAttempt.current;
    void run(
      () =>
        operation<OpeningReview>(
          `${base}/${encodeURIComponent(attempt.reviewId)}/commit`,
          "POST",
          { fingerprint: attempt.fingerprint, confirmNoQuantityChange: true },
        ),
      true,
    );
  }
  async function checkSaved() {
    if (!commitAttempt.current) return;
    const id = commitAttempt.current.reviewId;
    await run(async () => {
      const saved = await operation<OpeningReview[]>(base);
      const same = saved.find((item) => item.id === id);
      if (!same)
        throw new Error(
          "The saved opening review was not returned. Retain this source and ask the Owner to review it; do not create another adjustment.",
        );
      return same;
    });
  }
  return (
    <section
      className="space-y-3 rounded border p-4"
      aria-label="Reviewed opening stock costs"
    >
      <h3 className="text-lg font-semibold">Opening stock cost review</h3>
      <p className="text-sm">
        Attribute a documented source value to stock that already exists. The
        reviewed cost is recorded without adding stock or posting to QuickBooks.
        Labeled rolls and remnants use their existing piece-specific cost
        review.
      </p>
      <Button
        variant="outline"
        disabled={busy || uncertain}
        onClick={() => setOpen(!open)}
      >
        {open ? "Hide opening stock review" : "Review opening stock costs"}
      </Button>
      {open && (
        <div className="space-y-3">
          <Button
            variant="outline"
            disabled={busy || uncertain}
            onClick={() => {
              void list.refetch();
              void choices.refetch();
            }}
          >
            Refresh opening reviews
          </Button>
          <fieldset disabled={busy || uncertain} className="space-y-3">
            <label className="block">
              Search original opening stock
              <Input
                value={search}
                maxLength={80}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Product name, SKU or location"
              />
            </label>
            {choices.isError && (
              <p role="alert">
                Original opening records could not be loaded. Refresh before
                selecting a source.
              </p>
            )}
            {choices.data?.truncated && (
              <p>
                More candidates exist. Refine the search to find the exact
                original record.
              </p>
            )}
            <label className="block">
              Original opening record
              <select
                className="block min-h-11 w-full rounded border bg-background p-2"
                value={selection?.id ?? ""}
                onChange={(e) => {
                  const selected =
                    choices.data?.openings.find(
                      (item) => item.id === e.target.value,
                    ) ?? null;
                  setSelection(selected);
                  edit();
                }}
              >
                <option value="">
                  Choose the exact existing opening stock
                </option>
                {selection &&
                  !choices.data?.openings.some(
                    (item) => item.id === selection.id,
                  ) && (
                    <option value={selection.id}>
                      {selection.productName} · {selection.productSku} ·{" "}
                      {selection.quantity} {selection.unit} ·{" "}
                      {selection.warehouseName ?? "Unassigned location"}
                    </option>
                  )}
                {choices.data?.openings.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.productName} · {item.productSku} · {item.quantity}{" "}
                    {item.unit} · {item.warehouseName ?? "Unassigned location"}
                    {item.binName ? ` / ${item.binName}` : ""}
                  </option>
                ))}
              </select>
            </label>
            <p className="text-sm">
              These are candidates, not a promise that valuation is allowed.
              Review checks the complete original stock history and rejects
              ambiguous, issued or already-valued stock.
            </p>
            <div className="grid gap-3 sm:grid-cols-2">
              <label>
                Source stock record ID
                <Input
                  value={sourceId}
                  maxLength={160}
                  onChange={(e) => {
                    setSourceId(e.target.value);
                    edit();
                  }}
                  placeholder="For example ST01 from the source export"
                />
              </label>
              <label>
                Source quantity in the selected stock unit
                <Input
                  inputMode="decimal"
                  value={sourceQuantity}
                  onChange={(e) => {
                    setSourceQuantity(e.target.value);
                    edit();
                  }}
                />
              </label>
              <label>
                Source opening value (USD)
                <Input
                  inputMode="decimal"
                  value={sourceValue}
                  onChange={(e) => {
                    setSourceValue(e.target.value);
                    edit();
                  }}
                />
              </label>
              <label>
                Opening value evidence reference
                <Input
                  value={reference}
                  maxLength={500}
                  onChange={(e) => {
                    setReference(e.target.value);
                    edit();
                  }}
                />
              </label>
              <label className="sm:col-span-2">
                Opening cost review explanation
                <Textarea
                  value={note}
                  minLength={10}
                  maxLength={1000}
                  onChange={(e) => {
                    setNote(e.target.value);
                    edit();
                  }}
                />
              </label>
            </div>
          </fieldset>
          <Button
            disabled={
              busy ||
              uncertain ||
              choices.isLoading ||
              choices.isError ||
              list.isLoading ||
              list.isError
            }
            onClick={preview}
          >
            Preview opening cost attribution
          </Button>
          {review && (
            <div
              role="region"
              className="space-y-2 rounded border p-3"
              aria-label="Reviewed opening cost"
            >
              <p className="font-semibold">
                {review.payload.snapshot.productName}
              </p>
              <p>
                Source quantity: {review.payload.input.sourceQuantity}{" "}
                {review.payload.snapshot.unit}. Source value:{" "}
                {financialMoney(review.payload.input.sourceValueCents)}.
                Reviewed unit cost: {review.payload.snapshot.unitCost} USD per{" "}
                {review.payload.snapshot.unit}.
              </p>
              <p>
                Current total stock: {review.payload.snapshot.quantityOnHand}{" "}
                {review.payload.snapshot.unit}. Recording this review must leave
                that quantity unchanged.
              </p>
              {review.committedAt ? (
                <p role="status">
                  Opening cost attribution is retained. No stock quantity was
                  added.
                </p>
              ) : (
                <>
                  <label className="flex items-start gap-2">
                    <input
                      type="checkbox"
                      checked={confirmed}
                      disabled={busy || uncertain}
                      onChange={(e) => setConfirmed(e.target.checked)}
                    />
                    I reviewed this source quantity and value. Record cost
                    evidence only and leave stock quantity unchanged.
                  </label>
                  <Button
                    disabled={busy || uncertain || !confirmed || list.isError}
                    onClick={commit}
                  >
                    Record reviewed opening cost
                  </Button>
                </>
              )}
            </div>
          )}
          {uncertain && (
            <div
              role="alert"
              className="space-y-2 rounded border border-amber-500 p-3"
            >
              <p>
                The opening-cost save outcome is unconfirmed. Check the saved
                review before creating another attribution.
              </p>
              <Button
                disabled={busy}
                variant="outline"
                onClick={() => void checkSaved()}
              >
                Check saved opening review
              </Button>
              <Button
                disabled={busy}
                variant="outline"
                onClick={() => {
                  const attempt = commitAttempt.current;
                  if (attempt)
                    void run(
                      () =>
                        operation<OpeningReview>(
                          `${base}/${encodeURIComponent(attempt.reviewId)}/commit`,
                          "POST",
                          {
                            fingerprint: attempt.fingerprint,
                            confirmNoQuantityChange: true,
                          },
                        ),
                      true,
                    );
                }}
              >
                Retry the same opening-cost save
              </Button>
            </div>
          )}
          <section aria-label="Retained opening cost reviews">
            <h4 className="font-semibold">Retained opening cost reviews</h4>
            {list.isError ? (
              <p role="alert">
                Retained opening-cost history could not be loaded. Refresh
                before making a new attribution.
              </p>
            ) : list.data?.length ? (
              <ul className="space-y-2">
                {list.data.map((item) => (
                  <li className="rounded border p-2 text-sm" key={item.id}>
                    Source {item.sourceStockId} ·{" "}
                    {item.payload.snapshot.productName} ·{" "}
                    {item.payload.input.sourceQuantity}{" "}
                    {item.payload.snapshot.unit} ·{" "}
                    {financialMoney(item.payload.input.sourceValueCents)} ·{" "}
                    {item.committedAt
                      ? "Recorded cost; quantity unchanged"
                      : "Reviewed; not yet recorded"}
                    {!item.committedAt && (
                      <Button
                        className="ml-2"
                        variant="outline"
                        disabled={busy || uncertain}
                        onClick={() => {
                          setReview(item);
                          setConfirmed(false);
                          commitAttempt.current = null;
                          setError("");
                        }}
                      >
                        Resume reviewed source {item.sourceStockId}
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <p>
                No opening stock cost review is retained for this source batch.
              </p>
            )}
          </section>
        </div>
      )}
      {busy && (
        <p role="status">Checking or recording opening cost evidence…</p>
      )}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}
