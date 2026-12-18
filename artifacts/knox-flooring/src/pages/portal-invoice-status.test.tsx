import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ job: {} as any, invoices: [] as any[], proposals: [] as any[], role: "owner", routeJobId: "job-1", publicJob: {} as any, composer: vi.fn() }));
vi.mock("wouter", () => ({ useParams: () => ({ id: state.routeJobId, token: "synthetic-portal" }), Link: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a> }));
vi.mock("@/hooks/use-store", () => ({ useStore: () => ({ jobs: [state.job], invoices: state.invoices, proposals: state.proposals, salespeople: [], settings: {}, updateJob: vi.fn(), queryState: { jobs: { isLoading: false }, invoices: { isLoading: false, isError: false }, proposals: { isLoading: false, isError: false } } }) }));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: { role: state.role } }) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@workspace/api-client-react", () => ({ useGetPublicJob: () => ({ data: state.publicJob, isLoading: false, refetch: vi.fn() }), getGetPublicJobQueryKey: () => ["synthetic-portal"] }));
vi.mock("@/hooks/use-public-quote-response", () => ({ usePublicQuoteResponse: vi.fn() }));
vi.mock("@/components/jobs/JobOperations", async () => { const { useState } = await import("react"); return { JobReadiness: ({ job }: any) => { const [bound] = useState(job.id); return <span data-testid="readiness-job-state">{bound}</span>; }, JobCallbacks: () => null, JobMaterialReceipt: () => null }; });
vi.mock("@/components/jobs/StageTimeline", () => ({ StageTimeline: () => null }));
vi.mock("@/components/jobs/StagePhotos", () => ({ StagePhotos: () => null }));
vi.mock("@/components/jobs/JobFiles", () => ({ JobFiles: () => null }));
vi.mock("@/components/invoices/InvoiceDialog", () => ({ InvoiceDialog: () => null }));
vi.mock("@/components/jobs/JobCostingDialog", () => ({ JobCostingDialog: () => null }));
vi.mock("@/components/jobs/RoomsScopeEditor", () => ({ RoomsScopeEditor: () => null }));
vi.mock("@/components/jobs/MaterialsNeeded", () => ({ MaterialsNeeded: () => null }));
vi.mock("@/components/measurements/measurements-panel", () => ({ MeasurementsPanel: () => null }));
vi.mock("@/components/jobs/JobActuals", () => ({ JobActuals: () => null }));
vi.mock("@/components/jobs/JobMigrationCutover", () => ({ JobMigrationCutover: () => null }));
vi.mock("@/components/jobs/JobUpdates", async () => { const { useState } = await import("react"); return { JobUpdates: ({ jobId }: any) => { const [bound] = useState(jobId); return <span data-testid="update-job-state">{bound}</span>; } }; });
vi.mock("@/components/jobs/JobInstallationAction", () => ({ JobInstallationAction: () => null }));
vi.mock("@/components/jobs/JobCompletionCommitment", () => ({ JobCompletionCommitment: () => null }));
vi.mock("@/components/communications", () => ({ SmsComposeDialog: (props: unknown) => { state.composer(props); return null; } }));

import JobDetail from "./job-detail";
import PublicStatus from "./public-status";
import { importedJob } from "@/test/active-job-fixtures";

const draft = { id: "invoice-1", jobId: "job-1", invoiceNumber: "INV-TEST", status: "Draft", total: 223.08, depositAmount: 0, paidAmount: 0, balanceAmount: 223.08, refundedAmount: 0, creditedAmount: 0, issueDate: "2026-12-11", dueDate: "2027-01-10", lineItems: [], notes: "" };
beforeEach(() => {
  state.job = { ...structuredClone(importedJob), migrationCutover: undefined, estRevenue: 223.08, actualRevenue: 0, actualLaborCost: 0, actualMaterialCost: 0, actualAddOnCost: 0 };
  state.invoices = [{ ...draft }]; state.proposals = []; state.role = "owner"; state.routeJobId = "job-1"; state.composer.mockClear();
  state.publicJob = { jobNumber: "J-TEST", customerName: "Fictional customer", city: "Test city", flooringType: "Carpet", status: "Approved", stageHistory: [], photos: [], company: { companyName: "Fictional company" }, invoices: [{ ...draft, status: "Paid", paidAmount: 223.08, balanceAmount: 0 }], balance: { outstanding: 0 } };
});
afterEach(cleanup);

