import { useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  currency,
  operation,
  useOperation,
  useRefreshOperations,
} from "@/lib/operations";
import { inventorySelect } from "@/lib/purchasing";
import {
  expenseReceiptHref,
  jobExportLabel,
  moneyInputCents,
  type AccountingLabor,
  type JobExpense,
  type JobAccountingCosts,
  type JobAccountingOptions,
} from "@/lib/job-accounting";
import { JobCostExportReview } from "./JobCostExportReview";
import { JobQuickBooksProject } from "./JobQuickBooksProject";

const blankExpense = () => ({
  kind: "",
  description: "",
  category: "",
  vendorName: "",
  transactionDate: "",
  dueDate: "",
  relatedLaborEntryId: "",
  currency: "",
  amount: "",
  tax: "",
  receiptDocumentId: "",
  reference: "",
  notes: "",
});
const message = (cause: unknown) =>
  cause instanceof Error
    ? cause.message
    : "The job accounting change could not be saved.";
export function JobAccounting({ jobId }: { jobId: string }) {
  const costs = useOperation<JobAccountingCosts>(
    `/jobs/${jobId}/accounting-costs`,
    ["owner"],
  );
  const options = useOperation<JobAccountingOptions>(
    "/quickbooks/job-costs/options",
    ["owner"],
  );
  const refresh = useRefreshOperations();
  async function changed() {
    await costs.refetch();
    await refresh();
  }
  if (!costs.allowed) return null;
  return (
    <div className="space-y-6">
      <JobQuickBooksProject jobId={jobId} />
      <Card>
        <CardHeader>
          <CardTitle>Reviewed job costs</CardTitle>
          <CardDescription>
            Record individual labor cost and receipt-backed expenses before
            owner accounting approval.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <Button
            variant="outline"
            onClick={() => {
              void costs.refetch();
              void options.refetch();
            }}
          >
            Refresh accounting sources
          </Button>
          {costs.isLoading && <p role="status">Loading job costs…</p>}
          {costs.isError && (
            <p role="alert">
              Job costs could not be loaded. Refresh before entering or
              approving costs.
            </p>
          )}
          {options.isError && (
            <p role="alert">
              Verified QuickBooks choices could not be loaded. Refresh before
              mapping or exporting.
            </p>
          )}
          {costs.data && (
            <>
              <p className="text-sm">
                Reviewed labor:{" "}
                {costs.data.totals.trackedLaborCost === null
                  ? "Not priced"
                  : currency(costs.data.totals.trackedLaborCost)}{" "}
                · {costs.data.totals.unpricedLaborCount} unpriced entries.
                Receipt-backed expenses:{" "}
                {currency(costs.data.totals.trackedExpenseCost)}.
              </p>
              {costs.data.warnings.map((warning) => (
                <p key={warning} role="status" className="text-sm">
                  {warning}
                </p>
              ))}
              {costs.data.labor.length === 0 && (
                <p className="text-sm text-muted-foreground">
                  Log individual hours in Labor entries to review a worker and
                  hourly cost.
                </p>
              )}
              {costs.data.labor.map((entry) => (
                <LaborAccounting
                  key={`${entry.id}:${entry.revision}`}
                  entry={entry}
                  replacedBy={
                    costs.data!.expenses.find(
                      (expense) => expense.relatedLaborEntryId === entry.id,
                    )?.reference
                  }
                  options={options.data}
                  onChanged={changed}
                />
              ))}
            </>
          )}
        </CardContent>
      </Card>
      {costs.data && (
        <ExpenseSources
          jobId={jobId}
          expenses={costs.data.expenses}
          labor={costs.data.labor}
          options={options.data}
          onChanged={changed}
        />
      )}
    </div>
  );
}

