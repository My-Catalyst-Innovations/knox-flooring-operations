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
}));
vi.mock("@/lib/operations", () => ({
  operation: mocks.operation,
  useOperation: (path: string, roles: string[]) => {
    expect(roles).toEqual(["installer"]);
    expect(path).toMatch(
      /^\/jobs\/assigned\/(labor|photos|material-observations|completion-requests)$/,
    );
    return {
      data: path.endsWith("completion-requests") ? mocks.requests : [],
      refetch: mocks.refetch,
      isError: mocks.failed,
      isLoading: false,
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
  mocks.operation.mockResolvedValue({});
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
  expect(screen.getByRole("alert")).toHaveTextContent("Saved field records could not load.");
  expect(screen.getByRole("button", { name: "Save labor" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Mark task Done" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Request completion" })).toBeDisabled();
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
  fireEvent.click(screen.getByRole("button", { name: "Save labor" }));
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
  fireEvent.click(screen.getByRole("button", { name: "Save photo" }));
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
