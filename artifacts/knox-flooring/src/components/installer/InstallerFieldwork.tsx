import { useRef, useState, type FormEvent } from "react";
import { useAuth } from "@/contexts/auth";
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
type TaskProgress = {
  id: string;
  status: "Open" | "Done";
  taskVersion: string;
};
type SaveAttempt = {
  key: string;
  path: string;
  body: Record<string, unknown>;
  fingerprint: string;
  id: string;
  message: string;
  after?: () => void;
  method: string;
};

// Only the known API rejection contract proves a pre-write input/access refusal.
// A conflict, parse error, network failure or server failure can follow a write.
function rejectedBeforeWrite(failure: unknown): failure is Error {
  if (!(failure instanceof Error) || failure.name !== "ApiError") return false;
  const { status, data } = failure as Error & {
    status?: number;
    data?: unknown;
  };
  return (
    [400, 401, 403, 404, 413, 415, 422].includes(status ?? 0) &&
    Boolean(
      data &&
      typeof data === "object" &&
      !Array.isArray(data) &&
      typeof (data as { error?: unknown }).error === "string" &&
      (data as { error: string }).error.trim(),
    )
  );
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
function confirmedPost(
  result: unknown,
  attempt: SaveAttempt,
  actorId: string,
  guide: WorkGuide,
) {
  if (
    !record(result) ||
    typeof result.createdAt !== "string" ||
    !Number.isFinite(Date.parse(result.createdAt))
  )
    return false;
  const body = attempt.body;
  if (attempt.key === "labor")
    return (
      result.id === "installer-labor:" + actorId + ":" + attempt.id &&
      result.jobId === guide.job.id &&
      result.date === body.date &&
      result.bookingId === body.bookingId &&
      result.crewId === body.crewId &&
      typeof result.crew === "string" &&
      result.crew.length > 0 &&
      typeof result.hours === "number" &&
      Number.isFinite(result.hours) &&
      result.hours === body.hours
    );
  if (attempt.key === "photo") {
    const path =
      typeof body.objectPath === "string" &&
      body.objectPath.startsWith("/api/storage/objects/")
        ? body.objectPath.slice("/api/storage".length)
        : body.objectPath;
    return (
      result.id === "installer-photo:" + actorId + ":" + attempt.id &&
      result.jobId === guide.job.id &&
      result.objectPath === path &&
      result.stage === body.stage &&
      result.caption === body.caption
    );
  }
  if (attempt.key === "material") {
    const material = guide.materials.find((row) => row.id === body.materialId),
      details = result.details;
    return (
      result.id === "installer-material:" + actorId + ":" + attempt.id &&
      Boolean(material) &&
      record(details) &&
      details.materialId === body.materialId &&
      details.materialName === material!.name &&
      details.unit === material!.unit &&
      details.quantity === body.quantity &&
      typeof body.notes === "string" &&
      details.notes === body.notes.trim() &&
      details.status === "office_review" &&
      details.inventoryChanged === false
    );
  }
  return (
    attempt.key === "completion" &&
    result.id === "installer-review:" + actorId + ":" + attempt.id &&
    ["Open", "Done"].includes(String(result.status)) &&
    result.jobCompleted === false
  );
}

/** Uses only the assigned installer boundary; never loads the office store. */
export function InstallerFieldwork({
  guide,
  onSaved,
}: {
  guide: WorkGuide;
  onSaved(): void;
}) {
  const { user } = useAuth();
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
  const progress = useOperation<TaskProgress[]>(`${base}/task-progress`, roles);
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
  const attempt = useRef<SaveAttempt | null>(null);
  const [unconfirmed, setUnconfirmed] = useState<SaveAttempt | null>(null);
  const uploaded = useRef<{ file: File; objectPath: string } | null>(null);
  const { uploadFile, isUploading } = useStoredFileUpload((failure) =>
    setError(failure.message),
  );
  async function perform(savedAttempt: SaveAttempt) {
    if (active.current || user?.role !== "installer" || !user.id) return;
    active.current = true;
    setBusy(savedAttempt.key);
    setError("");
    setNotice("");
    try {
      const result = await operation(
        savedAttempt.path,
        savedAttempt.method,
        savedAttempt.method === "POST"
          ? { ...savedAttempt.body, id: savedAttempt.id }
          : { ...savedAttempt.body, requestKey: savedAttempt.id },
      );
      if (
        savedAttempt.method === "POST" &&
        !confirmedPost(result, savedAttempt, user.id, guide)
      )
        throw new Error(
          "Save could not be confirmed. Retry the original request before recording new work.",
        );
      let confirmedMessage = savedAttempt.message;
      if (savedAttempt.method === "PATCH") {
        const response = result as {
          task?: TaskProgress;
          receipt?: Record<string, unknown>;
          replay?: boolean;
        } | null;
        const receipt = response?.receipt,
          task = response?.task;
        if (
          !task ||
          !receipt ||
          typeof response?.replay !== "boolean" ||
          task.id !==
            decodeURIComponent(savedAttempt.path.split("/").at(-1) ?? "") ||
          !["Open", "Done"].includes(task.status) ||
          !/^[a-f0-9]{64}$/.test(task.taskVersion ?? "") ||
          receipt.requestKey !== savedAttempt.id ||
          receipt.taskId !== task.id ||
          receipt.expectedTaskVersion !==
            savedAttempt.body.expectedTaskVersion ||
          receipt.requestedStatus !== savedAttempt.body.status ||
          receipt.resultingStatus !== savedAttempt.body.status ||
          typeof receipt.resultingTaskVersion !== "string" ||
          !/^[a-f0-9]{64}$/.test(receipt.resultingTaskVersion) ||
          typeof receipt.createdAt !== "string"
        )
          throw new Error(
            "Task save could not be confirmed. Retry the original request before recording new progress.",
          );
        confirmedMessage = response.replay
          ? `Previous task save confirmed. Current task is ${task.status}; no newer office edit was overwritten.`
          : `Task progress saved. Current task is ${task.status}. The job stage is unchanged.`;
      }
      attempt.current = null;
      setUnconfirmed(null);
      setNotice(confirmedMessage);
      savedAttempt.after?.();
      onSaved();
      void labor.refetch();
      void photos.refetch();
      void usage.refetch();
      void requests.refetch();
      void progress.refetch();
    } catch (failure) {
      if (rejectedBeforeWrite(failure)) {
        attempt.current = null;
        setUnconfirmed(null);
      } else {
        setUnconfirmed(savedAttempt);
      }
      setError(
        failure instanceof Error
          ? failure.message
          : "Your work could not be confirmed.",
      );
    } finally {
      active.current = false;
      setBusy("");
    }
  }
  async function save(
    key: string,
    path: string,
    body: Record<string, unknown>,
    message: string,
    after?: () => void,
    method = "POST",
  ) {
    if (
      active.current ||
      (key === "completion" &&
        (!freshTaskRead ||
          !tasksDone ||
          requests.isError ||
          requests.isLoading))
    )
      return;
    const fingerprint = JSON.stringify(body);
    const previous = attempt.current;
    if (
      previous &&
      (previous.key !== key ||
        previous.path !== path ||
        previous.method !== method ||
        previous.fingerprint !== fingerprint)
    ) {
      setError(
        "The previous save is still unconfirmed. Retry that exact save before changing your work.",
      );
      return;
    }
    const savedAttempt = previous ?? {
      key,
      path,
      body: Object.freeze({ ...body }),
      fingerprint,
      id: crypto.randomUUID(),
      message,
      after,
      method,
    };
    attempt.current = savedAttempt;
    await perform(savedAttempt);
  }
  const prevent = (event: FormEvent, action: () => void) => {
    event.preventDefault();
    action();
  };
  const progressMalformed =
    Array.isArray(progress.data) &&
    progress.data.some(
      (row) =>
        !record(row) ||
        typeof row.id !== "string" ||
        !["Open", "Done"].includes(String(row.status)) ||
        typeof row.taskVersion !== "string" ||
        !/^[a-f0-9]{64}$/.test(row.taskVersion),
    );
  const freshTaskRead =
    Array.isArray(progress.data) &&
    !progressMalformed &&
    !progress.isError &&
    !progress.isLoading &&
    !progress.isFetching;
  const invalidRecords =
    progressMalformed ||
    [labor, photos, usage, requests, progress].some(
      (query) => query.data !== undefined && !Array.isArray(query.data),
    );
  const laborRows = Array.isArray(labor.data) ? labor.data : [];
  const photoRows = Array.isArray(photos.data) ? photos.data : [];
  const usageRows = Array.isArray(usage.data) ? usage.data : [];
  const requestRows = Array.isArray(requests.data) ? requests.data : [];
  const taskRows = Array.isArray(progress.data) ? progress.data : [];
  const disabled = Boolean(
    busy || isUploading || invalidRecords || unconfirmed,
  );
  const booking = guide.bookings.find((row) => row.id === bookingId);
  const selectedMaterial = guide.materials.find((row) => row.id === materialId);
  const pendingReview = requestRows.some((row) => row.status === "Open");
  const tasksDone =
    freshTaskRead &&
    guide.tasks.length > 0 &&
    guide.tasks.every(
      (task) => taskRows.find((row) => row.id === task.id)?.status === "Done",
    );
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
      {(invalidRecords ||
        [labor, photos, usage, requests, progress].some(
          (query) => query.isError,
        )) && (
        <p role="alert">
          Saved field records could not load.{" "}
          <Button
            variant="link"
            onClick={() => {
              void labor.refetch();
              void photos.refetch();
              void usage.refetch();
              void requests.refetch();
              void progress.refetch();
            }}
          >
            Retry field records
          </Button>
        </p>
      )}
      {unconfirmed && (
        <div className="space-y-2 rounded-md border p-3 text-sm">
          <p role="status">
            Your previous save may have reached the server. Its original details
            are kept for an exact retry. Do not leave this page or enter it
            again as new work until the result is confirmed. If the conflict
            continues, ask the office to reconcile the saved record.
          </p>
          <Button
            disabled={Boolean(busy || isUploading)}
            onClick={() => void perform(unconfirmed)}
          >
            {busy ? "Retrying…" : "Retry previous save"}
          </Button>
        </div>
      )}
      <fieldset
        disabled={Boolean(busy || isUploading || unconfirmed)}
        className="min-w-0 space-y-5 border-0 p-0"
      >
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
                Record the crew work once. These hours are not individual
                payroll and do not set labor rates.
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
              Ask operations to add the job materials before recording
              quantities.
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
            {guide.tasks.map((assignedTask) => {
              const recorded = taskRows.find(
                (row) => row.id === assignedTask.id,
              );
              const task = {
                ...assignedTask,
                status: recorded?.status ?? assignedTask.status,
              };
              return (
                <li
                  key={task.id}
                  className="flex flex-wrap items-center justify-between gap-2"
                >
                  <span>
                    {task.title} · {task.status}
                  </span>
                  <Button
                    disabled={
                      disabled ||
                      progress.isError ||
                      !recorded ||
                      !/^[a-f0-9]{64}$/.test(recorded.taskVersion)
                    }
                    variant="outline"
                    onClick={() =>
                      void save(
                        `task-${task.id}`,
                        `/tasks/${encodeURIComponent(task.id)}`,
                        {
                          status: task.status === "Done" ? "Open" : "Done",
                          expectedTaskVersion: recorded!.taskVersion,
                        },
                        "Task progress saved. The job stage is unchanged.",
                        undefined,
                        "PATCH",
                      )
                    }
                  >
                    {task.status === "Done" ? "Reopen task" : "Mark task Done"}
                  </Button>
                </li>
              );
            })}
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
      </fieldset>
    </section>
  );
}
