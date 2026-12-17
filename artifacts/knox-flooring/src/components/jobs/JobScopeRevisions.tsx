import { useEffect, useRef, useState } from "react";
import { useAuth } from "@/contexts/auth";
import {
  operation,
  useOperation,
  useRefreshOperations,
} from "@/lib/operations";
import type { Job } from "@/lib/types";
import { fmtMoney, fmtPercent } from "@/lib/costing";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

type Forecast = {
  revenue: number;
  materialCost: number;
  laborCost: number;
  grossProfit: number;
  marginPct: number;
};
type Projection = {
  estRevenue: number;
  materialEstimate: number;
  laborEstimate: number;
  estGrossProfit: number;
  grossMarginPct: number;
  marginDecreased: boolean;
};
type ScopeRevision = {
  id: string;
  requestKey: string;
  requestFingerprint: string;
  expectedJobRevision: number;
  reviewedBy: string;
  status: string;
  description: string;
  additionalPrice: number;
  additionalMaterialCost: number;
  additionalLaborCost: number;
  baseProposalId: string;
  shareToken: string;
  createdAt: string;
  acceptedAt: string | null;
  signature: string;
  convertedInvoiceId: string | null;
  sourceCurrent: boolean;
  projection?: Projection;
};
type ScopeReview = {
  jobId: string;
  jobNumber: string;
  currentJobRevision: number;
  baseAgreements: {
    id: string;
    acceptedAt: string;
    estimatedPrice: number;
    shareToken: string;
  }[];
  currentForecast: Forecast;
  revisions: ScopeRevision[];
};
type ScopeInput = {
  requestKey: string;
  baseProposalId: string;
  expectedJobRevision: number;
  description: string;
  additionalPrice: number;
  additionalMaterialCost: number;
  additionalLaborCost: number;
  forecastReviewed: true;
};
type Pending =
  | {
      version: 1;
      origin: string;
      ownerId: string;
      jobId: string;
      createdAt: number;
      kind: "create";
      body: ScopeInput;
    }
  | {
      version: 1;
      origin: string;
      ownerId: string;
      jobId: string;
      createdAt: number;
      kind: "apply";
      proposalId: string;
      body: Record<string, never>;
    };
type Recovery = { pending: Pending | null; invalid: boolean };
const owners = ["owner"];
const prefix = "works.scope-revision.v1:";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hash = /^[a-f0-9]{64}$/;
const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const money = (value: unknown): value is number =>
  finite(value) &&
  value >= 0 &&
  value <= 1_000_000 &&
  Math.abs(value * 100 - Math.round(value * 100)) < 0.000001;
const text = (value: unknown, max = 200): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;
const object = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));
const owner = (user: ReturnType<typeof useAuth>["user"]) =>
  Boolean(
    user?.id &&
    user.role === "owner" &&
    (user.actualRole ?? user.role) === "owner" &&
    !user.previewRole,
  );
const storagePrefix = (ownerId: string) =>
  `${prefix}${encodeURIComponent(window.location.origin)}:${encodeURIComponent(ownerId)}:`;
const storageKey = (ownerId: string, jobId: string) =>
  `${storagePrefix(ownerId)}${encodeURIComponent(jobId)}`;

