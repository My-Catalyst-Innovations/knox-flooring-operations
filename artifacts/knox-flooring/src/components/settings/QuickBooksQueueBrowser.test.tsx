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
const fixture = vi.hoisted(() => ({
  user: {
    id: "owner-a",
    role: "owner",
    actualRole: "owner",
    previewRole: null,
  } as any,
  fetch: vi.fn(),
  toast: vi.fn(),
  changed: vi.fn(),
}));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: fixture.user }) }));
vi.mock("@workspace/api-client-react", () => ({ customFetch: fixture.fetch }));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: fixture.toast }),
}));
vi.mock("./QuickBooksInvoiceReview", () => ({
  QuickBooksInvoiceReview: ({ jobId }: { jobId: string }) => (
    <p>Dedicated accounting review for {jobId}</p>
  ),
}));
import {
  QuickBooksQueueBrowser,
  type QueuePage,
  type QueueRow,
} from "./QuickBooksQueueBrowser";
const row = (id: string, change: Partial<QueueRow> = {}): QueueRow => ({
  id,
  entityType: "customer",
  localId: `local-${id}`,
  action: "create",
  status: "pending_approval",
  warnings: [],
  createdAt: "2026-12-11T10:00:00Z",
  ...change,
});
function page(items: QueueRow[], change: Partial<QueuePage> = {}): QueuePage {
  return {
    items,
    total: 1504,
    filteredTotal: 1504,
    statusCounts: {
      pending_approval: 1482,
      approved: 2,
      retry: 1,
      processing: 1,
      failed: 1,
      completed: 15,
      reviewed: 2,
    },
    entityCounts: { customer: 752, invoice: 752 },
    pageSize: 50,
    nextCursor: "older",
    hasMore: true,
    readAt: "2026-12-11T11:00:00Z",
    ...change,
    viewTotal: change.viewTotal ?? change.filteredTotal ?? 1504,
  };
}
const props = () => ({
  connected: true,
  companyKey: "sandbox:realm-a",
  accountingEnabled: true,
  accounts: [],
  onChanged: fixture.changed,
});
beforeEach(() => {
  fixture.user = {
    id: "owner-a",
    role: "owner",
    actualRole: "owner",
    previewRole: null,
  };
  fixture.fetch.mockReset();
  fixture.toast.mockReset();
  fixture.changed.mockReset().mockResolvedValue(undefined);
  fixture.fetch.mockImplementation(async (path: string) => {
    if (path.includes("/queue/page?")) {
      const q = new URL(path, "https://fixture.invalid").searchParams;
      if (q.get("status") === "failed")
        return page(
          [
            row("older-failure", {
              status: "failed",
              lastError: "Correct the source",
            }),
          ],
          { filteredTotal: 1, hasMore: false, nextCursor: null },
        );
      return q.has("cursor")
        ? page(
            [row("older-customer"), row("older-failure", { status: "failed" })],
            { hasMore: false, nextCursor: null },
          )
        : page([
            row("new-customer"),
            row("taxed-invoice", {
              entityType: "invoice",
              accountingReviewRequired: true,
            }),
            row("dedicated-bill", { entityType: "vendor_bill" }),
            row("already-approved", { status: "approved" }),
          ]);
    }
    return [];
  });
});
afterEach(cleanup);
it("shows complete counts and explains shared background dispatch without approving on read", async () => {
  render(<QuickBooksQueueBrowser {...props()} />);
  expect(await screen.findByText(/1,504 queue records/)).toBeVisible();
  expect(
    screen.getByText(
      /Already approved or retrying work can run in the background/,
    ),
  ).toBeVisible();
  expect(screen.getByText("Approved:")).toBeVisible();
  expect(screen.getByText("Processing:")).toBeVisible();
  expect(screen.getAllByRole("checkbox")).toHaveLength(1);
  expect(
    screen.getByText("Dedicated accounting review for taxed-invoice"),
  ).toBeVisible();
  expect(fixture.fetch.mock.calls.every(([, init]) => !init.method)).toBe(true);
});
it("keeps global totals visible and asks for refresh when new records are outside the current pages", async () => {
  fixture.fetch.mockResolvedValueOnce(
    page([row("old")], {
      total: 1505,
      filteredTotal: 1505,
      viewTotal: 1504,
      statusCounts: {
        pending_approval: 1487,
        completed: 15,
        failed: 1,
        reviewed: 2,
      },
    }),
  );
  render(<QuickBooksQueueBrowser {...props()} />);
  expect(await screen.findByText(/1,505 queue records/)).toBeVisible();
  expect(screen.getByText(/New matching records are available/)).toBeVisible();
  expect(screen.getByText("Approved:").parentElement).toHaveTextContent(
    /Approved:\s*0/,
  );
  expect(screen.getByText("Processing:").parentElement).toHaveTextContent(
    /Processing:\s*0/,
  );
  expect(fixture.fetch).toHaveBeenCalledTimes(1);
});
it("reaches older pages and clears hidden-page selection before approval", async () => {
  render(<QuickBooksQueueBrowser {...props()} />);
  fireEvent.click(
    await screen.findByRole("checkbox", {
      name: "Select queue record new-customer",
    }),
  );
  expect(
    screen.getByRole("button", {
      name: "Approve selected records",
    }),
  ).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "Next queue page" }));
  expect(
    await screen.findByRole("checkbox", {
      name: "Select queue record older-customer",
    }),
  ).not.toBeChecked();
  expect(
    screen.queryByText("Local record local-new-customer"),
  ).not.toBeInTheDocument();
  expect(
    screen.getByRole("button", {
      name: "Approve selected records",
    }),
  ).toBeDisabled();
  expect(
    screen.getByRole("button", { name: "Next queue page" }),
  ).toBeDisabled();
  fireEvent.click(
    screen.getByRole("checkbox", {
      name: "Select queue record older-customer",
    }),
  );
  fireEvent.click(
    screen.getByRole("button", {
      name: "Approve selected records",
    }),
  );
  await waitFor(() =>
    expect(fixture.fetch).toHaveBeenCalledWith(
      "/api/quickbooks/queue/approve",
      {
        method: "POST",
        responseType: "json",
        body: JSON.stringify({ ids: ["older-customer"] }),
      },
    ),
  );
  expect(
    fixture.fetch.mock.calls.filter(([, init]) => init.method === "POST"),
  ).toHaveLength(1);
});
it("resets to the first page on filter/page-size changes and distinguishes empty filters from an empty queue", async () => {
  render(<QuickBooksQueueBrowser {...props()} />);
  await screen.findByRole("checkbox");
  fireEvent.click(screen.getByRole("button", { name: "Next queue page" }));
  await screen.findByRole("checkbox", {
    name: "Select queue record older-customer",
  });
  fireEvent.change(screen.getByLabelText("Queue status"), {
    target: { value: "failed" },
  });
  expect(
    await screen.findByText(
      /1,504 queue records · 1 match these filters · Page 1/,
    ),
  ).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Previous queue page" }),
  ).toBeDisabled();
  const last = fixture.fetch.mock.calls.at(-1)![0] as string;
  expect(last).toContain("status=failed");
  expect(last).not.toContain("cursor=");
  fireEvent.change(screen.getByLabelText("Queue page size"), {
    target: { value: "100" },
  });
  await waitFor(() =>
    expect(fixture.fetch.mock.calls.at(-1)![0]).toContain("pageSize=100"),
  );
});
it.each(["sales", "operations", "installer"])(
  "does not fetch or display queue data for %s",
  (role) => {
    fixture.user = { id: "staff", role, actualRole: role, previewRole: null };
    render(<QuickBooksQueueBrowser {...props()} />);
    expect(screen.getByText(/sign in as Owner/)).toBeVisible();
    expect(fixture.fetch).not.toHaveBeenCalled();
  },
);
it("aborts and discards a late Owner response after role preview changes", async () => {
  let resolve!: (value: QueuePage) => void;
  fixture.fetch.mockReturnValueOnce(
    new Promise((r) => {
      resolve = r;
    }),
  );
  const view = render(<QuickBooksQueueBrowser {...props()} />);
  await waitFor(() => expect(fixture.fetch).toHaveBeenCalledTimes(1));
  const signal = fixture.fetch.mock.calls[0][1].signal as AbortSignal;
  fixture.user = {
    ...fixture.user,
    role: "operations",
    previewRole: "operations",
  };
  view.rerender(<QuickBooksQueueBrowser {...props()} />);
  expect(signal.aborted).toBe(true);
  await act(async () => resolve(page([row("PRIVATE-OWNER")])));
  expect(screen.queryByText(/PRIVATE-OWNER/)).not.toBeInTheDocument();
  expect(screen.queryByText(/1,504 queue records/)).not.toBeInTheDocument();
});
it("clears old Owner and company selections immediately", async () => {
  const view = render(<QuickBooksQueueBrowser {...props()} />);
  fireEvent.click(await screen.findByRole("checkbox"));
  fixture.user = { ...fixture.user, id: "owner-b" };
  view.rerender(
    <QuickBooksQueueBrowser {...props()} companyKey="sandbox:realm-b" />,
  );
  await screen.findByRole("checkbox");
  expect(screen.getByRole("checkbox")).not.toBeChecked();
  expect(
    screen.getByRole("button", {
      name: "Approve selected records",
    }),
  ).toBeDisabled();
});
it("keeps estimate mapping, accounting review and dedicated exports out of unintended approvals", async () => {
  fixture.fetch.mockImplementation(async (path: string) =>
    path.includes("/queue/page?")
      ? page(
          [
            row("estimate", { entityType: "estimate" }),
            row("taxed", {
              entityType: "invoice",
              accountingReviewRequired: true,
            }),
            row("cost", { entityType: "job_expense_bill" }),
          ],
          { hasMore: false, nextCursor: null },
        )
      : [],
  );
  render(<QuickBooksQueueBrowser {...props()} />);
  fireEvent.click(await screen.findByRole("checkbox"));
  const approve = screen.getByRole("button", {
    name: "Approve selected records",
  });
  expect(approve).toBeDisabled();
  fireEvent.change(
    screen.getByLabelText("Estimate sales category for local-estimate"),
    { target: { value: "Labor" } },
  );
  fireEvent.click(approve);
  await waitFor(() =>
    expect(fixture.fetch).toHaveBeenCalledWith(
      "/api/quickbooks/queue/approve",
      {
        method: "POST",
        responseType: "json",
        body: JSON.stringify({
          ids: ["estimate"],
          estimateCategories: { estimate: "Labor" },
        }),
      },
    ),
  );
});
it("fails visibly on a missing page rather than claiming the full queue is empty", async () => {
  fixture.fetch.mockRejectedValueOnce(new Error("Queue unavailable"));
  render(<QuickBooksQueueBrowser {...props()} />);
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Queue unavailable",
  );
  expect(screen.queryByText(/There are no records/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Refresh queue" }));
  expect(await screen.findByText(/1,504 queue records/)).toBeVisible();
});
it("does not automatically repeat a failed approval", async () => {
  fixture.fetch.mockImplementation(async (path: string) =>
    path.includes("/queue/page?")
      ? page([row("one")])
      : Promise.reject(new Error("Reply unavailable")),
  );
  render(<QuickBooksQueueBrowser {...props()} />);
  fireEvent.click(await screen.findByRole("checkbox"));
  fireEvent.click(
    screen.getByRole("button", {
      name: "Approve selected records",
    }),
  );
  await waitFor(() =>
    expect(fixture.toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "QuickBooks action failed" }),
    ),
  );
  expect(
    fixture.fetch.mock.calls.filter(([, init]) => init.method === "POST"),
  ).toHaveLength(1);
});

