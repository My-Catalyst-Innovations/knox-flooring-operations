import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Job, MaterialRecord } from "@/lib/types";
import { JobMaterialReceipt, JobReadiness } from "./JobOperations";
const state = vi.hoisted(() => ({ materials: [] as MaterialRecord[], operation: vi.fn(), refresh: vi.fn() }));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: { role: "owner" } }) }));
vi.mock("@/hooks/use-store", () => ({ useStore: () => ({ materials: state.materials, queryState: { materials: {} }, settings: {} }) }));
vi.mock("@/lib/operations", () => ({
  operation: state.operation, useRefreshOperations: () => state.refresh,
  useOperation: () => ({ data: { blockers: [], warnings: [{ code: "materials_unconfirmed", message: "Confirm materials", href: "/materials?jobId=job-1" }] } }),
}));
const job = { id: "job-1", revision: 1, status: "Approved" } as Job;
beforeEach(() => {
  state.operation.mockReset(); state.refresh.mockReset();
  state.materials = [{ id: "m1", jobId: "job-1", fingerprint: "a".repeat(64), received: false, damaged: true, missingItems: "Trim", notes: "Original", status: "Damaged" } as MaterialRecord];
});
afterEach(cleanup);
it("freezes the material fingerprint while editing and preserves rejected stale input", async () => {
  const view = render(<JobMaterialReceipt job={job} />);
  fireEvent.change(screen.getByLabelText("Receipt / condition notes"), { target: { value: "My unsaved note" } });
  state.materials = [{ ...state.materials[0], fingerprint: "b".repeat(64), notes: "Newer server note" }];
  view.rerender(<JobMaterialReceipt job={{ ...job, revision: 2 }} />);
  state.operation.mockRejectedValueOnce(new Error("This delivery changed after you opened it."));
  fireEvent.click(screen.getByRole("button", { name: "Save material readiness" }));
  await screen.findByRole("alert");
  expect(state.operation).toHaveBeenCalledWith("/jobs/job-1/material-readiness", "POST", expect.objectContaining({ expectedFingerprint: "a".repeat(64), jobRevision: 1, notes: "My unsaved note" }));
  expect(screen.getByLabelText("Receipt / condition notes")).toHaveValue("My unsaved note");
  expect(state.refresh).not.toHaveBeenCalled();
});
it("submits cleared conditions without carrying a stale derived Damaged status", async () => {
  render(<JobMaterialReceipt job={job} />);
  fireEvent.click(screen.getByLabelText("Damage reported"));
  fireEvent.change(screen.getByLabelText("Missing items"), { target: { value: "" } });
  state.operation.mockResolvedValueOnce({ fingerprint: "c".repeat(64) });
  fireEvent.click(screen.getByRole("button", { name: "Save material readiness" }));
  await waitFor(() => expect(state.refresh).toHaveBeenCalledOnce());
  expect(state.operation.mock.calls[0][2]).toMatchObject({ damaged: false, missingItems: "", received: false });
  expect(state.operation.mock.calls[0][2]).not.toHaveProperty("status");
});
it("provides a contextual Review link for nonblocking material warnings", () => {
  render(<JobReadiness job={job} />);
  expect(screen.getByRole("link", { name: "Review" })).toHaveAttribute("href", "/materials?jobId=job-1");
});
