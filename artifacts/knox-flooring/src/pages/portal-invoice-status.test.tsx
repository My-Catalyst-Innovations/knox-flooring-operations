import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ job: {} as any, invoices: [] as any[], role: "owner", routeJobId: "job-1", publicJob: {} as any, proposals: [] as any[], scopeQuery: vi.fn() }));
vi.mock("wouter", () => ({ useParams: () => ({ id: state.routeJobId, token: "synthetic-portal" }), Link: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a> }));
vi.mock("@/hooks/use-store", () => ({ useStore: () => ({ jobs: [state.job], invoices: state.invoices, proposals: state.proposals, salespeople: [], settings: {}, updateJob: vi.fn(), queryState: { jobs: { isLoading: false }, invoices: { isLoading: false, isError: false }, proposals: { isLoading: false, isError: false } } }) }));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: { id:"owner-test",role: state.role,actualRole:state.role,previewRole:null } }) }));
vi.mock("@/lib/operations",()=>({useOperation:(...args:any[])=>{state.scopeQuery(...args);return {data:undefined,isLoading:false,isError:false,refetch:vi.fn()};},useRefreshOperations:()=>vi.fn(),operation:vi.fn()}));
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
vi.mock("@/components/communications", () => ({ SmsComposeDialog: () => null }));

import JobDetail from "./job-detail";
import PublicStatus from "./public-status";
import { importedJob } from "@/test/active-job-fixtures";

const draft = { id: "invoice-1", jobId: "job-1", invoiceNumber: "INV-TEST", status: "Draft", total: 223.08, depositAmount: 0, paidAmount: 0, balanceAmount: 223.08, refundedAmount: 0, creditedAmount: 0, issueDate: "2026-12-11", dueDate: "2027-01-10", lineItems: [], notes: "" };
beforeEach(() => {
  state.job = { ...structuredClone(importedJob), migrationCutover: undefined, estRevenue: 223.08, actualRevenue: 0, actualLaborCost: 0, actualMaterialCost: 0, actualAddOnCost: 0 };
  state.proposals=[];state.scopeQuery.mockClear();
  state.invoices = [{ ...draft }]; state.role = "owner"; state.routeJobId = "job-1";
  state.publicJob = { jobNumber: "J-TEST", customerName: "Fictional customer", city: "Test city", flooringType: "Carpet", status: "Approved", stageHistory: [], photos: [], company: { companyName: "Fictional company" }, invoices: [{ ...draft, status: "Paid", paidAmount: 223.08, balanceAmount: 0 }], balance: { outstanding: 0 } };
});
afterEach(cleanup);

describe("real portal summary callers", () => {
  it("renders the ordinary draft-only Owner job as not yet invoiced", () => {
    render(<JobDetail />);
    expect(screen.getByText("Not yet invoiced")).toBeVisible();
    expect(screen.queryByText("Paid in full")).not.toBeInTheDocument();
  });
  it("renders the imported job's unknown balance as unreconciled", () => {
    state.job = structuredClone(importedJob);
    render(<JobDetail />);
    expect(screen.getAllByText("Unreconciled").length).toBeGreaterThan(0);
    expect(screen.queryByText("Paid in full")).not.toBeInTheDocument();
  });
  it("keeps office-role finance privacy rather than showing the Owner status to Operations", () => {
    state.role = "operations";
    render(<JobDetail />);
    expect(screen.getAllByText("Available in customer portal")).toHaveLength(2);
    expect(screen.queryByText("Not yet invoiced")).not.toBeInTheDocument();
  });
  it("scopes a public zero balance to issued invoices rather than claiming the whole job was paid", () => {
    render(<PublicStatus />); fireEvent.mouseDown(screen.getByRole("tab", { name: "Invoices" }), { button: 0, ctrlKey: false });
    expect(screen.getByText("Issued invoice balance")).toBeVisible();
    expect(screen.getByText("No balance due on issued invoices")).toBeVisible();
    expect(screen.queryByText("Paid in full")).not.toBeInTheDocument();
  });
  it("does not coerce missing public balance evidence to a paid claim", () => {
    delete state.publicJob.balance;
    render(<PublicStatus />); fireEvent.mouseDown(screen.getByRole("tab", { name: "Invoices" }), { button: 0, ctrlKey: false });
    expect(screen.getByText("Unreconciled")).toBeVisible();
    expect(screen.queryByText("Paid in full")).not.toBeInTheDocument();
  });
  it("resets job-bound child state across job navigation without duplicate sibling keys", () => {
    const errors=vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const view=render(<JobDetail />);
      expect(screen.getByTestId("readiness-job-state")).toHaveTextContent("job-1");
      expect(screen.getByTestId("update-job-state")).toHaveTextContent("job-1");
      state.job={...state.job, id: "job-2", jobNumber: "J-SECOND"}; state.routeJobId="job-2"; state.invoices=[];
      view.rerender(<JobDetail />);
      expect(screen.getByTestId("readiness-job-state")).toHaveTextContent("job-2");
      expect(screen.getByTestId("update-job-state")).toHaveTextContent("job-2");
      expect(screen.queryByText("job-1")).not.toBeInTheDocument();
      expect(errors.mock.calls.filter(call => call.some(value => String(value).includes("same key")))).toEqual([]);
    } finally { errors.mockRestore(); }
  });

});

it("shows credits and recorded refunds separately while retaining the verified public balance", () => {
  state.publicJob.invoices = [{ ...draft, status: "Credited", total: 3190, depositAmount: 1000, paidAmount: 500, creditedAmount: 100, refundedAmount: 50, balanceAmount: 1590 }];
  state.publicJob.balance = { outstanding: 1590, paidTotal: 1450, creditedTotal: 100, refundedTotal: 50 };
  render(<PublicStatus />);
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Invoices" }), { button: 0, ctrlKey: false });
  expect(screen.getByText("Credits applied").parentElement).toHaveTextContent("− $100.00");
  expect(screen.getByText("Refunds recorded").parentElement).toHaveTextContent("$50.00");
  expect(screen.getByText("Refunds recorded").parentElement).not.toHaveTextContent("+");
  expect(screen.getByText("Payments applied").parentElement).toHaveTextContent("− $500.00");
  expect(screen.getByText("Balance Due").parentElement).toHaveTextContent("$1,590.00");
  expect(screen.queryByText("Paid in full")).not.toBeInTheDocument();
});
it("mounts the additional-work review on the actual Owner job page and keeps the original quote as portal baseline",()=>{state.proposals=[{id:"original",jobId:"job-1",convertedJobId:"job-1",status:"Accepted",createdAt:"2026-12-01",estimateSnapshot:null},{id:"addition",jobId:"job-1",convertedJobId:"job-1",status:"Draft",createdAt:"2026-12-15",estimateSnapshot:{scopeRevision:{}}}];render(<JobDetail/>);expect(screen.getByText("Additional work")).toBeVisible();expect(state.scopeQuery).toHaveBeenCalledWith("/jobs/job-1/scope-revisions",["owner"]);expect(screen.getByText("Accepted")).toBeVisible();});
it("makes no additional financial scope query on the Operations job page",()=>{state.role="operations";render(<JobDetail/>);expect(screen.queryByText("Additional work")).not.toBeInTheDocument();expect(state.scopeQuery).not.toHaveBeenCalled();});
