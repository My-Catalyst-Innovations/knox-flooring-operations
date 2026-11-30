import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { importedJob } from "@/test/active-job-fixtures";
import type { Job } from "@/lib/types";
import JobDetail from "./job-detail";

const state = vi.hoisted(() => ({ job: null as Job | null }));
vi.mock("wouter", async (original) => ({ ...await original<typeof import("wouter")>(), useParams: () => ({ id: "job-1" }) }));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: { role: "owner" } }) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/hooks/use-store", () => ({ useStore: () => ({ jobs: [state.job], invoices: [], proposals: [], salespeople: [], settings: { defaultCommissionRate: 10 }, updateJob: vi.fn(), queryState: { jobs: {}, proposals: {}, invoices: {} } }) }));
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
vi.mock("@/components/communications", () => ({ SmsComposeDialog: () => null }));
vi.mock("@/components/jobs/RoomsScopeEditor", async () => {
  const { useState } = await import("react");
  return { RoomsScopeEditor: () => {
    const [scope, setScope] = useState("");
    return <section><h2>Rooms &amp; Scope</h2><label>Scope draft<input value={scope} onChange={event => setScope(event.target.value)} /></label><button>Add Room</button><button>Save Scope</button></section>;
  } };
});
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
