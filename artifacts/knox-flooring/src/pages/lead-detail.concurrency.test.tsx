import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import LeadDetail from "./lead-detail";
import type { Lead } from "@/lib/types";

const mocks = vi.hoisted(() => ({ lead: {} as Lead, updateLead: vi.fn(), toast: vi.fn() }));
vi.mock("@/hooks/use-store", () => ({ useStore: () => ({ leads: [mocks.lead], jobs: [], updateLead: mocks.updateLead, settings: {}, queryState: { leads: { isLoading: false, isError: false } } }) }));
vi.mock("wouter", () => ({ useParams: () => ({ id: "lead" }), useLocation: () => ["/leads/lead", vi.fn()], Link: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a> }));
vi.mock("@/hooks/use-url-state", () => ({ useUrlState: () => ["overview", vi.fn()] }));
vi.mock("@/hooks/use-lead-conversion", () => ({ useLeadConversion: () => ({ convertLeadToJob: vi.fn(), pendingLeadIds: new Set() }) }));
vi.mock("@/hooks/use-unsaved-changes", () => ({ useUnsavedChanges: () => () => true }));
vi.mock("@/components/leads/lead-tabs", () => ({ LeadTabs: () => null }));
vi.mock("./leads", () => ({ getFollowUpStatus: () => "none" }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
beforeEach(() => {
  vi.clearAllMocks();
  mocks.lead = { id: "lead", customerName: "Fictional Lead", phone: "8655550100", email: "fixture@example.invalid", address: "", city: "Knoxville", flooringInterest: "Carpet", estimatedValue: 100, source: "Referral", stage: "New", salesperson: "", activityLog: [], notes: "Baseline", revision: 1, createdAt: "2026-11-30T10:00:00Z", updatedAt: "2026-11-30T10:00:00Z" };
});
afterEach(cleanup);

it("retains the original version and draft after repeated background refetch and rejects stale save without losing input", async () => {
  const { rerender } = render(<LeadDetail />);
  fireEvent.change(screen.getByLabelText("Phone"), { target: { value: "8655550101" } });
  mocks.lead = { ...mocks.lead, revision: 2, notes: "Newer other-user note", updatedAt: "2026-11-30T10:01:00Z" };
  rerender(<LeadDetail />);
  mocks.lead = { ...mocks.lead, revision: 3, notes: "Another newer note", updatedAt: "2026-11-30T10:02:00Z" };
  rerender(<LeadDetail />);
  expect(screen.getByLabelText("Phone")).toHaveValue("8655550101");
  expect(screen.getByLabelText("Notes")).toHaveValue("Baseline");
  mocks.updateLead.mockRejectedValueOnce(new Error("This record changed. Refresh before saving."));
  fireEvent.click(screen.getByRole("button", { name: /^Save Changes$/ }));
  await waitFor(() => expect(mocks.updateLead).toHaveBeenCalledWith("lead", expect.objectContaining({ revision: 1, phone: "8655550101", notes: "Baseline" })));
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Lead was not saved", description: expect.stringContaining("Refresh before saving") })));
  expect(screen.getByLabelText("Phone")).toHaveValue("8655550101");
  expect(screen.getByText("You have unsaved detail changes.")).toBeInTheDocument();
});

it("refreshes an untouched lead and saves using its actual current version", async () => {
  const { rerender } = render(<LeadDetail />);
  mocks.lead = { ...mocks.lead, revision: 2, notes: "Newer saved note", updatedAt: "2026-11-30T10:01:00Z" };
  rerender(<LeadDetail />);
  expect(screen.getByLabelText("Notes")).toHaveValue("Newer saved note");
  fireEvent.change(screen.getByLabelText("Phone"), { target: { value: "8655550102" } });
  fireEvent.click(screen.getByRole("button", { name: /^Save Changes$/ }));
  await waitFor(() => expect(mocks.updateLead).toHaveBeenCalledWith("lead", expect.objectContaining({ revision: 2, notes: "Newer saved note" })));
});
