import { useEffect, useRef, useState } from "react";
import { Link } from "wouter";
import type {
  FinancialCutoverBatch,
  FinancialCutoverMapping,
  FinancialCutoverChoices,
} from "@workspace/domain";
import { useAuth } from "@/contexts/auth";
import { operation, useOperation } from "@/lib/operations";
import { useUrlState } from "@/hooks/use-url-state";
import { useUnsavedChanges, useUnsavedForm } from "@/hooks/use-unsaved-changes";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { FinancialOpeningCosts } from "@/components/FinancialOpeningCosts";
import {
  financialFileKinds,
  financialMoney,
  financialSourceError,
  historicalSettlementLabel,
  readFinancialSource,
  sourceControlCents,
  type FinancialFileKind,
  type FinancialSources,
} from "@/lib/financial-cutover";

const path = "/financial-cutover-imports";
type Summary = Pick<
  FinancialCutoverBatch,
  "id" | "sourceSystem" | "batchKey" | "cutoverDate" | "status"
>;
type Company = {
  connectionId: string;
  realmId: string;
  environment: "sandbox" | "production";
  companyName: string;
};
type Choices = FinancialCutoverChoices & { company?: Company | null };
type DocumentLink = {
  sourceDocumentId: string;
  connectionId: string;
  realmId: string;
  environment: "sandbox" | "production";
  entityId: string;
};

function retainedLabels(
  targets: unknown[],
  id: "partyId" | "jobId",
  label: "partyName" | "jobName",
) {
  const labels = new Map<string, string>();
  for (const target of targets) {
    if (typeof target !== "object" || target === null) continue;
    const value = target as Record<string, unknown>;
    const key = value[id],
      name = value[label];
    if (typeof key === "string" && typeof name === "string")
      labels.set(key, name);
  }
  return labels;
}

export default function FinancialCutoverImports() {
  const { user } = useAuth();
  if (
    !user ||
    user.role !== "owner" ||
    (user.actualRole ?? user.role) !== "owner" ||
    user.previewRole
  ) {
    return (
      <section className="rounded border p-6">
        <h1 className="text-xl font-semibold">Historical balances</h1>
        <p>
          Use an Owner account outside role preview to review historical
          balances and source files.
        </p>
      </section>
    );
  }
  return (
    <FinancialWorkspace
      key={`${(user as { workspaceScope?: string }).workspaceScope ?? window.location.origin}:${user.id}`}
    />
  );
}

