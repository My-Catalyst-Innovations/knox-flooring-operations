import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { JobScopeRevisions } from "./JobScopeRevisions";
import type { Job } from "@/lib/types";

const state = vi.hoisted(() => ({
  user: {
    id: "owner-1",
    role: "owner",
    actualRole: "owner",
    previewRole: null,
  } as any,
  data: {} as any,
  query: vi.fn(),
  operation: vi.fn(),
  refetch: vi.fn(),
  refresh: vi.fn(),
}));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: state.user }) }));
vi.mock("@/lib/operations", () => ({
  operation: state.operation,
  useOperation: (path: string, roles: string[]) => {
    state.query(path, roles);
    return {
      data: state.data,
      isLoading: false,
      isError: false,
      refetch: state.refetch,
    };
  },
  useRefreshOperations: () => state.refresh,
}));

const job = () =>
  ({
    id: "job-1",
    jobNumber: "J-TEST",
    revision: 4,
    estRevenue: 1000,
    materialEstimate: 300,
    laborEstimate: 200,
    estGrossProfit: 500,
  }) as Job;
const projection = {
  estRevenue: 1100,
  materialEstimate: 390,
  laborEstimate: 230,
  estGrossProfit: 480,
  grossMarginPct: (480 / 1100) * 100,
  marginDecreased: true,
};
const revision = (overrides: Record<string, unknown> = {}) => ({
  id: "change-1",
  requestKey: "37317157-8d6e-47f3-b353-4b3b747e4601",
  requestFingerprint: "a".repeat(64),
  expectedJobRevision: 4,
  reviewedBy: "owner-1",
  status: "Draft",
  description: "Add the adjoining room",
  additionalPrice: 100,
  additionalMaterialCost: 90,
  additionalLaborCost: 30,
  baseProposalId: "original-quote",
  shareToken: "additional-token",
  createdAt: "2026-12-15T15:00:00Z",
  acceptedAt: null,
  signature: "",
  convertedInvoiceId: null,
  sourceCurrent: true,
  projection,
  ...overrides,
});
const review = () => ({
  jobId: "job-1",
  jobNumber: "J-TEST",
  currentJobRevision: 4,
  baseAgreements: [
    {
      id: "original-quote",
      acceptedAt: "2026-12-01T12:00:00Z",
      estimatedPrice: 1000,
      shareToken: "original-token",
    },
  ],
  currentForecast: {
    revenue: 1000,
    materialCost: 300,
    laborCost: 200,
    grossProfit: 500,
    marginPct: 50,
  },
  revisions: [] as any[],
});
function fill() {
  fireEvent.change(screen.getByLabelText("Original signed agreement"), {
    target: { value: "original-quote" },
  });
  fireEvent.change(screen.getByLabelText("Additional work description"), {
    target: { value: "Add the adjoining room" },
  });
  fireEvent.change(screen.getByLabelText("Additional customer price"), {
    target: { value: "100" },
  });
  fireEvent.change(screen.getByLabelText("Additional material forecast"), {
    target: { value: "90" },
  });
  fireEvent.change(screen.getByLabelText("Additional labor forecast"), {
    target: { value: "30" },
  });
}
beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  state.user = {
    id: "owner-1",
    role: "owner",
    actualRole: "owner",
    previewRole: null,
  };
  state.data = review();
  state.refetch.mockImplementation(async () => ({ data: state.data }));
  state.operation.mockResolvedValue({});
});
afterEach(cleanup);

