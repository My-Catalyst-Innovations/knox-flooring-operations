import { useEffect, useRef, useState } from "react";
import { customFetch } from "@workspace/api-client-react";
import { useAuth } from "@/contexts/auth";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { inventorySelect } from "@/lib/purchasing";
import { QuickBooksInvoiceReview } from "./QuickBooksInvoiceReview";
import type { SandboxAccount } from "./SandboxStockItems";

export type QueueRow = {
  id: string;
  entityType: string;
  localId: string;
  action: string;
  status: string;
  warnings: string[];
  lastError?: string | null;
  createdAt: string;
  attempts?: number;
  nextAttemptAt?: string | null;
  accountingReviewRequired?: boolean;
  simulated?: boolean;
};
export type QueuePage = {
  items: QueueRow[];
  total: number;
  filteredTotal: number;
  viewTotal: number;
  statusCounts: Record<string, number>;
  entityCounts: Record<string, number>;
  pageSize: number;
  nextCursor: string | null;
  hasMore: boolean;
  readAt: string;
};
const labels: Record<string, string> = {
  pending_approval: "Awaiting approval",
  approved: "Approved",
  retry: "Retry scheduled",
  processing: "Processing",
  failed: "Failed",
  completed: "Completed",
  reviewed: "Reviewed",
  demo_pending: "Demonstration pending",
  demo_completed: "Demonstration completed",
};
const title = (value: string) => labels[value] ?? value.replaceAll("_", " ");
const dedicated = new Set([
  "vendor_bill",
  "sandbox_stock_item",
  "production_stock_item",
  "stock_return_adjustment",
  "labor_time",
  "job_expense_purchase",
  "job_expense_bill",
  "project",
  "labor",
  "expense",
  "time",
]);
const generic = (row: QueueRow) =>
  !row.simulated &&
  !dedicated.has(row.entityType) &&
  !row.accountingReviewRequired;

