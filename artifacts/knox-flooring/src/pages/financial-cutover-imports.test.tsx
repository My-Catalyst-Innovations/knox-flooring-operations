import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FinancialCutoverBatch } from "@workspace/domain";
import FinancialCutoverImports from "./financial-cutover-imports";

const state = vi.hoisted(() => ({
  user: null as any,
  batch: null as any,
  other: null as any,
  choices: null as any,
  detailError: false,
  operation: vi.fn(),
  queries: [] as string[],
}));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: state.user }) }));
vi.mock("@/hooks/use-url-state", async () => {
  const { useState } = await import("react");
  return { useUrlState: () => useState("batch-one") };
});
vi.mock("@/lib/operations", () => ({
  operation: state.operation,
  useOperation: (path: string, roles: string[]) => {
    if (!roles.includes("owner"))
      return { data: undefined, isLoading: false, refetch: vi.fn() };
    state.queries.push(path);
    const data = path.includes("/choices?")
      ? state.choices
      : path === "/financial-cutover-imports"
        ? [state.batch, state.other].filter(Boolean)
        : path.endsWith("batch-two")
          ? state.other
          : state.batch;
    return {
      data,
      isLoading: false,
      isError: state.detailError && path.endsWith("/batch-one"),
      refetch: vi.fn(),
    };
  },
}));