function FinancialWorkspace() {
  const [selectedId, setSelectedId] = useUrlState<string>("batch", "");
  const history = useOperation<Summary[]>(path, ["owner"]);
  const detail = useOperation<FinancialCutoverBatch>(
    `${path}/${encodeURIComponent(selectedId)}`,
    selectedId ? ["owner"] : [],
  );
  const [staged, setStaged] = useState<FinancialCutoverBatch | null>(null);
  const [importing, setImporting] = useState(false);
  const sourceGuard = useRef(() => true);
  const reviewGuard = useRef(() => true);
  const current =
    !detail.isError &&
    (staged?.id === selectedId
      ? staged
      : detail.data?.id === selectedId
        ? detail.data
        : null);
  const load = (value: FinancialCutoverBatch) => {
    setStaged(value);
    setSelectedId(value.id);
    void history.refetch();
  };
  const select = (id: string) => {
    if (id === selectedId && !importing) return;
    if (!sourceGuard.current() || !reviewGuard.current()) return;
    setStaged(null);
    setSelectedId(id);
    setImporting(false);
  };
  return (
    <main className="space-y-5">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Historical balances</h1>
          <p>Review source balances at their original as-of date.</p>
        </div>
        <div className="flex gap-2">
          <Button
            variant="outline"
            onClick={() => {
              if (!reviewGuard.current()) return;
              setStaged(null);
              void history.refetch();
              if (selectedId) void detail.refetch();
            }}
          >
            Refresh historical balances
          </Button>
          <Button
            onClick={() => {
              if (!importing || sourceGuard.current()) setImporting(!importing);
            }}
          >
            {importing ? "Close source import" : "Import historical balances"}
          </Button>
        </div>
      </header>
      <p className="rounded border bg-muted/30 p-3 text-sm">
        QuickBooks remains the authority for payments, refunds and other
        transactions on these old documents. This register is a historical
        snapshot; it does not add balances to current Works invoices or
        establish historical profit.{" "}
        <Link className="underline" href="/invoices">
          Current Works invoices
        </Link>{" "}
        are separate.
      </p>
      {importing && (
        <SourceImport
          discardGuard={sourceGuard}
          onPreview={(value) => {
            load(value);
            setImporting(false);
          }}
        />
      )}
      {history.isError && (
        <p role="alert">
          Saved historical imports could not be loaded. Refresh before creating
          another batch with the same source reference.
        </p>
      )}
      <section aria-label="Saved historical imports" className="space-y-2">
        <h2 className="text-lg font-semibold">Saved source batches</h2>
        {history.isLoading ? (
          <p role="status">Loading saved batches…</p>
        ) : history.data?.length ? (
          <ul className="flex flex-wrap gap-2">
            {history.data.map((item) => (
              <li key={item.id}>
                <Button
                  variant={item.id === selectedId ? "default" : "outline"}
                  onClick={() => select(item.id)}
                >
                  {item.sourceSystem} · {item.batchKey} · {item.cutoverDate} ·{" "}
                  {item.status}
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          !history.isError && (
            <p>No historical balance batch has been imported.</p>
          )
        )}
      </section>
      {detail.isError && selectedId && (
        <p role="alert">
          This saved batch could not be reloaded. Its balances and source
          downloads are hidden until access is confirmed.
        </p>
      )}
      {selectedId && detail.isLoading && !current && (
        <p role="status">Loading the selected source batch…</p>
      )}
      {current && (
        <BatchReview
          key={`${current.id}:${current.revision}`}
          batch={current}
          onSaved={load}
          discardGuard={reviewGuard}
        />
      )}
    </main>
  );
}

function SourceImport({
  onPreview,
  discardGuard,
}: {
  onPreview: (batch: FinancialCutoverBatch) => void;
  discardGuard: { current: () => boolean };
}) {
  const [sourceSystem, setSourceSystem] = useState("");
  const [batchKey, setBatchKey] = useState("");
  const [cutoverDate, setCutoverDate] = useState("");
  const [ar, setAr] = useState("");
  const [ap, setAp] = useState("");
  const [completeness, setCompleteness] = useState<"unknown" | "confirmed">(
    "unknown",
  );
  const [files, setFiles] = useState<Partial<FinancialSources>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [templateBusy, setTemplateBusy] = useState(false);
  const sourceForm = useUnsavedForm(true, {
    sourceSystem,
    batchKey,
    cutoverDate,
    ar,
    ap,
    completeness,
    files,
  });
  useEffect(() => {
    discardGuard.current = sourceForm.confirmDiscard;
    return () => {
      discardGuard.current = () => true;
    };
  }, [discardGuard, sourceForm.confirmDiscard]);
  const templateCache = useRef<Record<FinancialFileKind, string> | null>(null);
  const generation = useRef(0);
  const alive = useRef(true);
  const pending = useRef(false);
  const fileReads = useRef<Record<FinancialFileKind, number>>({
    documents: 0,
    settlements: 0,
    allocations: 0,
  });
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      generation.current++;
    };
  }, []);
  const changed = () => {
    generation.current++;
    setError("");
  };
  async function choose(kind: FinancialFileKind, file?: File) {
    changed();
    const version = ++fileReads.current[kind];
    setFiles((old) => ({ ...old, [kind]: undefined }));
    if (!file) return;
    try {
      const value = await readFinancialSource(file);
      if (alive.current && fileReads.current[kind] === version)
        setFiles((old) => ({ ...old, [kind]: value }));
    } catch (failure) {
      if (alive.current && fileReads.current[kind] === version)
        setError(
          failure instanceof Error
            ? failure.message
            : "The file could not be read. Choose it again.",
        );
    }
  }
  async function preview() {
    if (pending.current) return;
    const sourceError = financialSourceError(files);
    const arOpenCents = sourceControlCents(ar),
      apOpenCents = sourceControlCents(ap);
    const problem =
      sourceError ??
      (!/^[a-z0-9][a-z0-9._-]{1,79}$/.test(sourceSystem)
        ? "Enter a stable source-system key using lowercase letters, numbers, dots or hyphens."
        : !batchKey.trim()
          ? "Enter the source batch reference so a retry can find this same source."
          : !cutoverDate
            ? "Choose the source's actual as-of date."
            : arOpenCents === null || apOpenCents === null
              ? "Enter both source open-balance totals in USD, including an explicit zero. Use at most two decimal places."
              : null);
    if (problem) {
      setError(problem);
      return;
    }
    pending.current = true;
    setBusy(true);
    setError("");
    const version = generation.current;
    try {
      const result = await operation<FinancialCutoverBatch>(
        `${path}/preview`,
        "POST",
        {
          sourceSystem,
          batchKey: batchKey.trim(),
          cutoverDate,
          currency: "USD",
          files,
          controls: { arOpenCents, apOpenCents },
          creditsAndRefundsCompleteness: completeness,
        },
      );
      if (alive.current && version === generation.current) {
        if (
          result.sourceSystem !== sourceSystem ||
          result.batchKey !== batchKey.trim() ||
          result.cutoverDate !== cutoverDate ||
          !result.readOnlyHistorical ||
          result.postingAuthority !== "quickbooks"
        )
          throw new Error(
            "The returned source identity changed. Reload saved batches before continuing.",
          );
        onPreview(result);
      }
    } catch (failure) {
      if (alive.current && version === generation.current)
        setError(
          failure instanceof Error
            ? failure.message
            : "Preview was not confirmed. Check saved batches with this source reference before retrying.",
        );
    } finally {
      pending.current = false;
      if (alive.current) setBusy(false);
    }
  }
  async function templates(kind: FinancialFileKind) {
    setError("");
    setTemplateBusy(true);
    try {
      const data =
        templateCache.current ??
        (await operation<Record<FinancialFileKind, string>>(
          `${path}/template`,
        ));
      if (!alive.current) return;
      templateCache.current = data;
      const url = URL.createObjectURL(
        new Blob([data[kind]], { type: "text/csv;charset=utf-8" }),
      );
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `${kind}.csv`;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch {
      if (alive.current)
        setError(
          "Templates could not be downloaded. Retry the download before preparing your files.",
        );
    } finally {
      if (alive.current) setTemplateBusy(false);
    }
  }
  return (
    <section
      className="space-y-4 rounded border p-4"
      aria-label="Import historical balance source"
    >
      <h2 className="text-lg font-semibold">1. Preview source balances</h2>
      <p className="text-sm">
        Supply documents, settlements and allocations from one complete source
        snapshot. The combined UTF-8 CSV files may be up to 1 MiB. Preview saves
        the source for review; it does not create invoices or payments.
      </p>
      <div className="flex flex-wrap gap-2">
        {financialFileKinds.map((kind) => (
          <Button
            type="button"
            key={kind}
            variant="outline"
            disabled={busy || templateBusy}
            onClick={() => void templates(kind)}
          >
            Download {kind} template
          </Button>
        ))}
      </div>
      <fieldset disabled={busy} className="grid gap-3 sm:grid-cols-2">
        <label>
          Source system
          <Input
            value={sourceSystem}
            maxLength={80}
            placeholder="legacy-export"
            onChange={(e) => {
              changed();
              setSourceSystem(e.target.value);
            }}
          />
        </label>
        <label>
          Source batch reference
          <Input
            value={batchKey}
            maxLength={120}
            onChange={(e) => {
              changed();
              setBatchKey(e.target.value);
            }}
          />
        </label>
        <label>
          Source as-of date
          <Input
            type="date"
            value={cutoverDate}
            onChange={(e) => {
              changed();
              setCutoverDate(e.target.value);
            }}
          />
        </label>
        <label>
          Currency
          <Input value="USD" readOnly />
        </label>
        <label>
          Source customers owe (USD)
          <Input
            inputMode="decimal"
            value={ar}
            onChange={(e) => {
              changed();
              setAr(e.target.value);
            }}
            placeholder="Enter source total"
          />
        </label>
        <label>
          Source owed to suppliers (USD)
          <Input
            inputMode="decimal"
            value={ap}
            onChange={(e) => {
              changed();
              setAp(e.target.value);
            }}
            placeholder="Enter source total"
          />
        </label>
        <label className="sm:col-span-2">
          Credits and refunds source completeness
          <select
            className="block min-h-11 w-full rounded border bg-background p-2"
            value={completeness}
            onChange={(e) => {
              changed();
              setCompleteness(e.target.value as typeof completeness);
            }}
          >
            <option value="unknown">Not yet confirmed</option>
            <option value="confirmed">
              I checked the source for all credits and refunds
            </option>
          </select>
        </label>
        {financialFileKinds.map((kind) => (
          <div className="space-y-1 sm:col-span-2" key={kind}>
            <label>
              {kind}.csv
              <Input
                type="file"
                accept=".csv,text/csv"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  void choose(kind, file);
                }}
              />
            </label>
            {files[kind] && (
              <details>
                <summary>
                  {files[kind]!.fileName} — view original source text
                </summary>
                <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded bg-muted p-2 text-xs">
                  {files[kind]!.csv}
                </pre>
              </details>
            )}
          </div>
        ))}
      </fieldset>
      <p className="text-sm">
        If there are no settlements or allocations, use a header-only template.
        An absent file is not evidence of zero payments.
      </p>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <Button disabled={busy} onClick={() => void preview()}>
        {busy ? "Checking source…" : "Preview historical balances"}
      </Button>
    </section>
  );
}