it.each(["sales", "operations", "installer", null])(
  "does not mount financial controls or call extra APIs for %s",
  (role) => {
    state.user = role
      ? { id: role, role, actualRole: role, previewRole: null }
      : null;
    render(<JobScopeRevisions job={job()} />);
    expect(state.query).not.toHaveBeenCalled();
    expect(state.operation).not.toHaveBeenCalled();
    expect(screen.queryByText("Additional work")).not.toBeInTheDocument();
  },
);
it("does not use an Owner's preview to expose financial controls", () => {
  state.user = {
    id: "owner-1",
    role: "operations",
    actualRole: "owner",
    previewRole: "operations",
  };
  render(<JobScopeRevisions job={job()} />);
  expect(state.query).not.toHaveBeenCalled();
  expect(screen.queryByText("Additional work")).not.toBeInTheDocument();
});
it("requires explicit forecast review and shows the proposed lower margin without changing the signed agreement", () => {
  render(<JobScopeRevisions job={job()} />);
  fill();
  expect(
    screen.getByRole("checkbox", {
      name: /reviewed the current and proposed forecast/i,
    }),
  ).not.toBeChecked();
  expect(
    screen.getByRole("button", { name: "Prepare additional-work draft" }),
  ).toBeDisabled();
  expect(screen.getByText(/margin decreases/i)).toBeVisible();
  expect(screen.getByTestId("scope-proposed-forecast")).toHaveTextContent(
    "$1,100.00",
  );
  expect(screen.getByTestId("scope-proposed-forecast")).toHaveTextContent(
    "43.6%",
  );
  expect(
    screen.getByRole("link", { name: "View original signed quote" }),
  ).toHaveAttribute("href", "/q/original-token");
  expect(state.operation).not.toHaveBeenCalled();
});
it("sends only the additional work and explicit reviewed baseline through the normal operation helper", async () => {
  state.operation.mockImplementationOnce(async (_path, _method, body) => {
    state.data = {
      ...review(),
      revisions: [revision({ ...body, id: "change-1" })],
    };
    return { jobId: "job-1", revision: state.data.revisions[0], replay: false };
  });
  render(<JobScopeRevisions job={job()} />);
  fill();
  fireEvent.click(
    screen.getByRole("checkbox", {
      name: /reviewed the current and proposed forecast/i,
    }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Prepare additional-work draft" }),
  );
  await waitFor(() => expect(state.operation).toHaveBeenCalledOnce());
  expect(state.operation.mock.calls[0]).toEqual([
    "/jobs/job-1/scope-revisions",
    "POST",
    {
      requestKey: expect.any(String),
      baseProposalId: "original-quote",
      expectedJobRevision: 4,
      description: "Add the adjoining room",
      additionalPrice: 100,
      additionalMaterialCost: 90,
      additionalLaborCost: 30,
      forecastReviewed: true,
    },
  ]);
  expect(state.operation.mock.calls[0][2]).not.toHaveProperty("signature");
  expect(state.operation.mock.calls[0][2]).not.toHaveProperty("status");
});
it("freezes an unknown create and keeps its original key and payload across remount and changed baseline", async () => {
  state.operation.mockRejectedValue(new Error("Response lost"));
  const view = render(<JobScopeRevisions job={job()} />);
  fill();
  fireEvent.click(
    screen.getByRole("checkbox", {
      name: /reviewed the current and proposed forecast/i,
    }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Prepare additional-work draft" }),
  );
  expect(await screen.findByText(/save could not be confirmed/i)).toBeVisible();
  const first = state.operation.mock.calls[0];
  expect(screen.getByLabelText("Additional work description")).toBeDisabled();
  view.unmount();
  state.data = {
    ...review(),
    currentJobRevision: 5,
    currentForecast: { ...review().currentForecast, revenue: 2000 },
  };
  render(
    <JobScopeRevisions job={{ ...job(), revision: 5, estRevenue: 2000 }} />,
  );
  expect(state.operation).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "Retry exact request" }));
  await waitFor(() => expect(state.operation).toHaveBeenCalledTimes(2));
  expect(state.operation.mock.calls[1]).toEqual(first);
  expect(state.operation.mock.calls[1][2].expectedJobRevision).toBe(4);
});
it("holds malformed successful replies instead of silently preparing another draft", async () => {
  render(<JobScopeRevisions job={job()} />);
  fill();
  fireEvent.click(
    screen.getByRole("checkbox", {
      name: /reviewed the current and proposed forecast/i,
    }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Prepare additional-work draft" }),
  );
  expect(await screen.findByText(/save could not be confirmed/i)).toBeVisible();
  expect(screen.getByLabelText("Additional customer price")).toBeDisabled();
  expect(
    screen.getByRole("button", { name: "Retry exact request" }),
  ).toBeVisible();
  expect(state.operation).toHaveBeenCalledOnce();
});
it("never creates or displays another job's stale financial detail", () => {
  state.data = {
    ...review(),
    jobId: "other-job",
    currentForecast: {
      revenue: 987654,
      materialCost: 1,
      laborCost: 1,
      grossProfit: 987652,
      marginPct: 99,
    },
  };
  render(<JobScopeRevisions job={job()} />);
  expect(
    screen.getByText(/scope review does not match this job/i),
  ).toBeVisible();
  expect(screen.queryByText(/987,654/)).not.toBeInTheDocument();
  expect(
    screen.queryByLabelText("Additional work description"),
  ).not.toBeInTheDocument();
  expect(state.operation).not.toHaveBeenCalled();
});
it("holds a changed job until a fresh explicit review instead of rebinding a typed draft", () => {
  const view = render(<JobScopeRevisions job={job()} />);
  fill();
  state.data = { ...review(), currentJobRevision: 5 };
  view.rerender(<JobScopeRevisions job={{ ...job(), revision: 5 }} />);
  expect(screen.getByText(/job or forecast changed/i)).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Prepare additional-work draft" }),
  ).toBeDisabled();
  expect(screen.getByLabelText("Additional work description")).toHaveValue(
    "Add the adjoining room",
  );
  expect(state.operation).not.toHaveBeenCalled();
});
it("offers Apply only for an actual accepted current quote and never sends or signs it automatically", async () => {
  state.data.revisions = [
    revision({ id: "draft" }),
    revision({
      id: "stale",
      status: "Accepted",
      acceptedAt: "2026-12-15",
      signature: "Customer",
      sourceCurrent: false,
    }),
    revision({
      id: "unsigned",
      status: "Accepted",
      acceptedAt: "2026-12-15",
      signature: "",
    }),
    revision({
      id: "ready",
      status: "Accepted",
      acceptedAt: "2026-12-15",
      signature: "Customer",
    }),
    revision({
      id: "already",
      status: "Accepted",
      acceptedAt: "2026-12-15",
      signature: "Customer",
      convertedInvoiceId: "invoice-existing",
    }),
  ];
  render(<JobScopeRevisions job={job()} />);
  expect(
    screen.getAllByRole("button", { name: "Apply accepted additional work" }),
  ).toHaveLength(1);
  expect(screen.getByText(/already applied/i)).toBeVisible();
  fireEvent.click(
    screen.getByRole("button", { name: "Apply accepted additional work" }),
  );
  await waitFor(() => expect(state.operation).toHaveBeenCalledOnce());
  expect(state.operation).toHaveBeenCalledWith(
    "/proposals/ready/convert",
    "POST",
    {},
  );
  expect(JSON.stringify(state.operation.mock.calls)).not.toMatch(
    /send|signature/,
  );
});