function batch(): FinancialCutoverBatch {
  return {
    id: "batch-one",
    sourceSystem: "legacy-test",
    batchKey: "source-one",
    cutoverDate: "2026-12-10",
    currency: "USD",
    status: "committed",
    revision: 4,
    previewFingerprint: "p",
    reviewFingerprint: "r",
    sourceHashes: { documents: "d", settlements: "s", allocations: "a" },
    graph: {
      documents: [
        {
          sourceId: "00001",
          direction: "ar",
          sourcePartyId: "C01",
          sourceJobId: null,
          reference: '<img src="https://bad.invalid"> old invoice',
          documentDate: null,
          dueDate: null,
          grossCents: 100000,
          depositCents: 20000,
          cashCents: 30000,
          creditCents: 10000,
          openCents: 40000,
        },
        {
          sourceId: "00002",
          direction: "ar",
          sourcePartyId: "C01",
          sourceJobId: null,
          reference: "Settled old invoice",
          documentDate: "2026-12-01",
          dueDate: null,
          grossCents: 40000,
          depositCents: 0,
          cashCents: 40000,
          creditCents: 0,
          openCents: 0,
        },
        {
          sourceId: "AP01",
          direction: "ap",
          sourcePartyId: "V01",
          sourceJobId: null,
          reference: "Old supplier bill",
          documentDate: null,
          dueDate: null,
          grossCents: 60000,
          depositCents: 0,
          cashCents: 10000,
          creditCents: 0,
          openCents: 50000,
        },
      ],
      settlements: [],
      allocations: [],
      totals: {
        arGrossCents: 140000,
        arDepositCents: 20000,
        arCashCents: 70000,
        arCreditCents: 10000,
        arOpenCents: 40000,
        apGrossCents: 60000,
        apDepositCents: 0,
        apCashCents: 10000,
        apCreditCents: 0,
        apOpenCents: 50000,
      },
      warnings: [],
    },
    mappedTargets: [
      {
        direction: "ar",
        sourcePartyId: "C01",
        partyId: "customer-one",
        partyName: "Reviewed source customer",
        revision: 1,
      },
    ],
    mappings: [],
    documentLinks: [],
    reviewNote: null,
    approval: {
      id: "approval-one",
      fingerprint: "r",
      approvedBy: "actual-owner",
      approvedAt: "2026-12-11T12:00:00Z",
    },
    result: {
      documentIds: [],
      settlementIds: [],
      allocationIds: [],
      committedAt: "2026-12-11T12:01:00Z",
      historicalOnly: true,
      postingAuthority: "quickbooks",
    },
    reconciliations: [],
    acceptance: null,
    readOnlyHistorical: true,
    postingAuthority: "quickbooks",
  };
}
beforeEach(() => {
  vi.clearAllMocks();
  state.queries = [];
  state.detailError = false;
  state.user = {
    id: "owner-one",
    role: "owner",
    actualRole: "owner",
    previewRole: null,
    workspaceScope: "tenant-one",
  };
  state.batch = batch();
  state.other = null;
  state.choices = {
    customers: [{ id: "customer-one", name: "Actual customer", revision: 3 }],
    suppliers: [{ id: "supplier-one", name: "Actual supplier", revision: 2 }],
    jobs: [],
    truncated: { customers: false, suppliers: false, jobs: false },
    company: null,
  };
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("shows as-of balances with credits separate from cash, unknown dates and inert source text", () => {
  render(<FinancialCutoverImports />);
  const totals = screen.getByRole("region", {
    name: "Historical source control totals",
  });
  expect(
    within(totals).getByRole("columnheader", { name: "Credits applied" }),
  ).toBeVisible();
  const ar = within(totals)
    .getByRole("rowheader", { name: "Customers owe" })
    .closest("tr")!;
  expect(within(ar).getByText("$700.00")).toBeVisible();
  expect(within(ar).getByText("$100.00")).toBeVisible();
  expect(
    screen.getByText('<img src="https://bad.invalid"> old invoice'),
  ).toBeVisible();
  expect(document.querySelector("img,script,iframe")).toBeNull();
  expect(screen.getAllByText("Unknown").length).toBeGreaterThan(0);
  expect(
    screen.getByText("Settled as of this source date", { exact: true }),
  ).toBeVisible();
  expect(screen.queryByText("Paid in full", { exact: true })).toBeNull();
  expect(
    screen.getAllByText("Reviewed source customer").length,
  ).toBeGreaterThan(0);
  expect(state.operation).not.toHaveBeenCalled();
  expect(
    screen.queryByRole("button", {
      name: /send|export|pay invoice|record payment/i,
    }),
  ).toBeNull();
});

it.each([
  { role: "owner", actualRole: "owner", previewRole: "sales" },
  { role: "sales", actualRole: "sales", previewRole: null },
  { role: "owner", actualRole: "operations", previewRole: null },
])(
  "does not query owner financial evidence for an unauthorized role or preview",
  (user) => {
    state.user = { ...state.user, ...user };
    render(<FinancialCutoverImports />);
    expect(
      screen.getByText(/Use an Owner account outside role preview/),
    ).toBeVisible();
    expect(state.queries).toEqual([]);
  },
);

it("requires explicit source parties even when only one matching choice is available", async () => {
  state.batch = {
    ...batch(),
    status: "preview",
    revision: 1,
    result: null,
    approval: null,
  };
  render(<FinancialCutoverImports />);
  expect(screen.getByLabelText("Customer for source C01")).toHaveValue("");
  fireEvent.click(
    screen.getByRole("button", { name: "Save source mapping review" }),
  );
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Choose the customer or supplier",
  );
  expect(state.operation).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText("Customer for source C01"), {
    target: { value: "customer-one" },
  });
  fireEvent.change(screen.getByLabelText("Supplier for source V01"), {
    target: { value: "supplier-one" },
  });
  fireEvent.change(screen.getByLabelText("Source and mapping review note"), {
    target: { value: "Reviewed exact source parties and dated totals." },
  });
  state.operation.mockResolvedValueOnce({
    ...state.batch,
    status: "reviewed",
    revision: 2,
  });
  fireEvent.click(
    screen.getByRole("button", { name: "Save source mapping review" }),
  );
  await waitFor(() => expect(state.operation).toHaveBeenCalledTimes(1));
  expect(state.operation.mock.calls[0][2].mappings).toEqual([
    {
      direction: "ar",
      sourcePartyId: "C01",
      partyId: "customer-one",
      partyRevision: 3,
      jobs: [],
    },
    {
      direction: "ap",
      sourcePartyId: "V01",
      partyId: "supplier-one",
      partyRevision: 2,
      jobs: [],
    },
  ]);
  expect(state.operation.mock.calls[0][2].documentLinks).toEqual([]);
});