it("reports no additional approval when the selected record changed before confirmation", async () => {
  render(<QuickBooksQueueBrowser {...props()} />);
  fireEvent.click(await screen.findByRole("checkbox"));
  fireEvent.click(
    screen.getByRole("button", { name: "Approve selected records" }),
  );
  await waitFor(() =>
    expect(fixture.toast).toHaveBeenCalledWith({
      title: "No additional records were approved.",
    }),
  );
  expect(
    fixture.fetch.mock.calls.filter(([, init]) => init.method === "POST"),
  ).toHaveLength(1);
  expect(fixture.changed).toHaveBeenCalledTimes(1);
});

it("counts only records confirmed in the selected approval response", async () => {
  const original = fixture.fetch.getMockImplementation()!;
  fixture.fetch.mockImplementation((path: string, init: any) =>
    path === "/api/quickbooks/queue/approve"
      ? Promise.resolve([{ id: "new-customer", status: "approved" }])
      : original(path, init),
  );
  render(<QuickBooksQueueBrowser {...props()} />);
  fireEvent.click(await screen.findByRole("checkbox"));
  fireEvent.click(
    screen.getByRole("button", { name: "Approve selected records" }),
  );
  await waitFor(() =>
    expect(fixture.toast).toHaveBeenCalledWith({ title: "1 record approved" }),
  );
  expect(
    fixture.fetch.mock.calls.filter(([, init]) => init.method === "POST"),
  ).toHaveLength(1);
});

