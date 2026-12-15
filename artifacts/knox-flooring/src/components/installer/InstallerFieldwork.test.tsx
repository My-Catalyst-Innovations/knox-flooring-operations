import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { InstallerFieldwork } from "./InstallerFieldwork";
import type { WorkGuide } from "@/lib/work-guides";

const mocks = vi.hoisted(() => ({
  operation: vi.fn(),
  refetch: vi.fn(),
  upload: vi.fn(),
  requests: [] as unknown,
  failed: false,
  progress: [] as any[],
  progressFailed: false,
  progressLoading: false,
  progressFetching: false,
}));
vi.mock("@/contexts/auth", () => ({
  useAuth: () => ({ user: { id: "installer", role: "installer" } }),
}));
vi.mock("@/lib/operations", () => ({
  operation: mocks.operation,
  useOperation: (path: string, roles: string[]) => {
    expect(roles).toEqual(["installer"]);
    expect(path).toMatch(
      /^\/jobs\/assigned\/(labor|photos|material-observations|completion-requests|task-progress)$/,
    );
    return {
      data: path.endsWith("completion-requests")
        ? mocks.requests
        : path.endsWith("task-progress")
          ? mocks.progress
          : [],
      refetch: mocks.refetch,
      isError:
        mocks.failed ||
        (path.endsWith("task-progress") && mocks.progressFailed),
      isLoading: path.endsWith("task-progress") && mocks.progressLoading,
      isFetching: path.endsWith("task-progress") && mocks.progressFetching,
    };
  },
}));
vi.mock("@/lib/file-upload", () => ({
  supportedImageTypes: "image/jpeg",
  fileSrc: (path: string) => path,
  useStoredFileUpload: () => ({ uploadFile: mocks.upload, isUploading: false }),
}));
const fixture = (): WorkGuide => ({
  job: {
    id: "assigned",
    jobNumber: "J-1",
    customerName: "Fictional",
    status: "In Progress",
    address: "Site",
    city: "Knoxville",
    flooringType: "LVP",
    scopeOfWork: "Install LVP",
    rooms: [],
  },
  tasks: [
    {
      id: "own-task",
      title: "Install living room",
      status: "Open",
      bookingId: "booking",
      startAt: "2026-12-07T14:00:00Z",
      endAt: "2026-12-07T18:00:00Z",
    },
  ],
  bookings: [
    {
      id: "booking",
      crewId: "crew",
      crewName: "Assigned crew",
      startAt: "2026-12-07T14:00:00Z",
      endAt: "2026-12-07T18:00:00Z",
    },
  ],
  materials: [{ id: "job-material", name: "LVP", quantity: 30, unit: "box" }],
  installation: [],
  warehouse: null,
  orders: [],
  selectedOrderId: null,
  ownUpdates: [],
  checkedAt: "2026-12-07T14:00:00Z",
});
beforeEach(() => {
  vi.clearAllMocks();
  mocks.requests = [];
  mocks.failed = false;
  mocks.progressFailed = false;
  mocks.progressLoading = false;
  mocks.progressFetching = false;
  mocks.progress = [
    { id: "own-task", status: "Open", taskVersion: "a".repeat(64) },
  ];
  mocks.operation.mockImplementation(async (path, method, body) => {
    if (method !== "PATCH") {
      const createdAt = "2026-12-15T15:00:00Z";
      if (path.endsWith("/labor"))
        return {
          ...body,
          id: "installer-labor:installer:" + body.id,
          jobId: "assigned",
          crew: "Assigned crew",
          createdAt,
        };
      if (path.endsWith("/photos"))
        return {
          ...body,
          id: "installer-photo:installer:" + body.id,
          jobId: "assigned",
          createdAt,
        };
      if (path.endsWith("/material-observations"))
        return {
          id: "installer-material:installer:" + body.id,
          createdAt,
          details: {
            materialId: body.materialId,
            materialName: "LVP",
            unit: "box",
            quantity: body.quantity,
            notes: body.notes.trim(),
            status: "office_review",
            inventoryChanged: false,
          },
        };
      if (path.endsWith("/completion-requests"))
        return {
          id: "installer-review:installer:" + body.id,
          status: "Open",
          createdAt,
          jobCompleted: false,
        };
      return {};
    }
    const receipt = {
      requestKey: body.requestKey,
      taskId: "own-task",
      requestedStatus: body.status,
      expectedTaskVersion: body.expectedTaskVersion,
      resultingStatus: body.status,
      resultingTaskVersion: "b".repeat(64),
      createdAt: "2026-12-15T15:00:00Z",
    };
    mocks.progress = [
      { id: "own-task", status: body.status, taskVersion: "b".repeat(64) },
    ];
    return { task: mocks.progress[0], receipt, replay: false };
  });
  mocks.upload.mockImplementation(async (_file, purpose, job, attach) => {
    expect(purpose).toBe("job-photo");
    expect(job).toBe("assigned");
    await attach("/objects/private-photo");
  });
});
afterEach(cleanup);