function validInput(value: unknown): value is ScopeInput {
  if (
    !object(value) ||
    Object.keys(value).sort().join() !==
      "additionalLaborCost,additionalMaterialCost,additionalPrice,baseProposalId,description,expectedJobRevision,forecastReviewed,requestKey"
  )
    return false;
  return (
    typeof value.requestKey === "string" &&
    uuid.test(value.requestKey) &&
    text(value.baseProposalId) &&
    Number.isInteger(value.expectedJobRevision) &&
    Number(value.expectedJobRevision) > 0 &&
    typeof value.description === "string" &&
    value.description.trim().length >= 10 &&
    value.description.length <= 2000 &&
    [
      value.additionalPrice,
      value.additionalMaterialCost,
      value.additionalLaborCost,
    ].every(money) &&
    value.forecastReviewed === true
  );
}
function readRecovery(key: string, ownerId: string, jobId: string): Recovery {
  try {
    const raw = sessionStorage.getItem(key);
    if (raw === null) return { pending: null, invalid: false };
    if (raw.length > 12000) return { pending: null, invalid: true };
    const value: unknown = JSON.parse(raw);
    if (
      !object(value) ||
      value.version !== 1 ||
      value.origin !== window.location.origin ||
      value.ownerId !== ownerId ||
      value.jobId !== jobId ||
      !finite(value.createdAt) ||
      value.createdAt > Date.now() + 60_000 ||
      Date.now() - value.createdAt > 24 * 60 * 60 * 1000
    )
      return { pending: null, invalid: true };
    if (
      value.kind === "create" &&
      validInput(value.body) &&
      Object.keys(value).sort().join() ===
        "body,createdAt,jobId,kind,origin,ownerId,version"
    )
      return { pending: value as Pending, invalid: false };
    if (
      value.kind === "apply" &&
      text(value.proposalId) &&
      object(value.body) &&
      Object.keys(value.body).length === 0 &&
      Object.keys(value).sort().join() ===
        "body,createdAt,jobId,kind,origin,ownerId,proposalId,version"
    )
      return { pending: value as Pending, invalid: false };
    return { pending: null, invalid: true };
  } catch {
    return { pending: null, invalid: true };
  }
}
function validProjection(value: unknown): value is Projection {
  return (
    object(value) &&
    [value.estRevenue, value.materialEstimate, value.laborEstimate].every(
      money,
    ) &&
    finite(value.estGrossProfit) &&
    finite(value.grossMarginPct) &&
    typeof value.marginDecreased === "boolean"
  );
}
function isReview(value: unknown, jobId: string): value is ScopeReview {
  if (
    !object(value) ||
    value.jobId !== jobId ||
    !text(value.jobNumber) ||
    !Number.isInteger(value.currentJobRevision) ||
    Number(value.currentJobRevision) < 1 ||
    !object(value.currentForecast) ||
    !Array.isArray(value.baseAgreements) ||
    !Array.isArray(value.revisions)
  )
    return false;
  return (
    [
      value.currentForecast.revenue,
      value.currentForecast.materialCost,
      value.currentForecast.laborCost,
    ].every(money) &&
    finite(value.currentForecast.grossProfit) &&
    finite(value.currentForecast.marginPct) &&
    value.baseAgreements.every(
      (row) =>
        object(row) &&
        text(row.id) &&
        text(row.acceptedAt, 100) &&
        money(row.estimatedPrice) &&
        text(row.shareToken),
    ) &&
    value.revisions.every(
      (row) =>
        object(row) &&
        text(row.id) &&
        text(row.status, 40) &&
        typeof row.description === "string" &&
        row.description.length <= 2000 &&
        typeof row.requestKey === "string" &&
        uuid.test(row.requestKey) &&
        typeof row.requestFingerprint === "string" &&
        hash.test(row.requestFingerprint) &&
        Number.isInteger(row.expectedJobRevision) &&
        Number(row.expectedJobRevision) > 0 &&
        text(row.reviewedBy) &&
        text(row.baseProposalId) &&
        text(row.shareToken) &&
        text(row.createdAt, 100) &&
        [
          row.additionalPrice,
          row.additionalMaterialCost,
          row.additionalLaborCost,
        ].every(money) &&
        typeof row.sourceCurrent === "boolean" &&
        typeof row.signature === "string" &&
        (row.acceptedAt === null || text(row.acceptedAt, 100)) &&
        (row.convertedInvoiceId === null || text(row.convertedInvoiceId)) &&
        (row.projection === undefined || validProjection(row.projection)),
    )
  );
}
function exactSaved(row: ScopeRevision, input: ScopeInput, ownerId: string) {
  return (
    row.reviewedBy === ownerId &&
    row.expectedJobRevision === input.expectedJobRevision &&
    row.requestKey === input.requestKey &&
    hash.test(row.requestFingerprint) &&
    row.baseProposalId === input.baseProposalId &&
    row.description === input.description &&
    row.additionalPrice === input.additionalPrice &&
    row.additionalMaterialCost === input.additionalMaterialCost &&
    row.additionalLaborCost === input.additionalLaborCost
  );
}
function confirmedByReview(value: unknown, pending: Pending) {
  if (!isReview(value, pending.jobId)) return false;
  return pending.kind === "create"
    ? value.revisions.some((row) =>
        exactSaved(row, pending.body, pending.ownerId),
      )
    : value.revisions.some(
        (row) => row.id === pending.proposalId && text(row.convertedInvoiceId),
      );
}
function confirmedMutation(value: unknown, pending: Pending) {
  if (!object(value)) return false;
  if (pending.kind === "create") {
    if (
      value.jobId !== pending.jobId ||
      typeof value.replay !== "boolean" ||
      !object(value.revision)
    )
      return false;
    const single = {
      jobId: pending.jobId,
      jobNumber: "mutation",
      currentJobRevision: 1,
      currentForecast: {
        revenue: 0,
        materialCost: 0,
        laborCost: 0,
        grossProfit: 0,
        marginPct: 0,
      },
      baseAgreements: [],
      revisions: [value.revision],
    };
    return (
      isReview(single, pending.jobId) &&
      exactSaved(value.revision as ScopeRevision, pending.body, pending.ownerId)
    );
  }
  // Conversion returns no quote ID: only a fresh exact quote read can confirm Apply.
  return false;
}
function sourceKey(review: ScopeReview) {
  return JSON.stringify([
    review.currentJobRevision,
    review.currentForecast,
    review.baseAgreements,
  ]);
}