it("keeps a confirmed approval truthful and reloads its own queue when the Settings refresh fails", async () => {
  fixture.changed.mockRejectedValueOnce(
    new Error("Settings reply unavailable"),
  );
  let reads = 0;
  fixture.fetch.mockImplementation(async (request: string) => {
    if (request.includes("/queue/page?")) {
      reads++;
      return page([
        row("one", { status: reads === 1 ? "pending_approval" : "approved" }),
      ]);
    }
    return [{ id: "one", status: "approved" }];
  });
  render(<QuickBooksQueueBrowser {...props()} />);
  fireEvent.click(await screen.findByRole("checkbox"));
  fireEvent.click(
    screen.getByRole("button", { name: "Approve selected records" }),
  );
  await waitFor(() =>
    expect(fixture.toast).toHaveBeenCalledWith({ title: "1 record approved" }),
  );
  await waitFor(() =>
    expect(fixture.toast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Settings could not be refreshed",
        description: expect.stringContaining("do not repeat the action"),
      }),
    ),
  );
  await waitFor(() =>
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument(),
  );
  expect(reads).toBe(2);
  expect(
    screen.queryByRole("button", { name: "Approve selected records" }),
  ).not.toBeInTheDocument();
  expect(fixture.toast).not.toHaveBeenCalledWith(
    expect.objectContaining({ title: "QuickBooks action failed" }),
  );
  expect(
    fixture.fetch.mock.calls.filter(([, init]) => init.method === "POST"),
  ).toHaveLength(1);
  expect(fixture.changed).toHaveBeenCalledTimes(1);
});