const recoveryKey = () =>
  `works.scope-revision.v1:${encodeURIComponent(window.location.origin)}:owner-1:job-1`;
async function unknownDraft() {
  state.operation.mockRejectedValue(new Error("Response lost"));
  const view = render(<JobScopeRevisions job={job()} />);
  fill();
  fireEvent.click(
    screen.getByRole("checkbox", {
      name: /reviewed the current and proposed forecast/i,
    }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Prepare additional-work draft" }),
  );
  expect(await screen.findByText(/save could not be confirmed/i)).toBeVisible();
  return view;
}
it("reconciles an original saved request by fresh read even after its source becomes stale, without auto-applying it", async () => {
  const view = await unknownDraft();
  const pending = JSON.parse(sessionStorage.getItem(recoveryKey())!);
  view.unmount();
  state.data = {
    ...review(),
    currentJobRevision: 5,
    revisions: [revision({ ...pending.body, sourceCurrent: false })],
  };
  render(<JobScopeRevisions job={{ ...job(), revision: 5 }} />);
  expect(await screen.findByText(/original save found/i)).toBeVisible();
  expect(sessionStorage.getItem(recoveryKey())).toBeNull();
  expect(state.operation).toHaveBeenCalledOnce();
  expect(
    screen.queryByRole("button", { name: "Apply accepted additional work" }),
  ).not.toBeInTheDocument();
  expect(screen.getByText(/scope or forecast changed/i)).toBeVisible();
});
it("clears Owner recovery details on a role change and mounts no financial queries for the new role", async () => {
  const view = await unknownDraft();
  const calls = state.query.mock.calls.length;
  state.user = {
    id: "owner-1",
    role: "operations",
    actualRole: "owner",
    previewRole: "operations",
  };
  view.rerender(<JobScopeRevisions job={job()} />);
  await waitFor(() => expect(sessionStorage.getItem(recoveryKey())).toBeNull());
  expect(state.query).toHaveBeenCalledTimes(calls);
  expect(
    screen.queryByLabelText("Additional customer price"),
  ).not.toBeInTheDocument();
});
it.each(["invalid", "expired", "oversized"])(
  "holds a %s recovery note for reconciliation without minting or sending a new request",
  (kind) => {
    const pending = {
      version: 1,
      origin: window.location.origin,
      ownerId: "owner-1",
      jobId: "job-1",
      createdAt: Date.now() - 25 * 60 * 60 * 1000,
      kind: "create",
      body: {
        requestKey: "37317157-8d6e-47f3-b353-4b3b747e4601",
        baseProposalId: "original-quote",
        expectedJobRevision: 4,
        description: "Add the adjoining room",
        additionalPrice: 100,
        additionalMaterialCost: 90,
        additionalLaborCost: 30,
        forecastReviewed: true,
      },
    };
    sessionStorage.setItem(
      recoveryKey(),
      kind === "invalid"
        ? "{bad"
        : kind === "oversized"
          ? "x".repeat(12001)
          : JSON.stringify(pending),
    );
    render(<JobScopeRevisions job={job()} />);
    expect(
      screen.getByText(/recovery note is invalid or expired/i),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Prepare additional-work draft" }),
    ).toBeDisabled();
    expect(state.operation).not.toHaveBeenCalled();
  },
);
it("dispatches nothing when recovery storage fails, retains the same in-memory request and offers only exact retry", async () => {
  render(<JobScopeRevisions job={job()} />);
  fill();
  fireEvent.click(
    screen.getByRole("checkbox", {
      name: /reviewed the current and proposed forecast/i,
    }),
  );
  const storage = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementationOnce(() => {
      throw new Error("Quota exceeded");
    });
  try {
    fireEvent.click(
      screen.getByRole("button", { name: "Prepare additional-work draft" }),
    );
    expect(await screen.findByText(/nothing was sent/i)).toBeVisible();
    expect(state.operation).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Additional work description")).toBeDisabled();
    fireEvent.click(
      screen.getByRole("button", { name: "Retry exact request" }),
    );
    await waitFor(() => expect(state.operation).toHaveBeenCalledOnce());
    expect(JSON.parse(sessionStorage.getItem(recoveryKey())!).body).toEqual(
      state.operation.mock.calls[0][2],
    );
  } finally {
    storage.mockRestore();
  }
});
it("does not enable Apply from a malformed forecast projection", () => {
  state.data.revisions = [
    revision({
      status: "Accepted",
      acceptedAt: "2026-12-15",
      signature: "Customer",
      projection: {},
    }),
  ];
  render(<JobScopeRevisions job={job()} />);
  expect(
    screen.getByText(/scope review does not match this job or is incomplete/i),
  ).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Apply accepted additional work" }),
  ).not.toBeInTheDocument();
  expect(state.operation).not.toHaveBeenCalled();
});
it("clears an uncertain Apply only after a fresh read identifies its already-recorded invoice", async () => {
  state.data.revisions = [
    revision({
      id: "ready",
      status: "Accepted",
      acceptedAt: "2026-12-15",
      signature: "Customer",
    }),
  ];
  state.operation.mockRejectedValueOnce(new Error("Reply lost"));
  const view = render(<JobScopeRevisions job={job()} />);
  fireEvent.click(
    screen.getByRole("button", { name: "Apply accepted additional work" }),
  );
  expect(await screen.findByText(/save could not be confirmed/i)).toBeVisible();
  state.data = {
    ...review(),
    revisions: [
      revision({
        id: "ready",
        status: "Accepted",
        acceptedAt: "2026-12-15",
        signature: "Customer",
        sourceCurrent: false,
        convertedInvoiceId: "invoice-existing",
      }),
    ],
  };
  view.rerender(<JobScopeRevisions job={job()} />);
  expect(await screen.findByText(/original save found/i)).toBeVisible();
  expect(screen.getByText(/already applied/i)).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Apply accepted additional work" }),
  ).not.toBeInTheDocument();
  expect(state.operation).toHaveBeenCalledOnce();
  expect(sessionStorage.getItem(recoveryKey())).toBeNull();
});