it("retains the exact approval for an uncertain commit retry", async () => {
  state.batch = { ...batch(), status: "approved", revision: 3, result: null };
  state.operation.mockRejectedValueOnce(
    new Error("Connection ended before the save result was confirmed."),
  );
  render(<FinancialCutoverImports />);
  fireEvent.click(
    screen.getByRole("button", { name: "Save historical register" }),
  );
  expect(
    await screen.findByText(/The save outcome is unconfirmed/),
  ).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Save historical register" }),
  ).toBeDisabled();
  const first = structuredClone(state.operation.mock.calls[0][2]);
  state.operation.mockResolvedValueOnce(batch());
  fireEvent.click(
    screen.getByRole("button", { name: "Retry the same approved save" }),
  );
  await waitFor(() => expect(state.operation).toHaveBeenCalledTimes(2));
  expect(state.operation.mock.calls[1][2]).toEqual(first);
  expect(first).toEqual({
    revision: 3,
    reviewFingerprint: "r",
    approvalId: "approval-one",
  });
});

it("ignores a pending old-batch response after the user selects another source", async () => {
  state.batch = { ...batch(), status: "approved", revision: 3, result: null };
  state.other = {
    ...batch(),
    id: "batch-two",
    batchKey: "source-two",
    cutoverDate: "2026-12-09",
  };
  let resolve!: (value: FinancialCutoverBatch) => void;
  state.operation.mockReturnValueOnce(
    new Promise<FinancialCutoverBatch>((done) => {
      resolve = done;
    }),
  );
  render(<FinancialCutoverImports />);
  fireEvent.click(
    screen.getByRole("button", { name: "Save historical register" }),
  );
  fireEvent.click(screen.getByRole("button", { name: /source-two/ }));
  await act(async () => {
    resolve(batch());
  });
  expect(
    screen.getByRole("heading", {
      name: "Historical snapshot as of 2026-12-09",
    }),
  ).toBeVisible();
  expect(
    screen.queryByRole("heading", {
      name: "Historical snapshot as of 2026-12-10",
    }),
  ).toBeNull();
});

it("keeps a mismatching technical report comparison out of source acceptance", () => {
  state.batch.reconciliations = [
    {
      id: "reconciliation-one",
      requestKey: "key",
      expectedArOpenCents: 40001,
      expectedApOpenCents: 50000,
      evidenceReference: "Fictional report",
      note: "One cent difference retained",
      recordedBy: "owner-one",
      recordedAt: "2026-12-11T12:00:00Z",
      matches: false,
      providerVerified: false,
    },
  ];
  render(<FinancialCutoverImports />);
  expect(
    screen.getByText(/Totals differ — accounting review required/),
  ).toBeVisible();
  expect(screen.getByRole("option", { name: /totals differ/ })).toBeDisabled();
  expect(
    screen.getByRole("button", { name: "Record my source acceptance" }),
  ).toBeDisabled();
  expect(
    screen.getByText(/does not fetch or verify QuickBooks documents/),
  ).toBeVisible();
  expect(state.operation).not.toHaveBeenCalled();
});

it("clears a previous valid file when its replacement has invalid UTF-8", async () => {
  render(<FinancialCutoverImports />);
  fireEvent.click(
    screen.getByRole("button", { name: "Import historical balances" }),
  );
  const raw = new TextEncoder().encode("source_document_id\r\n00001\r\n");
  const valid = {
    name: "earlier.csv",
    size: raw.length,
    arrayBuffer: async () => raw.buffer,
  } as File;
  fireEvent.change(screen.getByLabelText("documents.csv"), {
    target: { files: [valid] },
  });
  expect(
    await screen.findByText(/earlier.csv — view original source text/),
  ).toBeVisible();
  const invalid = {
    name: "invalid.csv",
    size: 1,
    arrayBuffer: async () => new Uint8Array([0xff]).buffer,
  } as File;
  fireEvent.change(screen.getByLabelText("documents.csv"), {
    target: { files: [invalid] },
  });
  expect(
    await screen.findByText(/previous file has been cleared/),
  ).toBeVisible();
  expect(
    screen.queryByText(/earlier.csv — view original source text/),
  ).toBeNull();
  expect(state.operation).not.toHaveBeenCalled();
});