it("keeps malformed field responses from crashing the page or enabling writes", () => {
  mocks.requests = { error: "Unexpected response shape" };
  render(<InstallerFieldwork guide={fixture()} onSaved={vi.fn()} />);
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Saved field records could not load.",
  );
  expect(screen.getByRole("button", { name: "Save labor" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Mark task Done" })).toBeDisabled();
  expect(
    screen.getByRole("button", { name: "Request completion" }),
  ).toBeDisabled();
  expect(mocks.operation).not.toHaveBeenCalled();
});

it("saves labor with the assigned booking and reuses the exact ID after an uncertain response", async () => {
  const saved = vi.fn();
  mocks.operation.mockRejectedValueOnce(new Error("Response lost"));
  render(<InstallerFieldwork guide={fixture()} onSaved={saved} />);
  fireEvent.change(screen.getByLabelText("Performed crew hours"), {
    target: { value: "4.5" },
  });
  fireEvent.change(screen.getByLabelText("Labor notes"), {
    target: { value: "Living room installed" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save labor" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Response lost");
  expect(saved).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Retry previous save" }));
  expect(await screen.findByText("Labor entry saved.")).toBeVisible();
  expect(mocks.operation.mock.calls[0]).toEqual(mocks.operation.mock.calls[1]);
  expect(mocks.operation).toHaveBeenLastCalledWith(
    "/jobs/assigned/labor",
    "POST",
    expect.objectContaining({
      id: expect.any(String),
      bookingId: "booking",
      crewId: "crew",
      hours: 4.5,
      notes: "Living room installed",
    }),
  );
  expect(JSON.stringify(mocks.operation.mock.calls)).not.toMatch(
    /cost|rate|revenue/,
  );
});
it("records quantity as an observation without inventory issue or cost commands", async () => {
  render(<InstallerFieldwork guide={fixture()} onSaved={vi.fn()} />);
  fireEvent.change(screen.getByLabelText("Job material"), {
    target: { value: "job-material" },
  });
  fireEvent.change(screen.getByLabelText("Quantity used (box)"), {
    target: { value: "12" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save material usage" }));
  expect(
    await screen.findByText(
      "Material usage saved for office review. Inventory and costs are unchanged.",
    ),
  ).toBeVisible();
  expect(mocks.operation).toHaveBeenCalledWith(
    "/jobs/assigned/material-observations",
    "POST",
    {
      id: expect.any(String),
      materialId: "job-material",
      quantity: 12,
      notes: "",
    },
  );
  expect(mocks.operation).toHaveBeenCalledTimes(1);
});
it("keeps the same uploaded photo and idempotency ID when attachment response is lost", async () => {
  mocks.operation.mockRejectedValueOnce(new Error("Lost photo response"));
  render(<InstallerFieldwork guide={fixture()} onSaved={vi.fn()} />);
  const file = new File(["synthetic photo"], "practice.jpg", {
    type: "image/jpeg",
  });
  fireEvent.change(screen.getByLabelText("Take or choose a photo"), {
    target: { files: [file] },
  });
  fireEvent.change(screen.getByLabelText("Photo caption"), {
    target: { value: "Practice completed room" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save photo" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Lost photo response",
  );
  fireEvent.click(screen.getByRole("button", { name: "Retry previous save" }));
  expect(
    await screen.findByText("Photo saved privately for office review."),
  ).toBeVisible();
  expect(mocks.upload).toHaveBeenCalledOnce();
  expect(mocks.operation.mock.calls[0]).toEqual(mocks.operation.mock.calls[1]);
  expect(mocks.operation.mock.calls[0][2]).not.toHaveProperty("public");
});
it("marks only the assigned task Done and waits for saved state before permitting closeout request", async () => {
  const guide = fixture();
  const saved = vi.fn();
  const { rerender } = render(
    <InstallerFieldwork guide={guide} onSaved={saved} />,
  );
  expect(
    screen.getByRole("button", { name: "Request completion" }),
  ).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Mark task Done" }));
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  expect(mocks.operation).toHaveBeenCalledWith("/tasks/own-task", "PATCH", {
    status: "Done",
    expectedTaskVersion: "a".repeat(64),
    requestKey: expect.any(String),
  });
  expect(
    screen.getByRole("button", { name: "Request completion" }),
  ).toBeDisabled();
  guide.tasks[0].status = "Done";
  rerender(<InstallerFieldwork guide={guide} onSaved={saved} />);
  fireEvent.change(screen.getByLabelText("Completion handoff summary"), {
    target: { value: "Please review the saved walkthrough" },
  });
  for (const box of screen.getAllByRole("checkbox")) fireEvent.click(box);
  fireEvent.click(screen.getByRole("button", { name: "Request completion" }));
  expect(
    await screen.findByText(/office review task and handoff were saved/),
  ).toBeVisible();
  expect(mocks.operation).toHaveBeenLastCalledWith(
    "/jobs/assigned/completion-requests",
    "POST",
    expect.objectContaining({
      summary: "Please review the saved walkthrough",
      scopeReviewed: true,
      laborReviewed: true,
      materialsReviewed: true,
      photosReviewed: true,
    }),
  );
  expect(
    mocks.operation.mock.calls.every(
      ([path]) => !String(path).includes("transition"),
    ),
  ).toBe(true);
});
it("shows pending office review and prevents another request; blocks labor without a confirmed booking", () => {
  mocks.requests = [{ id: "request", status: "Open" }];
  const guide = fixture();
  guide.bookings = [];
  render(<InstallerFieldwork guide={guide} onSaved={vi.fn()} />);
  expect(
    screen.getByText("Completion requested — awaiting office review."),
  ).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Request completion" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Save labor" }),
  ).not.toBeInTheDocument();
  expect(
    screen.getByText(/link your assignment to a confirmed crew booking/),
  ).toBeVisible();
});

it("freezes an unconfirmed save and retries its original payload before allowing changed work", async () => {
  mocks.operation.mockRejectedValueOnce(new Error("Response lost"));
  render(<InstallerFieldwork guide={fixture()} onSaved={vi.fn()} />);
  const hours = screen.getByLabelText("Performed crew hours");
  fireEvent.change(hours, { target: { value: "4.5" } });
  fireEvent.change(screen.getByLabelText("Labor notes"), {
    target: { value: "Original work" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save labor" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Response lost");
  expect(hours).toBeDisabled();
  expect(screen.getByLabelText("Labor notes")).toBeDisabled();
  expect(screen.getByRole("button", { name: "Mark task Done" })).toBeDisabled();
  fireEvent.change(hours, { target: { value: "7" } });
  fireEvent.click(screen.getByRole("button", { name: "Retry previous save" }));
  expect(await screen.findByText("Labor entry saved.")).toBeVisible();
  expect(mocks.operation.mock.calls[1]).toEqual(mocks.operation.mock.calls[0]);
  expect(mocks.operation.mock.calls[1][2].hours).toBe(4.5);
  expect(hours).toBeEnabled();
});

it("unlocks corrected inputs only after a typed pre-write validation rejection", async () => {
  const rejected = Object.assign(
    new Error("Please correct the highlighted fields."),
    {
      name: "ApiError",
      status: 400,
      data: {
        error: "Please correct the highlighted fields.",
        details: { fieldErrors: { hours: ["Too large"] } },
      },
    },
  );
  mocks.operation.mockRejectedValueOnce(rejected);
  render(<InstallerFieldwork guide={fixture()} onSaved={vi.fn()} />);
  const hours = screen.getByLabelText("Performed crew hours");
  fireEvent.change(hours, { target: { value: "4" } });
  fireEvent.click(screen.getByRole("button", { name: "Save labor" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Please correct");
  expect(hours).toBeEnabled();
  expect(
    screen.queryByRole("button", { name: "Retry previous save" }),
  ).not.toBeInTheDocument();
  fireEvent.change(hours, { target: { value: "3" } });
  fireEvent.click(screen.getByRole("button", { name: "Save labor" }));
  expect(await screen.findByText("Labor entry saved.")).toBeVisible();
  expect(mocks.operation.mock.calls[1][2].id).not.toBe(
    mocks.operation.mock.calls[0][2].id,
  );
  expect(mocks.operation.mock.calls[1][2].hours).toBe(3);
});

it.each([
  ["ApiError", 409, { error: "Request identity is already in use." }],
  ["ApiError", 500, { error: "Unexpected failure" }],
  ["ResponseParseError", 200, undefined],
  ["ApiError", 400, "Unrecognized proxy reply"],
])(
  "keeps %s %s outcomes unconfirmed until an exact retry resolves them",
  async (name, status, data) => {
    mocks.operation.mockRejectedValueOnce(
      Object.assign(new Error("Confirmation unavailable"), {
        name,
        status,
        data,
      }),
    );
    render(<InstallerFieldwork guide={fixture()} onSaved={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Performed crew hours"), {
      target: { value: "2" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save labor" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Confirmation unavailable",
    );
    expect(screen.getByLabelText("Performed crew hours")).toBeDisabled();
    fireEvent.click(
      screen.getByRole("button", { name: "Retry previous save" }),
    );
    expect(await screen.findByText("Labor entry saved.")).toBeVisible();
    expect(mocks.operation.mock.calls[1]).toEqual(
      mocks.operation.mock.calls[0],
    );
  },
);

it("confirms an original task save while displaying the newer office state without posting it again", async () => {
  mocks.operation.mockRejectedValueOnce(new Error("Response lost"));
  render(<InstallerFieldwork guide={fixture()} onSaved={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Mark task Done" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Response lost");
  const original = mocks.operation.mock.calls[0][2];
  mocks.operation.mockResolvedValueOnce({
    task: { id: "own-task", status: "Open", taskVersion: "c".repeat(64) },
    receipt: {
      requestKey: original.requestKey,
      taskId: "own-task",
      requestedStatus: "Done",
      expectedTaskVersion: original.expectedTaskVersion,
      resultingStatus: "Done",
      resultingTaskVersion: "b".repeat(64),
      createdAt: "2026-12-15T15:00:00Z",
    },
    replay: true,
  });
  fireEvent.click(screen.getByRole("button", { name: "Retry previous save" }));
  expect(
    await screen.findByText(
      /previous task save confirmed.*current task is Open/i,
    ),
  ).toBeVisible();
  expect(mocks.operation.mock.calls[1]).toEqual(mocks.operation.mock.calls[0]);
  expect(mocks.operation).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("button", { name: "Mark task Done" })).toBeEnabled();
});
it("keeps task writes held when a successful reply has no matching durable receipt", async () => {
  mocks.operation.mockResolvedValueOnce({ id: "own-task", status: "Done" });
  render(<InstallerFieldwork guide={fixture()} onSaved={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Mark task Done" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    /task save could not be confirmed/i,
  );
  expect(
    screen.getByRole("button", { name: "Retry previous save" }),
  ).toBeVisible();
  expect(screen.getByRole("button", { name: "Mark task Done" })).toBeDisabled();
});

it.each(["labor", "photo", "material", "completion"])(
  "retains the exact %s attempt on a malformed or foreign successful response",
  async (kind) => {
    const saved = vi.fn();
    const guide = fixture();
    guide.tasks[0].status = "Done";
    mocks.progress = [
      { id: "own-task", status: "Done", taskVersion: "a".repeat(64) },
    ];
    mocks.operation.mockResolvedValueOnce(
      kind === "photo"
        ? {
            id: "foreign-photo",
            jobId: "other-job",
            objectPath: "/objects/private-photo",
            caption: "Private room",
            stage: "In Progress",
            createdAt: "2026-12-15T15:00:00Z",
          }
        : {},
    );
    render(<InstallerFieldwork guide={guide} onSaved={saved} />);
    if (kind === "labor") {
      fireEvent.change(screen.getByLabelText("Performed crew hours"), {
        target: { value: "3" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Save labor" }));
    }
    if (kind === "photo") {
      fireEvent.change(screen.getByLabelText("Take or choose a photo"), {
        target: {
          files: [new File(["synthetic"], "proof.jpg", { type: "image/jpeg" })],
        },
      });
      fireEvent.change(screen.getByLabelText("Photo caption"), {
        target: { value: "Private room" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Save photo" }));
    }
    if (kind === "material") {
      fireEvent.change(screen.getByLabelText("Job material"), {
        target: { value: "job-material" },
      });
      fireEvent.change(screen.getByLabelText("Quantity used (box)"), {
        target: { value: "5" },
      });
      fireEvent.click(
        screen.getByRole("button", { name: "Save material usage" }),
      );
    }
    if (kind === "completion") {
      fireEvent.change(screen.getByLabelText("Completion handoff summary"), {
        target: { value: "Review this saved field handoff" },
      });
      for (const box of screen.getAllByRole("checkbox")) fireEvent.click(box);
      fireEvent.click(
        screen.getByRole("button", { name: "Request completion" }),
      );
    }
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /save could not be confirmed/i,
    );
    expect(saved).not.toHaveBeenCalled();
    if (kind === "labor")
      expect(screen.getByLabelText("Performed crew hours")).toHaveValue(3);
    if (kind === "photo")
      expect(screen.getByLabelText("Photo caption")).toHaveValue(
        "Private room",
      );
    fireEvent.click(
      screen.getByRole("button", { name: "Retry previous save" }),
    );
    await waitFor(() => expect(saved).toHaveBeenCalledOnce());
    expect(mocks.operation.mock.calls[1]).toEqual(
      mocks.operation.mock.calls[0],
    );
    if (kind === "photo") expect(mocks.upload).toHaveBeenCalledOnce();
  },
);
it.each(["failed", "loading", "fetching"])(
  "holds completion when task progress is %s even when stale rows say Done",
  async (mode) => {
    const guide = fixture();
    guide.tasks[0].status = "Done";
    mocks.progress = [
      { id: "own-task", status: "Done", taskVersion: "a".repeat(64) },
    ];
    mocks.progressFailed = mode === "failed";
    mocks.progressLoading = mode === "loading";
    mocks.progressFetching = mode === "fetching";
    render(<InstallerFieldwork guide={guide} onSaved={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Completion handoff summary"), {
      target: { value: "Review the field evidence" },
    });
    for (const box of screen.getAllByRole("checkbox")) fireEvent.click(box);
    expect(
      screen.getByRole("button", { name: "Request completion" }),
    ).toBeDisabled();
    if (mode === "failed")
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Saved field records could not load.",
      );
    fireEvent.submit(
      screen.getByLabelText("Completion handoff summary").closest("form")!,
    );
    await Promise.resolve();
    expect(mocks.operation).not.toHaveBeenCalled();
  },
);