export function QuickBooksQueueBrowser({
  connected,
  companyKey,
  accountingEnabled,
  accounts,
  onChanged,
}: {
  connected: boolean;
  companyKey: string;
  accountingEnabled: boolean;
  accounts: SandboxAccount[];
  onChanged(): Promise<void>;
}) {
  const { user } = useAuth();
  const { toast } = useToast();
  const allowed =
    user?.role === "owner" &&
    (user.actualRole ?? user.role) === "owner" &&
    !user.previewRole;
  const context = `${user?.id ?? "none"}:${user?.role ?? "none"}:${user?.actualRole ?? "none"}:${user?.previewRole ?? "none"}:${companyKey}`;
  const currentContext = useRef(context);
  currentContext.current = context;
  const actionVersion = useRef(0);
  const [status, setStatus] = useState("all"),
    [entity, setEntity] = useState("all"),
    [size, setSize] = useState(50);
  const [cursors, setCursors] = useState([""]),
    [index, setIndex] = useState(0),
    [refresh, setRefresh] = useState(0);
  const key = JSON.stringify([
    context,
    status,
    entity,
    size,
    cursors[index],
    refresh,
  ]);
  const current = useRef(key);
  current.current = key;
  const version = useRef(0);
  const [saved, setSaved] = useState<{ key: string; page: QueuePage }>();
  const [loadError, setLoadError] = useState<{
    key: string;
    message: string;
  }>();
  const [loading, setLoading] = useState(false),
    [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<string[]>([]),
    [categories, setCategories] = useState<Record<string, string>>({});
  const page = allowed && saved?.key === key ? saved.page : undefined;
  const error = allowed && loadError?.key === key ? loadError.message : "";
  useEffect(() => {
    actionVersion.current++;
    setBusy(false);
    return () => {
      actionVersion.current++;
    };
  }, [context]);
  function firstPage() {
    setCursors([""]);
    setIndex(0);
    setSelected([]);
    setCategories({});
  }
  function reload() {
    firstPage();
    setRefresh((value) => value + 1);
  }
  useEffect(() => {
    const generation = ++version.current;
    const controller = new AbortController();
    setSelected([]);
    setCategories({});
    setLoadError(undefined);
    if (!allowed) {
      setSaved(undefined);
      setLoading(false);
      return () => {
        controller.abort();
        version.current++;
      };
    }
    setLoading(true);
    const query = new URLSearchParams({
      pageSize: String(size),
      status,
      entityType: entity,
    });
    if (cursors[index]) query.set("cursor", cursors[index]);
    void customFetch<QueuePage>(`/api/quickbooks/queue/page?${query}`, {
      responseType: "json",
      signal: controller.signal,
    })
      .then((value) => {
        if (
          controller.signal.aborted ||
          version.current !== generation ||
          current.current !== key
        )
          return;
        if (
          !value ||
          !Array.isArray(value.items) ||
          !Number.isSafeInteger(value.total) ||
          !Number.isSafeInteger(value.filteredTotal) ||
          !Number.isSafeInteger(value.viewTotal) ||
          value.total < 0 ||
          value.filteredTotal < 0 ||
          value.viewTotal < 0 ||
          value.viewTotal > value.filteredTotal ||
          value.filteredTotal > value.total ||
          !value.statusCounts ||
          !value.entityCounts ||
          (value.hasMore && typeof value.nextCursor !== "string")
        )
          throw new Error(
            "The queue could not be read completely. Refresh it before approving records.",
          );
        setSaved({ key, page: value });
      })
      .catch((cause) => {
        if (
          !controller.signal.aborted &&
          version.current === generation &&
          current.current === key
        )
          setLoadError({
            key,
            message:
              cause instanceof Error
                ? cause.message
                : "The queue could not be loaded. Refresh and try again.",
          });
      })
      .finally(() => {
        if (
          !controller.signal.aborted &&
          version.current === generation &&
          current.current === key
        )
          setLoading(false);
      });
    return () => {
      controller.abort();
      version.current++;
    };
  }, [key, allowed]);

  async function refreshAfterConfirmedAction(isCurrent: () => boolean) {
    if (!isCurrent()) return;
    // A parent refresh cannot undo a confirmed write or leave its selection active.
    reload();
    try {
      await onChanged();
    } catch {
      if (isCurrent())
        toast({
          title: "Settings could not be refreshed",
          description:
            "The action response was received and the queue is reloading. Refresh Settings to update its other details; do not repeat the action.",
        });
    }
  }
  async function action(
    task: () => Promise<unknown>,
    message: string | ((result: unknown) => string),
  ) {
    if (!allowed || busy || loading || !page) return;
    const actionContext = context;
    const actionGeneration = ++actionVersion.current;
    const isCurrent = () =>
      currentContext.current === actionContext &&
      actionVersion.current === actionGeneration;
    setBusy(true);
    try {
      const result = await task();
      if (!isCurrent()) return;
      toast({
        title: typeof message === "function" ? message(result) : message,
      });
      await refreshAfterConfirmedAction(isCurrent);
    } catch (cause) {
      if (isCurrent())
        toast({
          title: "QuickBooks action failed",
          description: cause instanceof Error ? cause.message : String(cause),
          variant: "destructive",
        });
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }
  const selectable =
    page?.items.filter(
      (row) => row.status === "pending_approval" && generic(row),
    ) ?? [];
  const ids = selectable
    .filter((row) => selected.includes(row.id))
    .map((row) => row.id);
  function approvalFeedback(result: unknown) {
    if (
      !Array.isArray(result) ||
      result.some(
        (row) => !row || typeof row.id !== "string" || !ids.includes(row.id),
      )
    )
      return "Approval response needs review. Refresh the queue before continuing.";
    const count = new Set(result.map((row) => row.id)).size;
    return count
      ? `${count} record${count === 1 ? "" : "s"} approved`
      : "No additional records were approved.";
  }
  const needsCategory = selectable.some(
    (row) =>
      ids.includes(row.id) &&
      row.entityType === "estimate" &&
      !categories[row.id],
  );
  const statuses = [
    ...new Set([
      ...Object.keys(labels),
      ...Object.keys(page?.statusCounts ?? {}),
      status,
    ]),
  ];
  const statusTotals = {
    ...Object.fromEntries(
      [
        "pending_approval",
        "approved",
        "retry",
        "processing",
        "failed",
        "completed",
        "reviewed",
      ].map((key) => [key, 0]),
    ),
    ...page?.statusCounts,
  };
  const entities = [
    ...new Set([...Object.keys(page?.entityCounts ?? {}), entity]),
  ]
    .filter((value) => value !== "all")
    .sort();
  if (!allowed)
    return (
      <p className="text-sm text-muted-foreground">
        Exit role preview and sign in as Owner to review the accounting queue.
      </p>
    );
  return (
    <Card>
      <CardHeader>
        <CardTitle>Accounting approval queue</CardTitle>
        <CardDescription>
          Review every queued record, including older work. New queue records
          appear when you refresh.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
          Approval applies only to selected records. Already approved or
          retrying work can run in the background, and approving a selection may
          also start that work. Viewing this list does not approve or retry
          anything.
        </p>
        <div className="flex flex-wrap items-end gap-3">
          <label className="space-y-1 text-sm">
            Status
            <select
              aria-label="Queue status"
              className={inventorySelect}
              value={status}
              disabled={busy}
              onChange={(e) => {
                setStatus(e.target.value);
                firstPage();
              }}
            >
              <option value="all">All statuses</option>
              {statuses
                .filter((value) => value !== "all")
                .map((value) => (
                  <option key={value} value={value}>
                    {title(value)}
                  </option>
                ))}
            </select>
          </label>
          <label className="space-y-1 text-sm">
            Record type
            <select
              aria-label="Queue record type"
              className={inventorySelect}
              value={entity}
              disabled={busy}
              onChange={(e) => {
                setEntity(e.target.value);
                firstPage();
              }}
            >
              <option value="all">All record types</option>
              {entities.map((value) => (
                <option key={value} value={value}>
                  {title(value)}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1 text-sm">
            Records per page
            <select
              aria-label="Queue page size"
              className={inventorySelect}
              value={size}
              disabled={busy}
              onChange={(e) => {
                setSize(Number(e.target.value));
                firstPage();
              }}
            >
              {[25, 50, 100].map((value) => (
                <option key={value}>{value}</option>
              ))}
            </select>
          </label>
          <Button
            type="button"
            variant="outline"
            disabled={busy || loading}
            onClick={reload}
          >
            Refresh queue
          </Button>
        </div>
        {loading && <p role="status">Loading queue…</p>}
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
        {page && (
          <>
            <div role="status" className="space-y-1 text-sm">
              <p>
                {page.total.toLocaleString()} queue records ·{" "}
                {page.filteredTotal.toLocaleString()} match these filters · Page{" "}
                {index + 1}
              </p>
              <p className="text-xs text-muted-foreground">
                Updated {new Date(page.readAt).toLocaleString()}. Counts and
                record statuses can change as work is processed.
              </p>
            </div>
            <p className="text-sm font-medium">All queue statuses</p>
            <dl
              className="flex flex-wrap gap-x-5 gap-y-2 text-sm"
              aria-label="Complete queue status totals"
            >
              {Object.entries(statusTotals)
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([value, count]) => (
                  <div key={value} className="flex gap-1">
                    <dt>{title(value)}:</dt>
                    <dd>{count.toLocaleString()}</dd>
                  </div>
                ))}
            </dl>
            {page.filteredTotal > page.viewTotal && (
              <p role="status" className="text-sm">
                New matching records are available. Refresh the queue to include
                them.
              </p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                disabled={index === 0 || loading || busy}
                onClick={() => setIndex((value) => value - 1)}
              >
                Previous queue page
              </Button>
              <span className="text-sm">
                {page.items.length} records on this page
              </span>
              <Button
                type="button"
                variant="outline"
                disabled={!page.hasMore || loading || busy}
                onClick={() => {
                  if (page.nextCursor) {
                    setCursors((values) => [
                      ...values.slice(0, index + 1),
                      page.nextCursor!,
                    ]);
                    setIndex((value) => value + 1);
                  }
                }}
              >
                Next queue page
              </Button>
            </div>
            {page.items.length === 0 && (
              <p className="text-sm text-muted-foreground">
                {page.total === 0
                  ? "There are no records in this accounting queue."
                  : page.filteredTotal === 0
                    ? "No records match these filters."
                    : "No records remain on this page. Refresh the queue to include new work."}
              </p>
            )}
            {page.items.map((row) => (
              <section
                key={row.id}
                aria-label={`Queue record ${row.id}`}
                className="space-y-2 rounded-lg border p-3 text-sm"
              >
                <div className="flex flex-wrap items-start gap-2">
                  <p className="font-medium capitalize">
                    {title(row.entityType)} · {title(row.action)}
                  </p>
                  <Badge variant="outline">{title(row.status)}</Badge>
                  {row.simulated && (
                    <Badge variant="secondary">Demonstration</Badge>
                  )}
                </div>
                <p className="break-all text-xs text-muted-foreground">
                  Local record {row.localId}
                </p>
                <p className="break-all text-xs text-muted-foreground">
                  Queue reference {row.id}
                </p>
                {row.warnings?.map((warning) => (
                  <p key={warning} className="text-amber-700">
                    {warning}
                  </p>
                ))}
                {row.lastError && (
                  <p className="text-destructive">{row.lastError}</p>
                )}
                {row.status === "pending_approval" && generic(row) && (
                  <>
                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        aria-label={`Select queue record ${row.id}`}
                        disabled={!connected || busy || loading}
                        checked={selected.includes(row.id)}
                        onChange={(e) =>
                          setSelected((value) =>
                            e.target.checked
                              ? [...value, row.id]
                              : value.filter((id) => id !== row.id),
                          )
                        }
                      />
                      Select for approval
                    </label>
                    {row.entityType === "estimate" && (
                      <label className="block text-sm">
                        Estimate sales category
                        <select
                          aria-label={`Estimate sales category for ${row.localId}`}
                          className={inventorySelect}
                          value={categories[row.id] ?? ""}
                          disabled={busy}
                          onChange={(e) =>
                            setCategories((value) => ({
                              ...value,
                              [row.id]: e.target.value,
                            }))
                          }
                        >
                          <option value="">
                            Select an approved service mapping
                          </option>
                          {["Materials", "Labor", "Add-on"].map((value) => (
                            <option key={value}>{value}</option>
                          ))}
                        </select>
                      </label>
                    )}
                  </>
                )}
                {["pending_approval", "failed"].includes(row.status) &&
                  !row.simulated &&
                  row.accountingReviewRequired &&
                  (accountingEnabled ? (
                    <QuickBooksInvoiceReview
                      jobId={row.id}
                      accounts={accounts}
                      onApproved={() =>
                        refreshAfterConfirmedAction(
                          () => currentContext.current === context,
                        )
                      }
                    />
                  ) : (
                    <p>
                      This invoice requires accounting review in the connected
                      QuickBooks company before export.
                    </p>
                  ))}
                {row.status === "failed" && generic(row) && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy || !connected}
                    onClick={() =>
                      void action(
                        () =>
                          customFetch(`/api/quickbooks/queue/${row.id}/retry`, {
                            method: "POST",
                            responseType: "json",
                          }),
                        "Retry scheduled",
                      )
                    }
                  >
                    Retry
                  </Button>
                )}
                {["pending_approval", "failed"].includes(row.status) &&
                  dedicated.has(row.entityType) && (
                    <p className="text-muted-foreground">
                      Use this record's dedicated accounting review. It cannot
                      be approved from this list.
                    </p>
                  )}
              </section>
            ))}
            {selectable.length > 0 && (
              <div className="flex flex-wrap items-center gap-3">
                <p className="text-sm">{ids.length} selected on this page</p>
                <Button
                  type="button"
                  disabled={
                    !connected ||
                    !ids.length ||
                    needsCategory ||
                    busy ||
                    loading
                  }
                  onClick={() =>
                    void action(
                      () =>
                        customFetch("/api/quickbooks/queue/approve", {
                          method: "POST",
                          responseType: "json",
                          body: JSON.stringify({
                            ids,
                            ...(ids.some(
                              (id) =>
                                selectable.find((row) => row.id === id)
                                  ?.entityType === "estimate",
                            )
                              ? {
                                  estimateCategories: Object.fromEntries(
                                    ids
                                      .filter(
                                        (id) =>
                                          selectable.find(
                                            (row) => row.id === id,
                                          )?.entityType === "estimate",
                                      )
                                      .map((id) => [id, categories[id]]),
                                  ),
                                }
                              : {}),
                          }),
                        }),
                      approvalFeedback,
                    )
                  }
                >
                  Approve selected records
                </Button>
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