function LaborAccounting({
  entry,
  replacedBy,
  options,
  onChanged,
}: {
  entry: AccountingLabor;
  replacedBy?: string;
  options?: JobAccountingOptions;
  onChanged: () => Promise<unknown>;
}) {
  const [editing, setEditing] = useState(false);
  const [workerType, setWorkerType] = useState(
    entry.workerType === "unmapped" ? "" : entry.workerType,
  );
  const [workerId, setWorkerId] = useState(entry.workerExternalId ?? "");
  const [serviceId, setServiceId] = useState(entry.serviceItemExternalId ?? "");
  const [rate, setRate] = useState(
    entry.hourlyCost === null ? "" : String(entry.hourlyCost),
  );
  const [onePerson, setOnePerson] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  function resetReview() {
    setWorkerType(entry.workerType === "unmapped" ? "" : entry.workerType);
    setWorkerId(entry.workerExternalId ?? "");
    setServiceId(entry.serviceItemExternalId ?? "");
    setRate(entry.hourlyCost === null ? "" : String(entry.hourlyCost));
    setOnePerson(false);
    setError("");
  }
  function cancelReview() {
    if (busy) return;
    resetReview();
    setEditing(false);
  }
  const workers =
    workerType === "Employee"
      ? (options?.employees ?? [])
      : workerType === "Vendor"
        ? (options?.vendors ?? [])
        : [];
  const worker = workers.find((item) => item.id === workerId);
  const rateCents = moneyInputCents(rate);
  const unlocked =
    !replacedBy &&
    ["unreviewed", "rejected", "cancelled"].includes(entry.exportState);
  const save = async () => {
    if (busy || !worker || rateCents === null || !onePerson) return;
    setBusy(true);
    setError("");
    try {
      await operation(
        `/jobs/${entry.jobId}/labor/${entry.id}/accounting`,
        "PATCH",
        {
          revision: entry.revision,
          singleWorkerConfirmed: true,
          workerType,
          workerExternalId: worker.id,
          workerName: worker.name,
          serviceItemExternalId: serviceId,
          hourlyCost: rateCents / 100,
        },
      );
      await onChanged();
      setEditing(false);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-3 rounded-md border p-3 text-sm">
      <p className="font-medium">
        {entry.date} · {entry.hours} person-hours · {entry.crew}
      </p>
      <p>
        {entry.costReviewed
          ? `${entry.workerName} · Local cost ${currency(entry.hourlyCost ?? 0)} per hour`
          : "Worker and cost review required"}{" "}
        · {jobExportLabel(entry.exportState)}
      </p>
      {replacedBy && (
        <p>
          Its labor cost is represented by contractor bill {replacedBy}. Review
          that receipt expense instead of exporting the same work as time.
        </p>
      )}
      {unlocked && !editing && (
        <Button
          variant="outline"
          disabled={!options?.company}
          onClick={() => {
            resetReview();
            setEditing(true);
          }}
        >
          Review individual worker and cost
        </Button>
      )}
      {editing && (
        <fieldset disabled={busy} className="space-y-3">
          <label className="block space-y-1">
            Worker type
            <select
              className={inventorySelect}
              value={workerType}
              onChange={(event) => {
                setWorkerType(event.target.value as typeof workerType);
                setWorkerId("");
              }}
            >
              <option value="">Choose employee or vendor</option>
              <option value="Employee">Employee</option>
              <option value="Vendor">Vendor</option>
            </select>
          </label>
          <label className="block space-y-1">
            Verified worker
            <select
              className={inventorySelect}
              value={workerId}
              onChange={(event) => setWorkerId(event.target.value)}
            >
              <option value="">Select one individual worker</option>
              {workers.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name} · {item.id}
                </option>
              ))}
            </select>
          </label>
          <label className="block space-y-1">
            Service item
            <select
              className={inventorySelect}
              value={serviceId}
              onChange={(event) => setServiceId(event.target.value)}
            >
              <option value="">Select a verified service</option>
              {options?.serviceItems.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name} · {item.id}
                </option>
              ))}
            </select>
          </label>
          <label className="block space-y-1">
            Local hourly cost (USD)
            <Input
              inputMode="decimal"
              value={rate}
              onChange={(event) => setRate(event.target.value)}
            />
          </label>
          <p>
            This cost prices the work in this job. It is separate from a
            customer billing rate.
          </p>
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              checked={onePerson}
              onChange={(event) => setOnePerson(event.target.checked)}
            />
            This entry records one person's actual hours. I have split any crew
            total into individual entries and reviewed this cost.
          </label>
          <div className="flex gap-2">
            <Button
              disabled={
                !worker ||
                !options?.serviceItems.some((item) => item.id === serviceId) ||
                rateCents === null ||
                !onePerson
              }
              onClick={() => void save()}
            >
              Save reviewed labor cost
            </Button>
            <Button variant="outline" onClick={cancelReview}>
              Cancel worker review
            </Button>
          </div>
        </fieldset>
      )}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {entry.costReviewed && options && !replacedBy && (
        <JobCostExportReview
          kind="labor"
          source={entry}
          options={options}
          onChanged={onChanged}
        />
      )}
    </div>
  );
}

