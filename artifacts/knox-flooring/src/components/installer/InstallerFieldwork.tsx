import { useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { operation, useOperation } from "@/lib/operations";
import { businessDate } from "@/lib/reporting";
import {
  fileSrc,
  supportedImageTypes,
  useStoredFileUpload,
} from "@/lib/file-upload";
import type { WorkGuide } from "@/lib/work-guides";

const roles = ["installer"];
const selectClass =
  "min-h-11 w-full rounded-md border bg-background px-3 text-sm";
type Photo = { id: string; objectPath: string; caption: string; stage: string };
type Labor = { id: string; hours: number; date: string; crew: string };
type Observation = {
  id: string;
  details: {
    quantity: number;
    unit: string;
    materialName: string;
    notes: string;
  };
};
type Request = { id: string; status: string };

/** Uses only the assigned installer boundary; never loads the office store. */
export function InstallerFieldwork({
  guide,
  onSaved,
}: {
  guide: WorkGuide;
  onSaved(): void;
}) {
  const base = `/jobs/${encodeURIComponent(guide.job.id)}`;
  const labor = useOperation<Labor[]>(`${base}/labor`, roles);
  const photos = useOperation<Photo[]>(`${base}/photos`, roles);
  const usage = useOperation<Observation[]>(
    `${base}/material-observations`,
    roles,
  );
  const requests = useOperation<Request[]>(
    `${base}/completion-requests`,
    roles,
  );
  const [date, setDate] = useState(() => businessDate(new Date()));
  const [bookingId, setBookingId] = useState(
    guide.bookings.length === 1 ? guide.bookings[0].id : "",
  );
  const [hours, setHours] = useState("");
  const [laborNotes, setLaborNotes] = useState("");
  const [materialId, setMaterialId] = useState("");
  const [quantity, setQuantity] = useState("");
  const [materialNotes, setMaterialNotes] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [caption, setCaption] = useState("");
  const [photoStage, setPhotoStage] = useState("In Progress");
  const [summary, setSummary] = useState("");
  const [checks, setChecks] = useState({
    scopeReviewed: false,
    laborReviewed: false,
    materialsReviewed: false,
    photosReviewed: false,
  });
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const active = useRef(false);
  const attempts = useRef(
    new Map<string, { fingerprint: string; id: string }>(),
  );
  const uploaded = useRef<{ file: File; objectPath: string } | null>(null);
  const { uploadFile, isUploading } = useStoredFileUpload((failure) =>
    setError(failure.message),
  );
  async function save(
    key: string,
    path: string,
    body: Record<string, unknown>,
    message: string,
    after?: () => void,
    method = "POST",
  ) {
    if (active.current) return;
    active.current = true;
    setBusy(key);
    setError("");
    setNotice("");
    const fingerprint = JSON.stringify(body);
    if (attempts.current.get(key)?.fingerprint !== fingerprint)
      attempts.current.set(key, { fingerprint, id: crypto.randomUUID() });
    try {
      await operation(
        path,
        method,
        method === "POST"
          ? { ...body, id: attempts.current.get(key)!.id }
          : body,
      );
      attempts.current.delete(key);
      setNotice(message);
      after?.();
      onSaved();
      void labor.refetch();
      void photos.refetch();
      void usage.refetch();
      void requests.refetch();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Your work could not be confirmed. Retry uses the same request.",
      );
    } finally {
      active.current = false;
      setBusy("");
    }
  }
  const prevent = (event: FormEvent, action: () => void) => {
    event.preventDefault();
    action();
  };
  const invalidRecords = [labor, photos, usage, requests].some((query) => query.data !== undefined && !Array.isArray(query.data));
  const laborRows = Array.isArray(labor.data) ? labor.data : [];
  const photoRows = Array.isArray(photos.data) ? photos.data : [];
  const usageRows = Array.isArray(usage.data) ? usage.data : [];
  const requestRows = Array.isArray(requests.data) ? requests.data : [];
  const disabled = Boolean(busy || isUploading || invalidRecords);
  const booking = guide.bookings.find((row) => row.id === bookingId);
  const selectedMaterial = guide.materials.find((row) => row.id === materialId);
  const pendingReview = requestRows.some((row) => row.status === "Open");
  const tasksDone =
    guide.tasks.length > 0 &&
    guide.tasks.every((task) => task.status === "Done");
  async function savePhoto() {
    if (!file || disabled) return;
    const attach = async (objectPath: string) => {
      uploaded.current = { file, objectPath };
      await save(
        "photo",
        `${base}/photos`,
        { objectPath, stage: photoStage, caption },
        "Photo saved privately for office review.",
        () => {
          setFile(null);
          setCaption("");
          uploaded.current = null;
        },
      );
    };
    if (uploaded.current?.file === file)
      await attach(uploaded.current.objectPath);
    else await uploadFile(file, "job-photo", guide.job.id, attach);
  }
  return (
    <section className="space-y-5" aria-label="Installation field actions">
      <header>
        <h2 className="text-xl font-semibold">Record your work</h2>
        <p className="text-sm text-muted-foreground">
          Save real work for this assigned job. Office staff approve cost
          changes, customer photos and final job completion.
        </p>
      </header>
      {error && (
        <p
          role="alert"
          className="rounded-md border border-destructive p-3 text-sm text-destructive"
        >
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="rounded-md border p-3 text-sm">
          {notice}
        </p>
      )}
      {(invalidRecords || [labor, photos, usage, requests].some((query) => query.isError)) && (
        <p role="alert">
          Saved field records could not load.{" "}
          <Button
            variant="link"
            onClick={() => {
              void labor.refetch();
              void photos.refetch();
              void usage.refetch();
              void requests.refetch();
            }}
          >
            Retry field records
          </Button>
        </p>
      )}
      <section
        className="space-y-3 rounded-lg border p-4"
        aria-label="Record labor"
      >
        <h3 className="font-semibold">Labor hours</h3>
        {!guide.bookings.length ? (
          <p className="text-sm">
            Ask operations to link your assignment to a confirmed crew booking
            before recording labor.
          </p>
        ) : (
          <form
            onSubmit={(event) =>
              prevent(event, () => {
                if (booking)
                  void save(
                    "labor",
                    `${base}/labor`,
                    {
                      date,
                      bookingId,
                      crewId: booking.crewId,
                      hours: Number(hours),
                      notes: laborNotes,
                    },
                    "Labor entry saved.",
                    () => {
                      setHours("");
                      setLaborNotes("");
                    },
                  );
              })
            }
            className="grid gap-3 sm:grid-cols-2"
          >
            <label className="space-y-1 text-sm">
              Assigned crew booking
              <select
                required
                className={selectClass}
                value={bookingId}
                onChange={(event) => setBookingId(event.target.value)}
              >
                <option value="">Select booking…</option>
                {guide.bookings.map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.crewName} · {businessDate(new Date(row.startAt))}
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1 text-sm">
              Work date
              <Input
                type="date"
                required
                value={date}
                onChange={(event) => setDate(event.target.value)}
              />
            </label>
            <label className="space-y-1 text-sm">
              Performed crew hours
              <Input
                type="number"
                inputMode="decimal"
                min="0.01"
                max="24"
                step="0.01"
                required
                value={hours}
                onChange={(event) => setHours(event.target.value)}
              />
            </label>
            <label className="space-y-1 text-sm">
              Labor notes
              <Input
                maxLength={1500}
                value={laborNotes}
                onChange={(event) => setLaborNotes(event.target.value)}
              />
            </label>
            <p className="text-xs text-muted-foreground sm:col-span-2">
              Record the crew work once. These hours are not individual payroll
              and do not set labor rates.
            </p>
            <Button disabled={disabled || !booking} type="submit">
              {busy === "labor" ? "Saving…" : "Save labor"}
            </Button>
          </form>
        )}
        <ul className="space-y-1 text-sm">
          {laborRows.map((row) => (
            <li key={row.id}>
              {row.date} · {row.crew} · {row.hours} hours saved
            </li>
          ))}
        </ul>
      </section>
      <section
        className="space-y-3 rounded-lg border p-4"
        aria-label="Record material usage"
      >
        <h3 className="font-semibold">Material usage for office review</h3>
        <p className="text-sm text-muted-foreground">
          Report what was used. This is a field observation; it does not issue
          stock again, change inventory, or charge job costs.
        </p>
        {!guide.materials.length ? (
          <p className="text-sm">
            Ask operations to add the job materials before recording quantities.
          </p>
        ) : (
          <form
            className="space-y-3"
            onSubmit={(event) =>
              prevent(
                event,
                () =>
                  void save(
                    "material",
                    `${base}/material-observations`,
                    {
                      materialId,
                      quantity: Number(quantity),
                      notes: materialNotes,
                    },
                    "Material usage saved for office review. Inventory and costs are unchanged.",
                    () => {
                      setQuantity("");
                      setMaterialNotes("");
                    },
                  ),
              )
            }
          >
            <label className="block space-y-1 text-sm">
              Job material
              <select
                required
                className={selectClass}
                value={materialId}
                onChange={(event) => setMaterialId(event.target.value)}
              >
                <option value="">Select material…</option>
                {guide.materials.map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.name} · {row.unit}
                  </option>
                ))}
              </select>
            </label>
            <label className="block space-y-1 text-sm">
              Quantity used
              {selectedMaterial ? ` (${selectedMaterial.unit})` : ""}
              <Input
                type="number"
                inputMode="decimal"
                required
                min="0.001"
                max="1000000"
                step="0.001"
                value={quantity}
                onChange={(event) => setQuantity(event.target.value)}
              />
            </label>
            <label className="block space-y-1 text-sm">
              Usage notes
              <Input
                maxLength={1500}
                value={materialNotes}
                onChange={(event) => setMaterialNotes(event.target.value)}
              />
            </label>
            <Button disabled={disabled || !selectedMaterial} type="submit">
              Save material usage
            </Button>
          </form>
        )}
        <ul className="text-sm">
          {usageRows.map((row) => (
            <li key={row.id}>
              {row.details.quantity} {row.details.unit}{" "}
              {row.details.materialName} · Saved for office review
            </li>
          ))}
        </ul>
      </section>
      <section
        className="space-y-3 rounded-lg border p-4"
        aria-label="Upload job photo"
      >
        <h3 className="font-semibold">Private progress photos</h3>
        <form
          className="space-y-3"
          onSubmit={(event) => prevent(event, () => void savePhoto())}
        >
          <label className="block space-y-1 text-sm">
            Take or choose a photo
            <Input
              type="file"
              accept={supportedImageTypes}
              capture="environment"
              onChange={(event) => {
                setFile(event.target.files?.[0] ?? null);
                uploaded.current = null;
              }}
            />
          </label>
          <p className="text-xs text-muted-foreground">
            JPEG, PNG, WebP or GIF up to 15 MB. If the phone captures HEIC,
            export a JPEG first.
          </p>
          <label className="block space-y-1 text-sm">
            Photo stage
            <select
              className={selectClass}
              value={photoStage}
              onChange={(event) => setPhotoStage(event.target.value)}
            >
              {["In Progress", "Final Walkthrough", "Completed"].map(
                (stage) => (
                  <option key={stage}>{stage}</option>
                ),
              )}
            </select>
          </label>
          <label className="block space-y-1 text-sm">
            Photo caption
            <Input
              maxLength={1500}
              value={caption}
              onChange={(event) => setCaption(event.target.value)}
            />
          </label>
          <Button disabled={disabled || !file} type="submit">
            {isUploading || busy === "photo" ? "Saving photo…" : "Save photo"}
          </Button>
        </form>
        <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          {photoRows.map((row) => (
            <li key={row.id} className="text-sm">
              <img
                className="aspect-square w-full rounded object-cover"
                src={fileSrc(row.objectPath)}
                alt={row.caption || `${row.stage} job photo`}
                loading="lazy"
              />
              <p>{row.caption || row.stage}</p>
            </li>
          ))}
        </ul>
      </section>
      <section
        className="space-y-3 rounded-lg border p-4"
        aria-label="Assigned tasks"
      >
        <h3 className="font-semibold">Your assigned tasks</h3>
        <p className="text-sm text-muted-foreground">
          Task Done records your progress. It does not complete the job.
        </p>
        <ul className="space-y-3">
          {guide.tasks.map((task) => (
            <li
              key={task.id}
              className="flex flex-wrap items-center justify-between gap-2"
            >
              <span>
                {task.title} · {task.status}
              </span>
              <Button
                disabled={disabled}
                variant="outline"
                onClick={() =>
                  void save(
                    `task-${task.id}`,
                    `/tasks/${encodeURIComponent(task.id)}`,
                    { status: task.status === "Done" ? "Open" : "Done" },
                    "Task progress saved. The job stage is unchanged.",
                    undefined,
                    "PATCH",
                  )
                }
              >
                {task.status === "Done" ? "Reopen task" : "Mark task Done"}
              </Button>
            </li>
          ))}
        </ul>
      </section>
      <section
        className="space-y-3 rounded-lg border p-4"
        aria-label="Request office completion"
      >
        <h3 className="font-semibold">Request completion review</h3>
        <p className="text-sm text-muted-foreground">
          Send a saved handoff to the office task queue. Final job completion
          still requires office approval.
        </p>
        {pendingReview ? (
          <p role="status">Completion requested — awaiting office review.</p>
        ) : (
          <form
            className="space-y-3"
            onSubmit={(event) =>
              prevent(
                event,
                () =>
                  void save(
                    "completion",
                    `${base}/completion-requests`,
                    { summary, ...checks },
                    "Completion requested. The office review task and handoff were saved; the job stage is unchanged.",
                  ),
              )
            }
          >
            <label className="block space-y-1 text-sm">
              Completion handoff summary
              <Textarea
                required
                maxLength={1500}
                value={summary}
                onChange={(event) => setSummary(event.target.value)}
              />
            </label>
            {(
              [
                [
                  "scopeReviewed",
                  "Scope and remaining customer items reviewed",
                ],
                ["laborReviewed", "Labor entries reviewed"],
                ["materialsReviewed", "Material usage and returns reviewed"],
                ["photosReviewed", "Photos and field notes reviewed"],
              ] as const
            ).map(([key, label]) => (
              <label
                key={key}
                className="flex min-h-11 items-center gap-3 text-sm"
              >
                <input
                  type="checkbox"
                  checked={checks[key]}
                  onChange={(event) =>
                    setChecks({ ...checks, [key]: event.target.checked })
                  }
                />
                {label}
              </label>
            ))}
            {!tasksDone && (
              <p className="text-sm">
                Finish your assigned tasks and mark them Done before sending
                this request.
              </p>
            )}
            <Button
              type="submit"
              disabled={
                disabled ||
                !tasksDone ||
                !Object.values(checks).every(Boolean) ||
                !summary.trim() ||
                requests.isError ||
                requests.isLoading
              }
            >
              Request completion
            </Button>
          </form>
        )}
      </section>
    </section>
  );
}