it("retains the exact dispatched request after an untyped 400 response", async () => {
  state.operation.mockRejectedValue(
    Object.assign(new Error("Uncertain response"), {
      name: "ApiError",
      status: 400,
      data: { error: "Gateway response" },
    }),
  );
  render(<JobScopeRevisions job={job()} />);
  fill();
  fireEvent.click(
    screen.getByRole("checkbox", {
      name: /reviewed the current and proposed forecast/i,
    }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Prepare additional-work draft" }),
  );
  expect(await screen.findByText(/save could not be confirmed/i)).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Retry exact request" }),
  ).toBeVisible();
  const first = state.operation.mock.calls[0];
  fireEvent.click(screen.getByRole("button", { name: "Retry exact request" }));
  await waitFor(() => expect(state.operation).toHaveBeenCalledTimes(2));
  expect(state.operation.mock.calls[1]).toEqual(first);
});
it.each([{ expectedJobRevision: 5 }, { reviewedBy: "other-owner" }])(
  "does not reconcile an uncertain save to a different reviewed source or actor %j",
  async (change) => {
    state.operation.mockImplementation(async (_p, _m, body) => {
      state.data = {
        ...review(),
        revisions: [revision({ ...body, ...change })],
      };
      return {
        jobId: "job-1",
        revision: state.data.revisions[0],
        replay: true,
      };
    });
    render(<JobScopeRevisions job={job()} />);
    fill();
    fireEvent.click(
      screen.getByRole("checkbox", {
        name: /reviewed the current and proposed forecast/i,
      }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Prepare additional-work draft" }),
    );
    expect(
      await screen.findByText(/save could not be confirmed/i),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Retry exact request" }),
    ).toBeVisible();
  },
);

it("explains imported-job billing as a separate prerequisite without changing its cap or calling the new scope API", () => {
  render(
    <JobScopeRevisions
      job={
        { ...job(), migrationCutover: { state: "committed" } } as unknown as Job
      }
    />,
  );
  expect(
    screen.getByText(
      /Imported job billing permissions need a separate reviewed update/,
    ),
  ).toBeVisible();
  expect(state.query).not.toHaveBeenCalled();
  expect(state.operation).not.toHaveBeenCalled();
});