describe("real portal summary callers", () => {
  it("renders the ordinary draft-only Owner job as not yet invoiced", () => {
    render(<JobDetail />);
    expect(screen.getByText("Not yet invoiced")).toBeVisible();
    expect(screen.queryByText("Paid in full")).not.toBeInTheDocument();
  });
  it("counts the same issued quote and invoice documents available in the public portal", () => {
    state.proposals = [
      { id: "new-draft", convertedJobId: "job-1", status: "Draft", shareToken: "private-draft", createdAt: "2026-12-18" },
      { id: "tokenless", convertedJobId: "job-1", status: "Sent", shareToken: "", createdAt: "2026-12-17" },
      { id: "issued-quote", jobId: "job-1", status: "Accepted", shareToken: "public-quote", createdAt: "2026-12-15" },
      { id: "other", jobId: "other-job", status: "Sent", shareToken: "unrelated", createdAt: "2026-12-19" },
    ];
    state.invoices = [draft, { ...draft, id: "issued", status: "Sent", balanceAmount: 223.08 }, { ...draft, id: "voided", status: "Voided" }];
    render(<JobDetail />);
    expect(screen.getByText("Documents").parentElement?.parentElement).toHaveTextContent("3 documents");
    expect(screen.getByText("Quote").parentElement?.parentElement).toHaveTextContent("Accepted");
  });
  it("shows no public documents for draft-only quote and invoice and provides the exact job to portal capture", () => {
    state.job = { ...state.job, shareToken: "fictional-link", phone: "" };
    state.proposals = [{ id: "draft-quote", jobId: "job-1", status: "Draft", shareToken: "private-draft", createdAt: "2026-12-18" }];
    render(<JobDetail />);
    expect(screen.getByText("Documents").parentElement?.parentElement).toHaveTextContent("Empty");
    expect(screen.getByText("Quote").parentElement?.parentElement).toHaveTextContent("No quote yet");
    fireEvent.click(screen.getByRole("button", { name: "Text portal link" }));
    const link = `${window.location.origin}${import.meta.env.BASE_URL}p/fictional-link`;
    expect(state.composer).toHaveBeenLastCalledWith(expect.objectContaining({ open: true, portalCapture: { jobId: "job-1", url: link }, toNumber: "", defaultBody: expect.stringContaining(link) }));
  });
  it("renders the imported job's unknown balance as unreconciled", () => {
    state.job = structuredClone(importedJob);
    render(<JobDetail />);
    expect(screen.getAllByText("Unreconciled").length).toBeGreaterThan(0);
    expect(screen.queryByText("Paid in full")).not.toBeInTheDocument();
  });
  it("keeps office-role finance privacy rather than showing the Owner status to Operations", () => {
    state.role = "operations";
    state.invoices = [{ ...draft, status: "Sent", balanceAmount: 223.08 }];
    render(<JobDetail />);
    const summaries = screen.getAllByText("Available in customer portal");
    expect(summaries).toHaveLength(2);
    const invoiceSummary = summaries.find(label => label.parentElement?.textContent?.startsWith("Invoices"));
    expect(invoiceSummary).toBeDefined();
    expect(invoiceSummary?.parentElement).not.toHaveClass("ring-1");
    expect(screen.queryByText("$223.08 outstanding")).not.toBeInTheDocument();
  });
  it("scopes a public zero balance to issued invoices rather than claiming the whole job was paid", () => {
    render(<PublicStatus />); fireEvent.mouseDown(screen.getByRole("tab", { name: "Invoices" }), { button: 0, ctrlKey: false });
    expect(screen.getByText("Issued invoice balance")).toBeVisible();
    expect(screen.getByText("No balance due on issued invoices")).toBeVisible();
    expect(screen.queryByText("Paid in full")).not.toBeInTheDocument();
  });
  it("shows separate payment, credit, and refund amounts with the retained invoice balance", () => {
    state.publicJob.invoices = [{
      ...draft, status: "Partial", total: 3190, depositAmount: 1000, paidAmount: 500,
      creditedAmount: 100, refundedAmount: 50, balanceAmount: 1590,
    }];
    state.publicJob.balance = { outstanding: 1590 };
    render(<PublicStatus />);
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Invoices" }), { button: 0, ctrlKey: false });
    expect(screen.getByText("Payments applied").parentElement).toHaveTextContent("$500.00");
    expect(screen.getByText("Credits applied").parentElement).toHaveTextContent("$100.00");
    expect(screen.getByText("Refunds recorded").parentElement).toHaveTextContent("$50.00");
    expect(screen.getByText("Balance Due").parentElement).toHaveTextContent("$1,590.00");
    expect(screen.queryByText("Paid in full")).not.toBeInTheDocument();
  });
  it("shows no active invoices for a voided-only public invoice history", () => {
    state.publicJob.invoices = [{ ...draft, status: "Voided", balanceAmount: 0 }];
    render(<PublicStatus />);
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Invoices" }), { button: 0, ctrlKey: false });
    expect(screen.getByText("No active invoices")).toBeVisible();
    expect(screen.queryByText("Paid in full")).not.toBeInTheDocument();
  });
  it("does not coerce missing public balance evidence to a paid claim", () => {
    delete state.publicJob.balance;
    render(<PublicStatus />); fireEvent.mouseDown(screen.getByRole("tab", { name: "Invoices" }), { button: 0, ctrlKey: false });
    expect(screen.getByText("Unreconciled")).toBeVisible();
    expect(screen.queryByText("Paid in full")).not.toBeInTheDocument();
  });
});

describe("estimated schedule on the imported job", () => {
  it.each([
    { start: "2026-12-07", end: undefined, expected: "2026-12-07 (end date not set)" },
    { start: undefined, end: "2026-12-12", expected: "2026-12-12 (start date not set)" },
    { start: "2026-12-07", end: "2026-12-12", expected: "2026-12-07 - 2026-12-12" },
    { start: undefined, end: undefined, expected: "TBD" },
  ])("shows $expected when start is $start and end is $end", ({ start, end, expected }) => {
    state.job = { ...structuredClone(importedJob), estStartDate: start, estCompletionDate: end };

    render(<JobDetail />);

    expect(screen.getByText(expected)).toBeVisible();
  });
});