it("allows independent source reads while ignoring an older selection for the same file", async () => {
  render(<FinancialCutoverImports />);
  fireEvent.click(
    screen.getByRole("button", { name: "Import historical balances" }),
  );
  let finishOld!: (value: ArrayBuffer) => void;
  const old = {
    name: "old.csv",
    size: 3,
    arrayBuffer: () =>
      new Promise<ArrayBuffer>((done) => {
        finishOld = done;
      }),
  } as File;
  const file = (name: string) => {
    const raw = new TextEncoder().encode("header\r\n");
    return {
      name,
      size: raw.length,
      arrayBuffer: async () => raw.buffer,
    } as File;
  };
  fireEvent.change(screen.getByLabelText("documents.csv"), {
    target: { files: [old] },
  });
  fireEvent.change(screen.getByLabelText("settlements.csv"), {
    target: { files: [file("settlements-new.csv")] },
  });
  fireEvent.change(screen.getByLabelText("documents.csv"), {
    target: { files: [file("documents-new.csv")] },
  });
  expect(await screen.findByText(/settlements-new.csv — view/)).toBeVisible();
  expect(await screen.findByText(/documents-new.csv — view/)).toBeVisible();
  await act(async () => {
    finishOld(new TextEncoder().encode("old").buffer);
  });
  expect(screen.queryByText(/old.csv — view/)).toBeNull();
  expect(screen.getByText(/documents-new.csv — view/)).toBeVisible();
});

it("hides owner evidence and ignores a pending result when the authenticated role changes", async () => {
  state.batch = { ...batch(), status: "approved", revision: 3, result: null };
  let resolve!: (value: FinancialCutoverBatch) => void;
  state.operation.mockReturnValueOnce(
    new Promise<FinancialCutoverBatch>((done) => {
      resolve = done;
    }),
  );
  const view = render(<FinancialCutoverImports />);
  fireEvent.click(
    screen.getByRole("button", { name: "Save historical register" }),
  );
  const queryCount = state.queries.length;
  state.user = { ...state.user, role: "sales", actualRole: "sales" };
  view.rerender(<FinancialCutoverImports />);
  await act(async () => {
    resolve(batch());
  });
  expect(
    screen.getByText(/Use an Owner account outside role preview/),
  ).toBeVisible();
  expect(screen.queryByText("Reviewed source customer")).toBeNull();
  expect(
    screen.queryByRole("region", { name: "Historical source control totals" }),
  ).toBeNull();
  expect(state.queries).toHaveLength(queryCount);
});

it("keeps explicitly selected parties and jobs visible when a refined search excludes them", () => {
  state.batch = { ...batch(), status: "preview", result: null, approval: null };
  state.batch.graph.documents[0].sourceJobId = "J01";
  state.choices.jobs = [
    {
      id: "job-one",
      name: "Reviewed legacy job",
      customerId: "customer-one",
      revision: 2,
    },
  ];
  const view = render(<FinancialCutoverImports />);
  fireEvent.change(screen.getByLabelText("Customer for source C01"), {
    target: { value: "customer-one" },
  });
  fireEvent.change(screen.getByLabelText("Existing job for source J01"), {
    target: { value: "job-one" },
  });
  state.choices = {
    ...state.choices,
    customers: [],
    jobs: [],
    truncated: { customers: true, suppliers: false, jobs: true },
  };
  view.rerender(<FinancialCutoverImports />);
  expect(screen.getByLabelText("Customer for source C01")).toHaveValue(
    "customer-one",
  );
  expect(screen.getByRole("option", { name: "Actual customer" })).toBeVisible();
  expect(screen.getByLabelText("Existing job for source J01")).toHaveValue(
    "job-one",
  );
  expect(
    screen.getByRole("option", { name: "Reviewed legacy job" }),
  ).toBeVisible();
});

