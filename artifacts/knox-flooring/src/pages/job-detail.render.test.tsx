import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { importedJob } from "@/test/active-job-fixtures";
import type { Job, Invoice, Proposal } from "@/lib/types";
import JobDetail from "./job-detail";

const state = vi.hoisted(() => ({ job: null as Job | null, invoices: [] as Invoice[], proposals: [] as Proposal[], sendSms: vi.fn(), communicationFilter: vi.fn() }));
vi.mock("wouter", async (original) => ({ ...await original<typeof import("wouter")>(), useParams: () => ({ id: "job-1" }) }));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: { role: "owner" } }) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/hooks/use-store", () => ({ useStore: () => ({ jobs: [state.job], invoices: state.invoices, proposals: state.proposals, salespeople: [], settings: { defaultCommissionRate: 10 }, updateJob: vi.fn(), queryState: { jobs: {}, proposals: {}, invoices: {} } }), useCommunications: (filter: unknown) => { state.communicationFilter(filter); return { sendSms: state.sendSms }; } }));
vi.mock("@/components/jobs/JobOperations", () => ({ JobReadiness: () => <div>Readiness</div>, JobCallbacks: () => <div>Callbacks</div>, JobMaterialReceipt: () => <div>Receipt</div> }));
vi.mock("@/components/jobs/StageTimeline", () => ({ StageTimeline: () => null }));
vi.mock("@/components/jobs/StagePhotos", () => ({ StagePhotos: () => null }));
vi.mock("@/components/jobs/JobFiles", () => ({ JobFiles: () => null }));
vi.mock("@/components/invoices/InvoiceDialog", () => ({ InvoiceDialog: () => null }));
vi.mock("@/components/jobs/JobCostingDialog", () => ({ JobCostingDialog: () => null }));
vi.mock("@/components/jobs/MaterialsNeeded", () => ({ MaterialsNeeded: () => null }));
vi.mock("@/components/measurements/measurements-panel", () => ({ MeasurementsPanel: () => null }));
vi.mock("@/components/jobs/JobActuals", () => ({ JobActuals: () => <div>Actuals</div> }));
vi.mock("@/components/jobs/JobMigrationCutover", () => ({ JobMigrationCutover: () => <div>Cutover review</div> }));
vi.mock("@/components/jobs/JobUpdates", () => ({ JobUpdates: () => null }));
vi.mock("@/components/jobs/JobInstallationAction", () => ({ JobInstallationAction: () => null }));
vi.mock("@/components/jobs/JobCompletionCommitment", () => ({ JobCompletionCommitment: () => null }));
vi.mock("@/components/communications", () => ({ SmsComposeDialog: ({ open, onSend, defaultBody, toNumber, customerName }: { open: boolean; onSend: (input: unknown) => void; defaultBody: string; toNumber: string; customerName: string }) => open ? <button onClick={() => onSend({ to: toNumber, body: defaultBody, customerName, idempotencyKey: "portal-capture-test", captureOnly: true })}>Save portal practice message</button> : null }));
vi.mock("@/components/jobs/RoomsScopeEditor", async () => {
  const { useState } = await import("react");
  return { RoomsScopeEditor: () => {
    const [scope, setScope] = useState("");
    return <section><h2>Rooms &amp; Scope</h2><label>Scope draft<input value={scope} onChange={event => setScope(event.target.value)} /></label><button>Add Room</button><button>Save Scope</button></section>;
  } };
});
beforeEach(() => { state.invoices = []; state.proposals = []; state.sendSms.mockReset(); state.communicationFilter.mockReset(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
it("keeps one room editor and its unsaved state across repeated imported-job refreshes", () => {
  state.job = structuredClone(importedJob);
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const view = render(<JobDetail />);
  fireEvent.change(screen.getByLabelText("Scope draft"), { target: { value: "Unsaved walkthrough notes" } });
  for (let revision = 2; revision <= 16; revision++) {
    state.job = { ...state.job!, revision, notes: `Fresh server record ${revision}` };
    view.rerender(<JobDetail />);
    expect(screen.getAllByRole("heading", { name: "Rooms & Scope" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Add Room" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Save Scope" })).toHaveLength(1);
    expect(screen.getByLabelText("Scope draft")).toHaveValue("Unsaved walkthrough notes");
  }
  expect(errors.mock.calls.filter(call => call.some(value => String(value).includes("same key")))).toHaveLength(0);
});

it("shows only shared documents and never describes a draft-only invoice as paid", () => {
  state.job = { ...structuredClone(importedJob), id: "job-1", shareToken: "public-job-token", migrationCutover: undefined };
  state.invoices = [{ id: "draft-invoice", jobId: "job-1", invoiceNumber: "INV-DRAFT", status: "Draft", total: 2500, balanceAmount: 2500, depositAmount: 0, paidAmount: 0, issueDate: "2026-12-07", dueDate: "2026-12-14", lineItems: [] } as unknown as Invoice];
  state.proposals = [
    { id: "published", jobId: "job-1", shareToken: "published-quote", status: "Accepted", createdAt: "2026-12-01" },
    { id: "private-draft", convertedJobId: "job-1", shareToken: "draft-quote", status: "Draft", createdAt: "2026-12-07" },
  ] as Proposal[];
  render(<JobDetail />);
  expect(screen.getByText("No invoices yet")).toBeVisible();
  expect(screen.getByText("1 document")).toBeVisible();
  expect(screen.getByText("Accepted")).toBeVisible();
  expect(screen.queryByText("Paid in full")).toBeNull();
  expect(screen.getByText("INV-DRAFT")).toBeVisible();
});

it("does not count a draft quote as a customer document", () => {
  state.job = { ...structuredClone(importedJob), id: "job-1" };
  state.proposals = [{ id: "private-draft", jobId: "job-1", shareToken: "draft-token", status: "Draft" }] as Proposal[];
  render(<JobDetail />);
  expect(screen.getByText("No quote yet")).toBeVisible();
  expect(screen.getByText("Empty")).toBeVisible();
});

it("wires the portal text action to the job's recorded communication thread", () => {
  state.job = { ...structuredClone(importedJob), id: "job-1", shareToken: "public-job-token", phone: "+18655550123" };
  render(<JobDetail />);
  fireEvent.click(screen.getByRole("button", { name: "Text portal link" }));
  fireEvent.click(screen.getByRole("button", { name: "Save portal practice message" }));
  expect(state.communicationFilter).toHaveBeenCalledWith({ customerKey: "job:job-1" });
  expect(state.sendSms).toHaveBeenCalledWith(expect.objectContaining({ to: "+18655550123", body: expect.stringContaining("/p/public-job-token"), captureOnly: true }));
});