/** Mounts no financial data hooks for any effective non-Owner or role preview. */
export function JobScopeRevisions({ job }: { job: Job }) {
  const { user } = useAuth();
  const priorOwner = useRef<string | null>(null);
  useEffect(() => {
    const nextOwner = owner(user) ? user!.id : null;
    if (priorOwner.current && priorOwner.current !== nextOwner) {
      try {
        const start = storagePrefix(priorOwner.current);
        for (const key of Object.keys(sessionStorage))
          if (key.startsWith(start)) sessionStorage.removeItem(key);
      } catch {
        /* No financial draft is loaded when private storage is unavailable. */
      }
    }
    priorOwner.current = nextOwner;
  }, [user?.id, user?.role, user?.actualRole, user?.previewRole]);
  if (!owner(user)) return null;
  if (job.migrationCutover)
    return (
      <Card>
        <CardHeader>
          <CardTitle>Additional work</CardTitle>
        </CardHeader>
        <CardContent>
          <p>
            Imported job billing permissions need a separate reviewed update
            before additional work can be invoiced. The existing billing ceiling
            is unchanged. Continue to use the imported job's reviewed
            remaining-work billing controls.
          </p>
        </CardContent>
      </Card>
    );

  return (
    <OwnerScopeRevisions
      key={`${user!.id}:${job.id}`}
      job={job}
      ownerId={user!.id}
    />
  );
}