it("hides cached financial evidence and source downloads after a saved-batch load failure", () => {
  const view = render(<FinancialCutoverImports />);
  expect(
    screen.getByRole("link", { name: "Download original documents.csv" }),
  ).toBeInTheDocument();
  state.detailError = true;
  view.rerender(<FinancialCutoverImports />);
  expect(screen.getByRole("alert")).toHaveTextContent(
    "balances and source downloads are hidden",
  );
  expect(
    screen.queryByRole("region", { name: "Historical source control totals" }),
  ).toBeNull();
  expect(
    screen.queryByRole("link", { name: "Download original documents.csv" }),
  ).toBeNull();
});

it("requires a reload after an unconfirmed mapping review and preserves the staged choices", async () => {
  state.batch = { ...batch(), status: "preview", result: null, approval: null };
  state.operation.mockRejectedValueOnce(new Error("Source revision changed"));
  render(<FinancialCutoverImports />);
  fireEvent.change(screen.getByLabelText("Customer for source C01"), {
    target: { value: "customer-one" },
  });
  fireEvent.change(screen.getByLabelText("Supplier for source V01"), {
    target: { value: "supplier-one" },
  });
  fireEvent.change(screen.getByLabelText("Source and mapping review note"), {
    target: { value: "Source reviewed by actual Owner" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: "Save source mapping review" }),
  );
  expect(
    await screen.findByRole("button", { name: "Reload saved source review" }),
  ).toBeVisible();
  expect(screen.getByLabelText("Customer for source C01")).toHaveValue(
    "customer-one",
  );
  expect(
    screen.getByRole("button", { name: "Save source mapping review" }),
  ).toBeDisabled();
});

it("does not infer completeness from matching reports and allows only an explicitly confirmed report for later acceptance", () => {
  state.batch.graph.warnings = ["Credits and refunds completeness is unknown"];
  const report = {
    requestKey: "key",
    expectedArOpenCents: 40000,
    expectedApOpenCents: 50000,
    evidenceReference: "Fictional report",
    note: "Matching source control totals",
    recordedBy: "actual-owner",
    recordedAt: "2026-12-11T12:00:00Z",
    matches: true,
    providerVerified: false,
  };
  state.batch.reconciliations = [
    {
      ...report,
      id: "no-confirmation",
      creditsAndRefundsCompletenessConfirmed: false,
    },
    {
      ...report,
      id: "explicit-confirmation",
      creditsAndRefundsCompletenessConfirmed: true,
    },
  ];
  render(<FinancialCutoverImports />);
  expect(
    screen.getByLabelText(
      /I checked that this report and referenced evidence include all credits and refunds/,
    ),
  ).not.toBeChecked();
  fireEvent.change(screen.getByLabelText("Source acceptance note"), {
    target: { value: "Reviewed complete referenced source evidence." },
  });
  fireEvent.click(
    screen.getByLabelText(
      /I checked the source reconciliation and referenced evidence/,
    ),
  );
  fireEvent.change(screen.getByLabelText("Reviewed report comparison"), {
    target: { value: "no-confirmation" },
  });
  fireEvent.click(
    screen.getByLabelText(
      /I checked the source reconciliation and referenced evidence/,
    ),
  );
  expect(
    screen.getByRole("button", { name: "Record my source acceptance" }),
  ).toBeDisabled();
  fireEvent.change(screen.getByLabelText("Reviewed report comparison"), {
    target: { value: "explicit-confirmation" },
  });
  fireEvent.click(
    screen.getByLabelText(
      /I checked the source reconciliation and referenced evidence/,
    ),
  );
  expect(
    screen.getByRole("button", { name: "Record my source acceptance" }),
  ).toBeEnabled();
  expect(
    screen.getByText("Credits and refunds completeness is unknown"),
  ).toBeVisible();
  expect(state.operation).not.toHaveBeenCalled();
});