function BatchReview({
  batch,
  onSaved,
  discardGuard,
}: {
  batch: FinancialCutoverBatch;
  onSaved: (batch: FinancialCutoverBatch) => void;
  discardGuard: { current: () => boolean };
}) {
  const [search, setSearch] = useState("");
  const choices = useOperation<Choices>(
    `${path}/choices?${new URLSearchParams({ q: search })}`,
    batch.status !== "committed" ? ["owner"] : [],
  );
  const [mappings, setMappings] = useState<FinancialCutoverMapping[]>(
    batch.mappings ?? [],
  );
  const [documentIds, setDocumentIds] = useState<Record<string, string>>(
    Object.fromEntries(
      (batch.documentLinks ?? []).map((link) => [
        link.sourceDocumentId,
        link.entityId,
      ]),
    ),
  );
  const [note, setNote] = useState(batch.reviewNote ?? "");
  const [dirty, setDirty] = useState(false);
  const [historical, setHistorical] = useState(false);
  const [authority, setAuthority] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [uncertain, setUncertain] = useState(false);
  const [needsReload, setNeedsReload] = useState(false);
  const confirmDiscard = useUnsavedChanges(
    dirty && batch.status !== "committed" && !uncertain,
  );
  useEffect(() => {
    discardGuard.current = confirmDiscard;
    return () => {
      discardGuard.current = () => true;
    };
  }, [discardGuard, confirmDiscard]);
  const partyLabels = useRef(
    retainedLabels(batch.mappedTargets, "partyId", "partyName"),
  );
  const jobLabels = useRef(
    retainedLabels(batch.mappedTargets, "jobId", "jobName"),
  );
  const alive = useRef(true);
  const pending = useRef(false);
  const commitAttempt = useRef<{
    revision: number;
    reviewFingerprint: string;
    approvalId: string;
  } | null>(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const edit = () => {
    setDirty(true);
    setHistorical(false);
    setAuthority(false);
    setError("");
  };
  const parties = [
    ...new Map(
      batch.graph.documents.map((document) => [
        `${document.direction}:${document.sourcePartyId}`,
        {
          direction: document.direction,
          sourcePartyId: document.sourcePartyId,
        },
      ]),
    ).values(),
  ];
  async function run(
    work: () => Promise<FinancialCutoverBatch>,
    commit = false,
  ) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const next = await work();
      if (alive.current) {
        if (
          next.id !== batch.id ||
          next.sourceSystem !== batch.sourceSystem ||
          next.batchKey !== batch.batchKey ||
          !next.readOnlyHistorical ||
          next.postingAuthority !== "quickbooks"
        )
          throw new Error(
            "The response belongs to a different source batch. Reload this saved batch before continuing.",
          );
        setUncertain(false);
        setNeedsReload(false);
        onSaved(next);
      }
    } catch (failure) {
      if (alive.current) {
        if (commit) setUncertain(true);
        else setNeedsReload(true);
        setError(
          failure instanceof Error
            ? failure.message
            : "The result was not confirmed. Reload this saved source batch before trying another action.",
        );
      }
    } finally {
      pending.current = false;
      if (alive.current) setBusy(false);
    }
  }
  function chooseParty(
    direction: "ar" | "ap",
    sourcePartyId: string,
    id: string,
  ) {
    const candidates =
      direction === "ar" ? choices.data?.customers : choices.data?.suppliers;
    const selected = candidates?.find((item) => item.id === id);
    if (selected) partyLabels.current.set(selected.id, selected.name);
    setMappings((old) => [
      ...old.filter(
        (item) =>
          item.direction !== direction || item.sourcePartyId !== sourcePartyId,
      ),
      ...(selected
        ? [
            {
              direction,
              sourcePartyId,
              partyId: selected.id,
              partyRevision: selected.revision,
              jobs: [],
            },
          ]
        : []),
    ]);
    edit();
  }
  function chooseJob(
    direction: "ar" | "ap",
    sourcePartyId: string,
    sourceJobId: string,
    id: string,
  ) {
    const job = choices.data?.jobs.find((item) => item.id === id);
    if (job) jobLabels.current.set(job.id, job.name);
    setMappings((old) =>
      old.map((item) =>
        item.direction === direction && item.sourcePartyId === sourcePartyId
          ? {
              ...item,
              jobs: [
                ...(item.jobs ?? []).filter(
                  (value) => value.sourceJobId !== sourceJobId,
                ),
                ...(job
                  ? [{ sourceJobId, jobId: job.id, jobRevision: job.revision }]
                  : []),
              ],
            }
          : item,
      ),
    );
    edit();
  }
  async function review() {
    const missing = parties.some((source) => {
      const selected = mappings.find(
        (m) =>
          m.direction === source.direction &&
          m.sourcePartyId === source.sourcePartyId,
      );
      const jobs = batch.graph.documents
        .filter(
          (d) =>
            d.direction === source.direction &&
            d.sourcePartyId === source.sourcePartyId &&
            d.sourceJobId,
        )
        .map((d) => d.sourceJobId!);
      return (
        !selected ||
        jobs.some((id) => !selected.jobs?.some((job) => job.sourceJobId === id))
      );
    });
    if (missing || note.trim().length < 10) {
      setError(
        missing
          ? "Choose the customer or supplier and every referenced job explicitly. Refine the search if the correct record is missing."
          : "Explain the source and mapping review in at least 10 characters.",
      );
      return;
    }
    const company = choices.data?.company;
    const links: DocumentLink[] = [];
    for (const [sourceDocumentId, id] of Object.entries(documentIds)) {
      if (!id.trim()) continue;
      if (!/^\d{1,30}$/.test(id.trim()) || !company) {
        setError(
          "A QuickBooks document link needs its known numeric ID and the currently connected company. Leave it blank when the attribution is not established.",
        );
        return;
      }
      const previous = batch.documentLinks?.find(
        (link) => link.sourceDocumentId === sourceDocumentId,
      );
      if (
        previous &&
        (previous.connectionId !== company.connectionId ||
          previous.realmId !== company.realmId ||
          previous.environment !== company.environment)
      ) {
        setError(
          "An existing document attribution belongs to a different connection. Clear it and save a fresh source review before entering a replacement link.",
        );
        return;
      }
      links.push({
        sourceDocumentId,
        connectionId: company.connectionId,
        realmId: company.realmId,
        environment: company.environment,
        entityId: id.trim(),
      });
    }
    await run(() =>
      operation<FinancialCutoverBatch>(
        `${path}/${encodeURIComponent(batch.id)}/review`,
        "POST",
        {
          revision: batch.revision,
          previewFingerprint: batch.previewFingerprint,
          mappings,
          documentLinks: links,
          note: note.trim(),
        },
      ),
    );
  }
  const committed = batch.status === "committed";
  return (
    <section
      aria-label="Selected historical balance batch"
      className="space-y-5 rounded border p-4"
    >
      <header>
        <h2 className="text-xl font-semibold">
          Historical snapshot as of {batch.cutoverDate}
        </h2>
        <p className="text-sm">
          {batch.sourceSystem} · {batch.batchKey} · {batch.status}
        </p>
      </header>
      <BalanceTotals batch={batch} />
      {batch.graph.warnings.length > 0 && (
        <div role="status" className="rounded border border-amber-400 p-3">
          <h3 className="font-semibold">Original source warnings</h3>
          <ul className="list-disc pl-5">
            {batch.graph.warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
          <p>
            These original warnings remain preserved; later report confirmations
            are recorded separately below. These amounts do not establish
            complete payment history or current account status.
          </p>
        </div>
      )}
      <HistoricalDocuments batch={batch} />
      <details>
        <summary>Original source files and provenance</summary>
        <p className="text-sm">
          Private source attachments retain the submitted source bytes. They are
          evidence downloads, not accounting exports.
        </p>
        <ul>
          {financialFileKinds.map((kind) => (
            <li key={kind}>
              <a
                className="underline"
                href={`/api${path}/${encodeURIComponent(batch.id)}/source/${kind}`}
                download
              >
                Download original {kind}.csv
              </a>
            </li>
          ))}
        </ul>
      </details>
      {!committed && (
        <section
          className="space-y-3"
          aria-label="Map historical source records"
        >
          <h3 className="text-lg font-semibold">2. Match source records</h3>
          <p className="text-sm">
            Choose the existing customer or supplier for each source identity.
            No name or amount is matched automatically.
          </p>
          <fieldset
            disabled={busy || uncertain || needsReload}
            className="space-y-3"
          >
            <label>
              Search existing people and jobs
              <Input
                value={search}
                maxLength={80}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Refine by name or reference"
              />
            </label>
            {choices.isLoading && (
              <p role="status">Loading matching choices…</p>
            )}
            {choices.isError && (
              <p role="alert">
                Existing choices could not be loaded. Refresh this page before
                reviewing mappings.
              </p>
            )}
            {choices.data?.truncated &&
              Object.values(choices.data.truncated).some(Boolean) && (
                <p className="text-sm">
                  Some choices are not shown. Refine the search to find the
                  exact record; the first result is not selected for you.
                </p>
              )}
            {parties.map((source) => {
              const selected = mappings.find(
                (item) =>
                  item.direction === source.direction &&
                  item.sourcePartyId === source.sourcePartyId,
              );
              const candidates =
                source.direction === "ar"
                  ? choices.data?.customers
                  : choices.data?.suppliers;
              const jobs = [
                ...new Set(
                  batch.graph.documents
                    .filter(
                      (d) =>
                        d.direction === source.direction &&
                        d.sourcePartyId === source.sourcePartyId &&
                        d.sourceJobId,
                    )
                    .map((d) => d.sourceJobId!),
                ),
              ];
              return (
                <div
                  key={`${source.direction}:${source.sourcePartyId}`}
                  className="space-y-2 rounded border p-3"
                >
                  <label>
                    {source.direction === "ar" ? "Customer" : "Supplier"} for
                    source {source.sourcePartyId}
                    <select
                      className="block min-h-11 w-full rounded border bg-background p-2"
                      value={selected?.partyId ?? ""}
                      onChange={(e) =>
                        chooseParty(
                          source.direction,
                          source.sourcePartyId,
                          e.target.value,
                        )
                      }
                    >
                      <option value="">Choose the exact existing record</option>
                      {selected &&
                        !candidates?.some(
                          (item) => item.id === selected.partyId,
                        ) && (
                          <option value={selected.partyId}>
                            {partyLabels.current.get(selected.partyId) ??
                              "Previously reviewed selection — search to inspect it"}
                          </option>
                        )}
                      {candidates?.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  {jobs.map((sourceJobId) => {
                    const selectedJob = selected?.jobs?.find(
                      (item) => item.sourceJobId === sourceJobId,
                    );
                    const availableJobs =
                      choices.data?.jobs.filter(
                        (job) => job.customerId === selected?.partyId,
                      ) ?? [];
                    return (
                      <label className="block" key={sourceJobId}>
                        Existing job for source {sourceJobId}
                        <select
                          className="block min-h-11 w-full rounded border bg-background p-2"
                          disabled={!selected}
                          value={selectedJob?.jobId ?? ""}
                          onChange={(e) =>
                            chooseJob(
                              source.direction,
                              source.sourcePartyId,
                              sourceJobId,
                              e.target.value,
                            )
                          }
                        >
                          <option value="">
                            Choose this customer's existing job
                          </option>
                          {selectedJob &&
                            !availableJobs.some(
                              (job) => job.id === selectedJob.jobId,
                            ) && (
                              <option value={selectedJob.jobId}>
                                {jobLabels.current.get(selectedJob.jobId) ??
                                  "Previously reviewed job — search to inspect it"}
                              </option>
                            )}
                          {availableJobs.map((job) => (
                            <option key={job.id} value={job.id}>
                              {job.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    );
                  })}
                </div>
              );
            })}
            <details>
              <summary>Optional known QuickBooks document links</summary>
              <p className="text-sm">
                These links record attribution only. They do not verify a
                provider balance or create a transaction.{" "}
                {choices.data?.company
                  ? `Current company: ${choices.data.company.companyName || "Name unavailable"} (${choices.data.company.environment}).`
                  : "No connected company is available for attribution."}
              </p>
              {batch.graph.documents.map((document) => (
                <label className="block" key={document.sourceId}>
                  Known QuickBooks{" "}
                  {document.direction === "ar" ? "invoice" : "bill"} ID for{" "}
                  {document.reference}
                  <Input
                    value={documentIds[document.sourceId] ?? ""}
                    inputMode="numeric"
                    disabled={!choices.data?.company}
                    onChange={(e) => {
                      setDocumentIds((old) => ({
                        ...old,
                        [document.sourceId]: e.target.value,
                      }));
                      edit();
                    }}
                    placeholder="Leave blank if not established"
                  />
                </label>
              ))}
            </details>
            <label className="block">
              Source and mapping review note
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
          </fieldset>
          <Button
            disabled={
              busy ||
              uncertain ||
              needsReload ||
              choices.isLoading ||
              choices.isError
            }
            onClick={() => void review()}
          >
            Save source mapping review
          </Button>
        </section>
      )}
      {!committed && batch.status === "reviewed" && !dirty && (
        <section className="space-y-3" aria-label="Approve historical import">
          <h3 className="text-lg font-semibold">
            3. Approve the reviewed source
          </h3>
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              checked={historical}
              disabled={busy}
              onChange={(e) => setHistorical(e.target.checked)}
            />
            I reviewed the source totals and mappings. These are historical
            balances only.
          </label>
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              checked={authority}
              disabled={busy}
              onChange={(e) => setAuthority(e.target.checked)}
            />
            QuickBooks remains responsible for payments, refunds and transaction
            posting on these old documents.
          </label>
          <Button
            disabled={busy || needsReload || !historical || !authority}
            onClick={() =>
              void run(() =>
                operation<FinancialCutoverBatch>(
                  `${path}/${encodeURIComponent(batch.id)}/approve`,
                  "POST",
                  {
                    revision: batch.revision,
                    reviewFingerprint: batch.reviewFingerprint,
                    confirmHistoricalOnly: true,
                    confirmQuickBooksAuthority: true,
                  },
                ),
              )
            }
          >
            Approve historical import
          </Button>
          <p className="text-sm">
            This records your Owner review. It does not manufacture independent
            bookkeeper acceptance.
          </p>
        </section>
      )}
      {!committed && batch.status === "approved" && !dirty && (
        <section className="space-y-3" aria-label="Commit historical import">
          <h3 className="text-lg font-semibold">
            4. Save the historical register
          </h3>
          <p>
            Saving adds only this historical source graph. It does not create
            current invoices, payments, stock or QuickBooks transactions.
          </p>
          <Button
            disabled={busy || uncertain || needsReload}
            onClick={() => {
              if (!batch.approval || !batch.reviewFingerprint) return;
              commitAttempt.current ??= {
                revision: batch.revision,
                reviewFingerprint: batch.reviewFingerprint,
                approvalId: batch.approval.id,
              };
              void run(
                () =>
                  operation<FinancialCutoverBatch>(
                    `${path}/${encodeURIComponent(batch.id)}/commit`,
                    "POST",
                    commitAttempt.current,
                  ),
                true,
              );
            }}
          >
            Save historical register
          </Button>
        </section>
      )}
      {needsReload && !uncertain && (
        <div
          role="alert"
          className="space-y-2 rounded border border-amber-500 p-3"
        >
          <p>
            This source review must be reloaded before another approval or save.
            Your existing source and mapping choices remain available for
            comparison.
          </p>
          <Button
            disabled={busy}
            variant="outline"
            onClick={() =>
              void run(() =>
                operation<FinancialCutoverBatch>(
                  `${path}/${encodeURIComponent(batch.id)}`,
                ),
              )
            }
          >
            Reload saved source review
          </Button>
        </div>
      )}
      {uncertain && (
        <div
          role="alert"
          className="space-y-2 rounded border border-amber-500 p-3"
        >
          <p>
            The save outcome is unconfirmed. Do not create another source batch.
            Check this saved batch first; a retry uses the same reviewed
            approval.
          </p>
          <Button
            disabled={busy}
            variant="outline"
            onClick={() =>
              void run(() =>
                operation<FinancialCutoverBatch>(
                  `${path}/${encodeURIComponent(batch.id)}`,
                ),
              )
            }
          >
            Check saved import
          </Button>
          {commitAttempt.current && (
            <Button
              disabled={busy}
              variant="outline"
              onClick={() =>
                void run(
                  () =>
                    operation<FinancialCutoverBatch>(
                      `${path}/${encodeURIComponent(batch.id)}/commit`,
                      "POST",
                      commitAttempt.current,
                    ),
                  true,
                )
              }
            >
              Retry the same approved save
            </Button>
          )}
        </div>
      )}
      {committed && <ReportReconciliation batch={batch} onSaved={onSaved} />}
      {committed && <FinancialOpeningCosts batchId={batch.id} />}
      {busy && <p role="status">Saving or checking this historical batch…</p>}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}

function BalanceTotals({ batch }: { batch: FinancialCutoverBatch }) {
  const t = batch.graph.totals;
  return (
    <section
      aria-label="Historical source control totals"
      className="overflow-x-auto"
    >
      <table className="w-full text-sm">
        <caption className="text-left font-semibold">
          Source control totals in USD — as of {batch.cutoverDate}
        </caption>
        <thead>
          <tr>
            {[
              "Source side",
              "Gross",
              "Deposits applied",
              "Other cash applied",
              "Credits applied",
              "Open balance",
            ].map((label) => (
              <th scope="col" className="p-2 text-left" key={label}>
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr>
            <th scope="row" className="p-2 text-left">
              Customers owe
            </th>
            {[
              t.arGrossCents,
              t.arDepositCents,
              t.arCashCents,
              t.arCreditCents,
              t.arOpenCents,
            ].map((value, i) => (
              <td className="p-2" key={i}>
                {financialMoney(value)}
              </td>
            ))}
          </tr>
          <tr>
            <th scope="row" className="p-2 text-left">
              Owed to suppliers
            </th>
            {[
              t.apGrossCents,
              t.apDepositCents,
              t.apCashCents,
              t.apCreditCents,
              t.apOpenCents,
            ].map((value, i) => (
              <td className="p-2" key={i}>
                {financialMoney(value)}
              </td>
            ))}
          </tr>
        </tbody>
      </table>
    </section>
  );
}

function HistoricalDocuments({ batch }: { batch: FinancialCutoverBatch }) {
  const partyName = (direction: "ar" | "ap", sourcePartyId: string) => {
    const target = batch.mappedTargets.find(
      (
        value,
      ): value is {
        direction: string;
        sourcePartyId: string;
        partyName: string;
      } =>
        typeof value === "object" &&
        value !== null &&
        "direction" in value &&
        value.direction === direction &&
        "sourcePartyId" in value &&
        value.sourcePartyId === sourcePartyId &&
        "partyName" in value &&
        typeof value.partyName === "string",
    );
    return target?.partyName;
  };
  return (
    <section
      className="overflow-x-auto"
      aria-label="Historical source documents"
    >
      <table className="w-full text-sm">
        <caption className="text-left font-semibold">
          Source documents — historical, not current Works invoices
        </caption>
        <thead>
          <tr>
            {[
              "Reference",
              "Type",
              "Reviewed party",
              "Document date",
              "Due date",
              "Gross",
              "Deposit",
              "Other cash",
              "Credit",
              "Open",
              "Source status",
            ].map((label) => (
              <th className="p-2 text-left" key={label}>
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {batch.graph.documents.map((document) => (
            <tr className="border-t" key={document.sourceId}>
              <td className="p-2">
                {document.reference}
                <span className="block text-xs text-muted-foreground">
                  Source {document.sourceId}
                </span>
              </td>
              <td className="p-2">
                {document.direction === "ar"
                  ? "Customer invoice"
                  : "Supplier bill"}
              </td>
              <td className="p-2">
                {partyName(document.direction, document.sourcePartyId) ??
                  "Not mapped"}
                <span className="block text-xs text-muted-foreground">
                  Source {document.sourcePartyId}
                </span>
              </td>
              <td className="p-2">{document.documentDate ?? "Unknown"}</td>
              <td className="p-2">{document.dueDate ?? "Unknown"}</td>
              {[
                document.grossCents,
                document.depositCents,
                document.cashCents,
                document.creditCents,
                document.openCents,
              ].map((value, i) => (
                <td className="p-2" key={i}>
                  {financialMoney(value)}
                </td>
              ))}
              <td className="p-2">
                {historicalSettlementLabel(document.openCents)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-2 text-sm">
        A zero source balance means settled at the source date only. It is not
        current “Paid in full,” evidence of later activity, or proof of
        historical profitability.
      </p>
    </section>
  );
}

function ReportReconciliation({
  batch,
  onSaved,
}: {
  batch: FinancialCutoverBatch;
  onSaved: (batch: FinancialCutoverBatch) => void;
}) {
  const [ar, setAr] = useState("");
  const [ap, setAp] = useState("");
  const [reference, setReference] = useState("");
  const [note, setNote] = useState("");
  const [acceptanceNote, setAcceptanceNote] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [completenessConfirmed, setCompletenessConfirmed] = useState(false);
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const attempt = useRef<{
    requestKey: string;
    expectedArOpenCents: number;
    expectedApOpenCents: number;
    evidenceReference: string;
    note: string;
    creditsAndRefundsCompletenessConfirmed: boolean;
  } | null>(null);
  const alive = useRef(true);
  const pending = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  async function run(work: () => Promise<FinancialCutoverBatch>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const value = await work();
      if (
        value.id !== batch.id ||
        value.sourceSystem !== batch.sourceSystem ||
        value.batchKey !== batch.batchKey ||
        !value.readOnlyHistorical ||
        value.postingAuthority !== "quickbooks"
      )
        throw new Error(
          "The response does not match this historical source batch. Reload the saved batch before continuing.",
        );
      if (alive.current) onSaved(value);
    } catch (failure) {
      if (alive.current)
        setError(
          failure instanceof Error
            ? failure.message
            : "The report check was not confirmed. Reload the saved batch before retrying.",
        );
    } finally {
      pending.current = false;
      if (alive.current) setBusy(false);
    }
  }
  function changed() {
    attempt.current = null;
  }
  function reconcile() {
    const arOpen = sourceControlCents(ar),
      apOpen = sourceControlCents(ap);
    if (
      arOpen === null ||
      apOpen === null ||
      !reference.trim() ||
      note.trim().length < 10
    ) {
      setError(
        "Enter both external report totals, its evidence reference, and an explanation of at least 10 characters.",
      );
      return;
    }
    attempt.current ??= {
      requestKey: crypto.randomUUID(),
      expectedArOpenCents: arOpen,
      expectedApOpenCents: apOpen,
      evidenceReference: reference.trim(),
      note: note.trim(),
      creditsAndRefundsCompletenessConfirmed: completenessConfirmed,
    };
    void run(() =>
      operation<FinancialCutoverBatch>(
        `${path}/${encodeURIComponent(batch.id)}/reconciliations`,
        "POST",
        attempt.current,
      ),
    );
  }
  return (
    <section
      className="space-y-3 rounded border p-4"
      aria-label="Historical source reconciliation"
    >
      <h3 className="text-lg font-semibold">Compare an external report</h3>
      <p className="text-sm">
        This records a comparison with report totals you supply. It does not
        fetch or verify QuickBooks documents. Retain the actual report and any
        separately verified provider references.
      </p>
      <fieldset disabled={busy} className="grid gap-3 sm:grid-cols-2">
        <label>
          Report customers owe (USD)
          <Input
            inputMode="decimal"
            value={ar}
            onChange={(e) => {
              changed();
              setAr(e.target.value);
            }}
          />
        </label>
        <label>
          Report owed to suppliers (USD)
          <Input
            inputMode="decimal"
            value={ap}
            onChange={(e) => {
              changed();
              setAp(e.target.value);
            }}
          />
        </label>
        <label className="sm:col-span-2">
          Report evidence reference
          <Input
            value={reference}
            maxLength={500}
            onChange={(e) => {
              changed();
              setReference(e.target.value);
            }}
          />
        </label>
        <label className="sm:col-span-2">
          What you compared
          <Textarea
            value={note}
            minLength={10}
            maxLength={1000}
            onChange={(e) => {
              changed();
              setNote(e.target.value);
            }}
          />
        </label>
        <label className="flex items-start gap-2 sm:col-span-2">
          <input
            type="checkbox"
            checked={completenessConfirmed}
            onChange={(e) => {
              changed();
              setCompletenessConfirmed(e.target.checked);
            }}
          />
          I checked that this report and referenced evidence include all credits
          and refunds as of the source date.
        </label>
      </fieldset>
      <Button disabled={busy} onClick={reconcile}>
        Record report comparison
      </Button>
      <p className="text-sm">
        Saved report comparisons: {batch.reconciliations.length}. Independent
        accounting signoff is not inferred from matching totals.
      </p>
      {batch.reconciliations.length > 0 && (
        <ul className="space-y-2">
          {batch.reconciliations.map((item, index) => (
            <li className="rounded border p-3 text-sm" key={item.id}>
              <p className="font-semibold">
                Report comparison {index + 1} ·{" "}
                {item.matches
                  ? "Source totals match the supplied report"
                  : "Totals differ — accounting review required"}
              </p>
              <p>
                Report customers owe: {financialMoney(item.expectedArOpenCents)}
                . Report owed to suppliers:{" "}
                {financialMoney(item.expectedApOpenCents)}.
              </p>
              <p>Evidence: {item.evidenceReference}</p>
              <p>{item.note}</p>
              <p>
                {item.creditsAndRefundsCompletenessConfirmed
                  ? "The recording Owner explicitly confirmed credits and refunds are complete in the referenced source evidence."
                  : "No additional credits and refunds completeness confirmation was recorded with this report."}
              </p>
              <p>
                Recorded {new Date(item.recordedAt).toLocaleString()}.
                QuickBooks documents were not verified by this comparison.
              </p>
            </li>
          ))}
        </ul>
      )}
      {!batch.acceptance && (
        <fieldset disabled={busy} className="space-y-3">
          <legend className="font-semibold">
            Record your Owner source acceptance
          </legend>
          <label className="block">
            Reviewed report comparison
            <select
              className="block min-h-11 w-full rounded border bg-background p-2"
              value={selected}
              onChange={(e) => {
                setSelected(e.target.value);
                setConfirmed(false);
              }}
            >
              <option value="">
                Choose a report comparison with matching totals
              </option>
              {batch.reconciliations.map((item, index) => (
                <option disabled={!item.matches} key={item.id} value={item.id}>
                  Report comparison {index + 1}
                  {item.matches ? " — totals match" : " — totals differ"}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            Source acceptance note
            <Textarea
              value={acceptanceNote}
              minLength={10}
              maxLength={1000}
              onChange={(e) => setAcceptanceNote(e.target.value)}
            />
          </label>
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(e) => setConfirmed(e.target.checked)}
            />
            I checked the source reconciliation and referenced evidence. Record
            this action as my signed-in Owner account.
          </label>
          <p className="text-sm">
            Keep any independent bookkeeper approval as separate evidence. This
            action does not assert that someone else signed.
          </p>
          {batch.graph.warnings.length > 0 &&
            !batch.reconciliations.some(
              (item) =>
                item.id === selected &&
                item.matches &&
                item.creditsAndRefundsCompletenessConfirmed,
            ) && (
              <p className="text-sm">
                The original source completeness warning remains recorded.
                Before acceptance, choose a matching report comparison with an
                explicit credits and refunds completeness confirmation.
              </p>
            )}
          <Button
            disabled={
              busy ||
              !batch.reconciliations.some(
                (item) => item.id === selected && item.matches,
              ) ||
              (batch.graph.warnings.length > 0 &&
                !batch.reconciliations.some(
                  (item) =>
                    item.id === selected &&
                    item.creditsAndRefundsCompletenessConfirmed,
                )) ||
              !confirmed ||
              acceptanceNote.trim().length < 10
            }
            onClick={() =>
              void run(() =>
                operation<FinancialCutoverBatch>(
                  `${path}/${encodeURIComponent(batch.id)}/acceptance`,
                  "POST",
                  {
                    reconciliationId: selected,
                    note: acceptanceNote.trim(),
                    confirmSourceReconciled: true,
                  },
                ),
              )
            }
          >
            Record my source acceptance
          </Button>
        </fieldset>
      )}
      {batch.acceptance && (
        <div role="status">
          <p>
            The retained Owner source acceptance was recorded{" "}
            {new Date(batch.acceptance.acceptedAt).toLocaleString()}.
          </p>
          <p>{batch.acceptance.note}</p>
          <p>
            Current transactions and independent accounting review remain
            separate.
          </p>
        </div>
      )}
      {busy && <p role="status">Recording historical evidence…</p>}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}