function OwnerScopeRevisions({ job, ownerId }: { job: Job; ownerId: string }) {
  const query = useOperation<ScopeReview>(
    `/jobs/${encodeURIComponent(job.id)}/scope-revisions`,
    owners,
  );
  const refresh = useRefreshOperations();
  const key = storageKey(ownerId, job.id);
  const [recovery, setRecovery] = useState(() =>
    readRecovery(key, ownerId, job.id),
  );
  const initial =
    recovery.pending?.kind === "create" ? recovery.pending.body : null;
  const [baseProposalId, setBaseProposalId] = useState(
    initial?.baseProposalId ?? "",
  );
  const [description, setDescription] = useState(initial?.description ?? "");
  const [price, setPrice] = useState(
    initial ? String(initial.additionalPrice) : "",
  );
  const [material, setMaterial] = useState(
    initial ? String(initial.additionalMaterialCost) : "",
  );
  const [labor, setLabor] = useState(
    initial ? String(initial.additionalLaborCost) : "",
  );
  const [reviewed, setReviewed] = useState(false);
  const [baseline, setBaseline] = useState<ScopeReview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const active = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const data = isReview(query.data, job.id) ? query.data : null;
  useEffect(() => {
    if (data && baseline === null) setBaseline(structuredClone(data));
  }, [data, baseline]);
  function clearPending(message: string) {
    try {
      sessionStorage.removeItem(key);
    } catch {
      setError(
        "The saved result is confirmed, but its private recovery note could not be cleared. Keep this page open and ask for support before preparing more work.",
      );
      return;
    }
    setRecovery({ pending: null, invalid: false });
    setNotice(message);
    setError("");
    setReviewed(false);
  }
  useEffect(() => {
    if (recovery.pending && data && confirmedByReview(data, recovery.pending))
      clearPending(
        "Original save found in the current job record. Review its actual status below; nothing was applied automatically.",
      );
  }, [data, recovery.pending]);
  const changed = Boolean(
    data &&
    baseline &&
    (sourceKey(data) !== sourceKey(baseline) ||
      job.revision !== baseline.currentJobRevision),
  );
  const normalVersion = Boolean(
    data && job.revision === data.currentJobRevision,
  );
  const formValid = Boolean(
    baseline &&
    baseline.baseAgreements.some((row) => row.id === baseProposalId) &&
    description.trim().length >= 10 &&
    description.trim().length <= 2000 &&
    [price, material, labor].every(
      (value) => value.trim() !== "" && money(Number(value)),
    ),
  );
  const locked =
    busy ||
    Boolean(recovery.pending) ||
    recovery.invalid ||
    !data ||
    query.isError ||
    changed ||
    !normalVersion;
  const projection =
    baseline && formValid
      ? {
          revenue: baseline.currentForecast.revenue + Number(price),
          materialCost:
            baseline.currentForecast.materialCost + Number(material),
          laborCost: baseline.currentForecast.laborCost + Number(labor),
          grossProfit:
            Math.round(
              (baseline.currentForecast.grossProfit +
                Number(price) -
                Number(material) -
                Number(labor)) *
                100,
            ) / 100,
        }
      : null;
  const margin = projection
    ? projection.revenue > 0
      ? (projection.grossProfit / projection.revenue) * 100
      : 0
    : null;
  async function perform(pending: Pending) {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    let dispatched = false;
    try {
      // Persist before dispatch. A failed storage write must never create untracked work.
      sessionStorage.setItem(key, JSON.stringify(pending));
      setRecovery({ pending, invalid: false });
      const path =
        pending.kind === "create"
          ? `/jobs/${encodeURIComponent(pending.jobId)}/scope-revisions`
          : `/proposals/${encodeURIComponent(pending.proposalId)}/convert`;
      dispatched = true;
      const result = await operation<unknown>(path, "POST", pending.body);
      const readback = await query.refetch();
      if (!mounted.current) return;
      if (
        confirmedMutation(result, pending) ||
        confirmedByReview(readback.data, pending)
      ) {
        clearPending(
          pending.kind === "create"
            ? "Additional-work draft saved. Use the normal quote workflow to review and send it for customer acceptance."
            : "Accepted additional work applied. Review the recorded invoice below; no payment or message was sent.",
        );
        if (pending.kind === "create") {
          setDescription("");
          setPrice("");
          setMaterial("");
          setLabor("");
        }
        refresh();
      } else
        setError(
          "Save could not be confirmed. Read saved drafts or retry the exact request; do not prepare another copy.",
        );
    } catch {
      if (!mounted.current) return;
      if (!dispatched) {
        setRecovery({ pending, invalid: false });
        setError(
          "The private recovery request could not be stored. Nothing was sent. Keep this page open and retry the same request after private browser storage is available.",
        );
        return;
      }
      setError(
        "Save could not be confirmed. Read saved drafts or retry the exact request; the original details and request reference are retained.",
      );
    } finally {
      active.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  const create = () => {
    if (locked || !formValid || !reviewed || !baseline) return;
    const body: ScopeInput = {
      requestKey: crypto.randomUUID(),
      baseProposalId,
      expectedJobRevision: baseline.currentJobRevision,
      description: description.trim(),
      additionalPrice: Number(price),
      additionalMaterialCost: Number(material),
      additionalLaborCost: Number(labor),
      forecastReviewed: true,
    };
    void perform({
      version: 1,
      origin: window.location.origin,
      ownerId,
      jobId: job.id,
      createdAt: Date.now(),
      kind: "create",
      body,
    });
  };
  if (query.data !== undefined && !data)
    return (
      <Card>
        <CardHeader>
          <CardTitle>Additional work</CardTitle>
        </CardHeader>
        <CardContent>
          <p role="alert">
            The scope review does not match this job or is incomplete. Refresh
            before reviewing financial details.
          </p>
          <Button onClick={() => void query.refetch()}>
            Refresh scope review
          </Button>
        </CardContent>
      </Card>
    );
  return (
    <Card>
      <CardHeader>
        <CardTitle>Additional work</CardTitle>
      </CardHeader>
      <CardContent className="min-w-0 space-y-4">
        <p className="text-sm">
          Prepare a separate quote for added work. The original signed agreement
          stays unchanged. Reductions, credits and refunds need a separate
          review. Preparing a draft does not send it, accept it or collect a
          payment.
        </p>
        {error && <p role="alert">{error}</p>}
        {notice && <p role="status">{notice}</p>}
        {query.isLoading && (
          <p role="status">Loading signed agreements and current forecast…</p>
        )}
        {query.isError && (
          <p role="alert">
            Signed agreements and forecast could not load. Refresh to try again.
          </p>
        )}
        {recovery.invalid && (
          <p role="alert">
            The private recovery note is invalid or expired. Review existing
            quotes and reconcile it before preparing more work; a new request
            has not been created.
          </p>
        )}
        {recovery.pending && (
          <div className="space-y-2 rounded-md border p-3 text-sm">
            <p>
              Your original request is retained. Its saved baseline and details
              will not be rebound to a changed job. Read the saved drafts first
              or retry only that exact request.
            </p>
            <Button
              disabled={busy}
              onClick={() => void perform(recovery.pending!)}
            >
              Retry exact request
            </Button>
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => void query.refetch()}
          >
            Read saved drafts
          </Button>
          <Button variant="outline" asChild>
            <a href="/proposals" target="_blank" rel="noreferrer">
              Review quotes
            </a>
          </Button>
        </div>
        {(changed || (data && !normalVersion)) && (
          <p role="alert">
            The job or forecast changed. Your typed draft has not been rebound.
            Refresh the job, then explicitly review the latest forecast before
            preparing new work.
          </p>
        )}
        {changed && !recovery.pending && (
          <Button
            variant="outline"
            onClick={() => {
              if (data && normalVersion) {
                setBaseline(structuredClone(data));
                setReviewed(false);
                setBaseProposalId("");
              }
              refresh();
            }}
          >
            Review latest forecast
          </Button>
        )}
        {data && !data.baseAgreements.length && (
          <p>
            Record the original customer-signed agreement before preparing
            additional work.
          </p>
        )}
        {baseline && (
          <>
            <div className="grid min-w-0 gap-3 sm:grid-cols-2">
              <ForecastPanel
                label="Current forecast"
                value={baseline.currentForecast}
              />
              {projection && (
                <ForecastPanel
                  label="Proposed forecast"
                  value={{ ...projection, marginPct: margin! }}
                  testId="scope-proposed-forecast"
                />
              )}
            </div>
            {margin !== null && margin < baseline.currentForecast.marginPct && (
              <p
                role="status"
                className="rounded-md border border-amber-500 p-3 text-sm"
              >
                Margin decreases from{" "}
                {fmtPercent(baseline.currentForecast.marginPct)} to{" "}
                {fmtPercent(margin)}. Review the additional price and costs
                before proceeding.
              </p>
            )}
            <form
              onSubmit={(event) => {
                event.preventDefault();
                create();
              }}
            >
              <fieldset disabled={locked} className="min-w-0 space-y-3">
                <label className="block space-y-1 text-sm">
                  Original signed agreement
                  <select
                    className="min-h-11 w-full rounded-md border bg-background px-3"
                    required
                    value={baseProposalId}
                    onChange={(event) => {
                      setBaseProposalId(event.target.value);
                      setReviewed(false);
                    }}
                  >
                    <option value="">Select signed agreement…</option>
                    {baseline.baseAgreements.map((row) => (
                      <option key={row.id} value={row.id}>
                        Accepted {row.acceptedAt.slice(0, 10)} ·{" "}
                        {fmtMoney(row.estimatedPrice)}
                      </option>
                    ))}
                  </select>
                </label>
                {baseline.baseAgreements.find(
                  (row) => row.id === baseProposalId,
                )?.shareToken && (
                  <a
                    className="inline-block underline"
                    href={`/q/${encodeURIComponent(baseline.baseAgreements.find((row) => row.id === baseProposalId)!.shareToken)}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    View original signed quote
                  </a>
                )}
                <label className="block space-y-1 text-sm">
                  Additional work description
                  <Textarea
                    required
                    minLength={10}
                    maxLength={2000}
                    value={description}
                    onChange={(event) => {
                      setDescription(event.target.value);
                      setReviewed(false);
                    }}
                  />
                </label>
                <div className="grid gap-3 sm:grid-cols-3">
                  {[
                    ["Additional customer price", price, setPrice],
                    ["Additional material forecast", material, setMaterial],
                    ["Additional labor forecast", labor, setLabor],
                  ].map(([label, value, setter]) => (
                    <label
                      key={label as string}
                      className="block space-y-1 text-sm"
                    >
                      {label as string}
                      <Input
                        type="number"
                        inputMode="decimal"
                        min="0"
                        max="1000000"
                        step="0.01"
                        required
                        value={value as string}
                        onChange={(event) => {
                          (setter as (value: string) => void)(
                            event.target.value,
                          );
                          setReviewed(false);
                        }}
                      />
                    </label>
                  ))}
                </div>
                <label className="flex min-h-11 items-center gap-3 text-sm">
                  <input
                    type="checkbox"
                    checked={reviewed}
                    onChange={(event) => setReviewed(event.target.checked)}
                  />
                  I reviewed the current and proposed forecast, including costs
                  and margin.
                </label>
                <Button
                  type="submit"
                  disabled={locked || !formValid || !reviewed}
                >
                  Prepare additional-work draft
                </Button>
              </fieldset>
            </form>
          </>
        )}
        {data?.revisions.map((row) => (
          <section
            key={row.id}
            className="min-w-0 space-y-2 rounded-md border p-3 text-sm"
            aria-label={`Additional-work quote ${row.id}`}
          >
            <div className="flex flex-wrap justify-between gap-2">
              <h3 className="font-semibold">{row.description}</h3>
              <span>{row.status}</span>
            </div>
            <p>
              Additional customer price {fmtMoney(row.additionalPrice)} ·
              Materials {fmtMoney(row.additionalMaterialCost)} · Labor{" "}
              {fmtMoney(row.additionalLaborCost)}
            </p>
            <div className="flex flex-wrap gap-3">
              <a
                className="underline"
                href={`/proposals?proposal=${encodeURIComponent(row.id)}`}
                target="_blank"
                rel="noreferrer"
              >
                Review / send additional quote
              </a>
              {row.shareToken && (
                <a
                  className="underline"
                  href={`/q/${encodeURIComponent(row.shareToken)}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  View additional quote
                </a>
              )}
              {data.baseAgreements.find(
                (base) => base.id === row.baseProposalId,
              )?.shareToken && (
                <a
                  className="underline"
                  href={`/q/${encodeURIComponent(data.baseAgreements.find((base) => base.id === row.baseProposalId)!.shareToken)}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  View original agreement
                </a>
              )}
            </div>
            {row.acceptedAt && row.signature && (
              <p>
                Customer acceptance recorded {row.acceptedAt.slice(0, 10)} ·{" "}
                {row.signature}
              </p>
            )}
            {row.convertedInvoiceId ? (
              <p role="status">
                Already applied — invoice recorded.{" "}
                <a
                  className="underline"
                  href="/invoices"
                  target="_blank"
                  rel="noreferrer"
                >
                  Review invoices
                </a>
              </p>
            ) : (
              <>
                {!row.sourceCurrent && (
                  <p>
                    Scope or forecast changed. Review a fresh additional-work
                    draft; the original agreement is preserved.
                  </p>
                )}
                {row.status === "Accepted" &&
                  row.sourceCurrent &&
                  row.acceptedAt &&
                  row.signature.trim() &&
                  row.projection && (
                    <Button
                      disabled={locked}
                      onClick={() =>
                        void perform({
                          version: 1,
                          origin: window.location.origin,
                          ownerId,
                          jobId: job.id,
                          createdAt: Date.now(),
                          kind: "apply",
                          proposalId: row.id,
                          body: {},
                        })
                      }
                    >
                      Apply accepted additional work
                    </Button>
                  )}
              </>
            )}
          </section>
        ))}
      </CardContent>
    </Card>
  );
}
function ForecastPanel({
  label,
  value,
  testId,
}: {
  label: string;
  value: Forecast;
  testId?: string;
}) {
  return (
    <section
      data-testid={testId}
      className="min-w-0 rounded-md border p-3 text-sm"
      aria-label={label}
    >
      <h3 className="mb-2 font-semibold">{label}</h3>
      <dl>
        {[
          ["Revenue", fmtMoney(value.revenue)],
          ["Materials", fmtMoney(value.materialCost)],
          ["Labor", fmtMoney(value.laborCost)],
          ["Gross profit", fmtMoney(value.grossProfit)],
          ["Margin", fmtPercent(value.marginPct)],
        ].map(([name, amount]) => (
          <div key={name} className="flex flex-wrap justify-between gap-2">
            <dt>{name}</dt>
            <dd>{amount}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