it("records the explicit completeness choice with the report and retains it on an uncertain retry", async () => {
  state.operation.mockRejectedValueOnce(new Error("Reply lost"));
  render(<FinancialCutoverImports />);
  fireEvent.change(screen.getByLabelText("Report customers owe (USD)"), {
    target: { value: "400" },
  });
  fireEvent.change(screen.getByLabelText("Report owed to suppliers (USD)"), {
    target: { value: "500" },
  });
  fireEvent.change(screen.getByLabelText("Report evidence reference"), {
    target: { value: "complete-fictional-report.csv" },
  });
  fireEvent.change(screen.getByLabelText("What you compared"), {
    target: { value: "Checked credits, refunds and both source controls." },
  });
  fireEvent.click(
    screen.getByLabelText(
      /I checked that this report and referenced evidence include all credits and refunds/,
    ),
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Record report comparison" }),
  );
  expect(await screen.findByRole("alert")).toHaveTextContent("Reply lost");
  const first = structuredClone(state.operation.mock.calls[0][2]);
  expect(first.creditsAndRefundsCompletenessConfirmed).toBe(true);
  state.operation.mockResolvedValueOnce(batch());
  fireEvent.click(
    screen.getByRole("button", { name: "Record report comparison" }),
  );
  await waitFor(() => expect(state.operation).toHaveBeenCalledTimes(2));
  expect(state.operation.mock.calls[1][2]).toEqual(first);
});

it("protects unfinished source input when the user cancels closing its import", () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  render(<FinancialCutoverImports />);
  fireEvent.click(
    screen.getByRole("button", { name: "Import historical balances" }),
  );
  fireEvent.change(screen.getByLabelText("Source system"), {
    target: { value: "fictional-legacy" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Close source import" }));
  expect(confirm).toHaveBeenCalledOnce();
  expect(screen.getByLabelText("Source system")).toHaveValue(
    "fictional-legacy",
  );
});

it("keeps the selected files and explicit totals after a recoverable preview failure", async () => {
  state.operation.mockRejectedValueOnce(
    new Error("Source column needs correction"),
  );
  render(<FinancialCutoverImports />);
  fireEvent.click(
    screen.getByRole("button", { name: "Import historical balances" }),
  );
  fireEvent.change(screen.getByLabelText("Source system"), {
    target: { value: "fictional-legacy" },
  });
  fireEvent.change(screen.getByLabelText("Source batch reference"), {
    target: { value: "fictional-source-one" },
  });
  fireEvent.change(screen.getByLabelText("Source as-of date"), {
    target: { value: "2026-12-10" },
  });
  fireEvent.change(screen.getByLabelText("Source customers owe (USD)"), {
    target: { value: "400" },
  });
  fireEvent.change(screen.getByLabelText("Source owed to suppliers (USD)"), {
    target: { value: "500" },
  });
  for (const kind of ["documents", "settlements", "allocations"]) {
    const raw = new TextEncoder().encode("header\r\n");
    fireEvent.change(screen.getByLabelText(`${kind}.csv`), {
      target: {
        files: [
          {
            name: `${kind}-original.csv`,
            size: raw.length,
            arrayBuffer: async () => raw.buffer,
          },
        ],
      },
    });
    expect(
      await screen.findByText(
        `${kind}-original.csv — view original source text`,
      ),
    ).toBeVisible();
  }
  fireEvent.click(
    screen.getByRole("button", { name: "Preview historical balances" }),
  );
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Source column needs correction",
  );
  expect(screen.getByLabelText("Source customers owe (USD)")).toHaveValue(
    "400",
  );
  expect(
    screen.getByText("documents-original.csv — view original source text"),
  ).toBeVisible();
  expect(state.operation.mock.calls[0][2].creditsAndRefundsCompleteness).toBe(
    "unknown",
  );
});