function ExpenseSources({
  jobId,
  expenses,
  labor,
  options,
  onChanged,
}: {
  jobId: string;
  expenses: JobExpense[];
  labor: AccountingLabor[];
  options?: JobAccountingOptions;
  onChanged: () => Promise<unknown>;
}) {
  const files = useOperation<{ documents: { id: string; name: string }[] }>(
    `/jobs/${jobId}/files`,
    ["owner"],
  );
  const [form, setForm] = useState(blankExpense);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<JobExpense>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const requestKey = useRef(crypto.randomUUID());
  const formId = useId();
  const amountCents = moneyInputCents(form.amount),
    taxCents = moneyInputCents(form.tax);
  const eligibleLabor = labor.filter(
    (entry) =>
      entry.workerType === "Vendor" &&
      entry.singleWorkerConfirmed &&
      entry.workerName === form.vendorName.trim() &&
      ["unreviewed", "rejected", "cancelled"].includes(entry.exportState),
  );
  const issues: Partial<Record<keyof typeof form, string>> = {};
  const calendarDate = (value: string) =>
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(new Date(value + "T00:00:00Z").getTime()) &&
    new Date(value + "T00:00:00Z").toISOString().slice(0, 10) === value;
  if (!["paid_purchase", "contractor_bill"].includes(form.kind))
    issues.kind =
      "Choose whether this is an already paid purchase or an unpaid contractor bill.";
  if (!["materials", "labor", "other"].includes(form.category))
    issues.category = "Choose the cost category recorded on this receipt.";
  if (!form.description.trim() || form.description.trim().length > 1000)
    issues.description =
      "Enter a description of the expense, up to 1,000 characters.";
  if (!form.vendorName.trim() || form.vendorName.trim().length > 150)
    issues.vendorName =
      "Enter the vendor name shown on the receipt, up to 150 characters.";
  if (!calendarDate(form.transactionDate))
    issues.transactionDate = "Enter a valid transaction date from the receipt.";
  if (form.currency !== "USD")
    issues.currency = "Confirm that the receipt currency is USD.";
  if (
    !form.reference.trim() ||
    form.reference.trim().length > 21 ||
    /\p{C}/u.test(form.reference)
  )
    issues.reference =
      "Enter a receipt or bill reference of 1 to 21 characters without control characters.";
  if (amountCents === null || amountCents <= 0 || amountCents > 1_000_000_000)
    issues.amount =
      "Enter a gross receipt amount greater than 0 and no more than $10,000,000, with at most two decimal places.";
  if (taxCents === null || taxCents > 1_000_000_000)
    issues.tax =
      "Enter the tax included in the gross amount, with at most two decimal places; enter 0 if none.";
  else if (amountCents !== null && taxCents > amountCents)
    issues.tax =
      "Tax included in the receipt cannot exceed the gross receipt amount.";
  if (files.isError)
    issues.receiptDocumentId =
      "Receipt documents could not be verified. Choose Refresh receipt documents before saving.";
  else if (
    !files.data?.documents.some((doc) => doc.id === form.receiptDocumentId)
  )
    issues.receiptDocumentId =
      "Choose a receipt document from this job. Upload it in Job files first, then refresh receipt documents.";
  if (form.kind === "contractor_bill") {
    if (!calendarDate(form.dueDate))
      issues.dueDate = "Enter the unpaid contractor bill's due date.";
    else if (
      calendarDate(form.transactionDate) &&
      form.dueDate < form.transactionDate
    )
      issues.dueDate =
        "Bill due date must be on or after the transaction date.";
    if (
      form.relatedLaborEntryId !== "additional" &&
      !eligibleLabor.some((entry) => entry.id === form.relatedLaborEntryId)
    )
      issues.relatedLaborEntryId =
        "Choose whether this bill is additional cost or replaces an eligible recorded labor entry for this vendor.";
  }
  if (form.notes.trim().length > 2000)
    issues.notes = "Keep optional expense notes to 2,000 characters or fewer.";
  const requirements = Object.entries(issues) as [keyof typeof form, string][];
  const valid = requirements.length === 0;
  const fieldId = (key: keyof typeof form) => formId + "-" + key;
  const attributes = (key: keyof typeof form, label: string) => ({
    id: fieldId(key),
    "aria-label": label,
    required: key !== "notes",
    "aria-required": key !== "notes",
    "aria-invalid": Boolean(issues[key]),
    "aria-describedby": issues[key] ? fieldId(key) + "-help" : undefined,
  });
  const issue = (key: keyof typeof form) =>
    issues[key] ? (
      <span
        id={fieldId(key) + "-help"}
        className="block text-xs text-destructive"
      >
        {issues[key]}
      </span>
    ) : null;
  function close() {
    setOpen(false);
    setEditing(undefined);
    setForm(blankExpense());
    requestKey.current = crypto.randomUUID();
    setError("");
  }
  function edit(expense: JobExpense) {
    setEditing(expense);
    setForm({
      kind: expense.kind,
      description: expense.description,
      category: expense.category,
      vendorName: expense.vendorName,
      transactionDate: expense.transactionDate,
      dueDate: expense.dueDate ?? "",
      relatedLaborEntryId:
        expense.relatedLaborEntryId ??
        (expense.kind === "contractor_bill" ? "additional" : ""),
      currency: expense.currency,
      amount: (expense.amountCents / 100).toFixed(2),
      tax: (expense.taxCents / 100).toFixed(2),
      receiptDocumentId: expense.receiptDocumentId,
      reference: expense.reference,
      notes: expense.notes ?? "",
    });
    setError("");
    setOpen(true);
  }
  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !valid) return;
    setBusy(true);
    setError("");
    const body = {
      kind: form.kind,
      description: form.description.trim(),
      category: form.category,
      vendorName: form.vendorName.trim(),
      transactionDate: form.transactionDate,
      dueDate: form.kind === "contractor_bill" ? form.dueDate : null,
      relatedLaborEntryId:
        form.kind === "contractor_bill" &&
        form.relatedLaborEntryId !== "additional"
          ? form.relatedLaborEntryId
          : null,
      currency: form.currency,
      amountCents,
      taxCents,
      receiptDocumentId: form.receiptDocumentId,
      reference: form.reference.trim(),
      notes: form.notes.trim(),
    };
    try {
      await operation(
        `/jobs/${jobId}/expenses${editing ? `/${editing.id}` : ""}`,
        editing ? "PATCH" : "POST",
        {
          ...body,
          ...(editing
            ? { revision: editing.revision }
            : { requestKey: requestKey.current }),
        },
      );
      await onChanged();
      close();
    } catch (cause) {
      setError(message(cause));
      await onChanged();
    } finally {
      setBusy(false);
    }
  }
  const field = (label: string, key: keyof typeof form, type = "text") => (
    <label className="block space-y-1 text-sm">
      {label}
      <span aria-hidden="true">
        {key === "notes" ? " (optional)" : " (Required)"}
      </span>
      <Input
        {...attributes(key, label)}
        type={type}
        value={form[key]}
        onChange={(event) => setForm({ ...form, [key]: event.target.value })}
        {...(key === "reference" ? { maxLength: 21 } : {})}
      />
      {issue(key)}
    </label>
  );
  return (
    <Card>
      <CardHeader>
        <CardTitle>Receipt-backed expenses</CardTitle>
        <CardDescription>
          These costs are added once to job actuals, separately from stock
          issues and manual miscellaneous cost. Use a receipt that has not
          already been recorded in materials or another expense.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!open && (
          <Button
            variant="outline"
            onClick={() => {
              setForm(blankExpense());
              setEditing(undefined);
              setOpen(true);
              void files.refetch();
            }}
          >
            Record receipt-backed expense
          </Button>
        )}
        {open && (
          <form
            aria-label="Receipt expense"
            aria-busy={busy}
            onSubmit={(event) => void save(event)}
            className="space-y-3 rounded-md border p-3"
          >
            <p className="text-sm">
              Fields marked Required must be completed. Expense notes are
              optional. Saving records the local expense; QuickBooks review and
              approval are separate.
            </p>
            <fieldset disabled={busy} className="space-y-3">
              <label className="block space-y-1 text-sm">
                Expense type<span aria-hidden="true"> (Required)</span>
                <select
                  {...attributes("kind", "Expense type")}
                  className={inventorySelect}
                  value={form.kind}
                  onChange={(event) =>
                    setForm({
                      ...form,
                      kind: event.target.value,
                      category:
                        event.target.value === "contractor_bill" ? "labor" : "",
                      dueDate: "",
                    })
                  }
                >
                  <option value="">
                    Choose paid purchase or unpaid contractor bill
                  </option>
                  <option value="paid_purchase">Already paid purchase</option>
                  <option value="contractor_bill">
                    Unpaid contractor labor bill
                  </option>
                </select>
                {issue("kind")}
              </label>
              {field("Description", "description")}
              {field("Vendor on receipt", "vendorName")}
              <label className="block space-y-1 text-sm">
                Cost category<span aria-hidden="true"> (Required)</span>
                <select
                  {...attributes("category", "Cost category")}
                  className={inventorySelect}
                  value={form.category}
                  onChange={(event) =>
                    setForm({ ...form, category: event.target.value })
                  }
                >
                  {form.kind !== "contractor_bill" && (
                    <>
                      <option value="">Choose the recorded job cost</option>
                      <option value="other">Other job expense</option>
                      <option value="materials">Non-stock materials</option>
                    </>
                  )}
                  <option value="labor">Contract labor</option>
                </select>
                {issue("category")}
              </label>
              {field("Transaction date", "transactionDate", "date")}
              {form.kind === "contractor_bill" &&
                field("Bill due date", "dueDate", "date")}
              {form.kind === "contractor_bill" && (
                <label className="block space-y-1 text-sm">
                  Relationship to recorded labor
                  <span aria-hidden="true"> (Required)</span>
                  <select
                    {...attributes(
                      "relatedLaborEntryId",
                      "Relationship to recorded labor",
                    )}
                    className={inventorySelect}
                    value={form.relatedLaborEntryId}
                    onChange={(event) =>
                      setForm({
                        ...form,
                        relatedLaborEntryId: event.target.value,
                      })
                    }
                  >
                    <option value="">
                      Choose how this bill affects recorded labor
                    </option>
                    <option value="additional">
                      Additional cost, separate from every recorded time entry
                    </option>
                    {eligibleLabor.map((entry) => (
                      <option key={entry.id} value={entry.id}>
                        Replace {entry.workerName} · {entry.date} ·{" "}
                        {entry.hours} hours
                      </option>
                    ))}
                  </select>
                  {issue("relatedLaborEntryId")}
                  <span className="block text-xs text-muted-foreground">
                    A linked contractor bill replaces that entry's local hourly
                    cost so it is counted once. Only individually confirmed time
                    for the same vendor is eligible.
                  </span>
                </label>
              )}
              <label className="block space-y-1 text-sm">
                Receipt currency<span aria-hidden="true"> (Required)</span>
                <select
                  {...attributes("currency", "Receipt currency")}
                  className={inventorySelect}
                  value={form.currency}
                  onChange={(event) =>
                    setForm({ ...form, currency: event.target.value })
                  }
                >
                  <option value="">Confirm receipt currency</option>
                  <option value="USD">USD — US dollar</option>
                </select>
                {issue("currency")}
              </label>
              {field("Gross receipt amount (USD)", "amount")}
              {field(
                "Tax included in receipt amount (USD; enter 0 if none)",
                "tax",
              )}
              {field("Receipt or bill reference", "reference")}
              <label className="block space-y-1 text-sm">
                Receipt document<span aria-hidden="true"> (Required)</span>
                <select
                  {...attributes("receiptDocumentId", "Receipt document")}
                  className={inventorySelect}
                  value={form.receiptDocumentId}
                  onChange={(event) =>
                    setForm({ ...form, receiptDocumentId: event.target.value })
                  }
                >
                  <option value="">Select a document from this job</option>
                  {files.data?.documents.map((doc) => (
                    <option key={doc.id} value={doc.id}>
                      {doc.name}
                    </option>
                  ))}
                </select>
                {issue("receiptDocumentId")}
              </label>
              <p className="text-xs text-muted-foreground">
                Upload the receipt in Job files first, then refresh documents.
              </p>
              <Button
                type="button"
                variant="outline"
                onClick={() => void files.refetch()}
              >
                Refresh receipt documents
              </Button>
              {files.isError && (
                <p role="alert">
                  Receipt documents could not load. Refresh before saving.
                </p>
              )}
              {field("Expense notes", "notes")}
              <div
                id={formId + "-requirements"}
                role="status"
                aria-live="polite"
                className="rounded-md border p-3 text-sm"
              >
                {requirements.length ? (
                  <>
                    <p className="font-medium">
                      Before saving, complete or correct:
                    </p>
                    <ul className="mt-2 list-disc space-y-1 pl-5">
                      {requirements.map(([key, reason]) => (
                        <li key={key}>
                          <button
                            type="button"
                            className="text-left underline underline-offset-2"
                            onClick={() =>
                              document.getElementById(fieldId(key))?.focus()
                            }
                          >
                            {reason}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </>
                ) : (
                  <p>
                    Ready to save this local expense. No QuickBooks export or
                    payment is approved by saving.
                  </p>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="submit"
                  aria-describedby={formId + "-requirements"}
                  disabled={!valid || files.isError}
                >
                  {busy
                    ? "Saving…"
                    : editing
                      ? "Save expense changes"
                      : "Save receipt expense"}
                </Button>
                <Button type="button" variant="outline" onClick={close}>
                  Cancel expense
                </Button>
              </div>
            </fieldset>
          </form>
        )}
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
        {expenses.length === 0 && (
          <p className="text-sm text-muted-foreground">
            No receipt-backed expenses recorded.
          </p>
        )}
        {expenses.map((expense) => (
          <div
            key={`${expense.id}:${expense.revision}`}
            className="space-y-3 rounded-md border p-3 text-sm"
          >
            <p className="font-medium">
              {expense.description} · {currency(expense.amountCents / 100)} USD
            </p>
            <p>
              {expense.vendorName} · {expense.transactionDate} ·{" "}
              {expense.kind === "paid_purchase"
                ? "Already paid"
                : "Unpaid bill"}{" "}
              · {jobExportLabel(expense.exportState)}
            </p>
            {expenseReceiptHref(expense.receiptUrl) && (
              <a
                className="underline"
                href={expenseReceiptHref(expense.receiptUrl)!}
                target="_blank"
                rel="noopener noreferrer"
              >
                Open receipt · {expense.receiptName}
              </a>
            )}
            {["unreviewed", "rejected", "cancelled"].includes(
              expense.exportState,
            ) && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => edit(expense)}
              >
                Edit receipt expense
              </Button>
            )}
            {options && (
              <JobCostExportReview
                kind="expense"
                source={expense}
                options={options}
                onChanged={onChanged}
              />
            )}
          </div>
        ))}
      </CardContent>
    </Card>
  );
}
