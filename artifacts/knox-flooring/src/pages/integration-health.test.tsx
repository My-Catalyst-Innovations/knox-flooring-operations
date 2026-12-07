import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import IntegrationHealth from "./integration-health";
const state = vi.hoisted(() => ({ query: {} as any, refresh: vi.fn() }));
vi.mock("@/lib/operations", () => ({ useOperation: () => state.query }));
const report = {
  generatedAt: "2026-12-07T14:00:00Z", evidenceNote: "Stored observations only. Refresh does not contact providers.",
  controls: { workspaceDemo: true, emailMode: "allowlist", smsMode: "capture", quickbooksMode: "sandbox", outlookMode: "connected Microsoft calendar" },
  integrations: [
    { key: "quickbooks", name: "QuickBooks Online", mode: "sandbox", status: "Verified", detail: "Recent stored success; reconciliation is still required.", observations: [{ label: "Change polling", value: "Last completed polling checkpoint", at: "2026-12-07T13:50:00Z" }], actions: [{ label: "Review QuickBooks connection and exceptions", href: "/settings#quickbooks-integration" }] },
    { key: "outlook", name: "Outlook Calendar", mode: "connected Microsoft calendar", status: "Needs review", detail: "This calendar can receive real updates.", observations: [{ label: "External changes needing review", value: "1; review the linked calendar" }], actions: [{ label: "Review Outlook connection and schedule conflicts", href: "/settings#outlook-integration" }] },
  ],
};
beforeEach(() => { vi.clearAllMocks(); state.query = { allowed: true, isLoading: false, isFetching: false, isError: false, error: null, data: structuredClone(report), refetch: state.refresh }; });
afterEach(cleanup);
it("shows evidence timestamps, real modes and review destinations without claiming all demo integrations are simulated", () => {
  render(<IntegrationHealth />);
  expect(screen.getByText("Stored observations only. Refresh does not contact providers.")).toBeInTheDocument();
  expect(screen.getByText("Mode: sandbox")).toBeInTheDocument();
  expect(screen.getByText("This calendar can receive real updates.")).toBeInTheDocument();
  expect(screen.getByText("allowlist")).toBeInTheDocument();
  expect(screen.queryByText("Demo mode keeps email and SMS in the Demo Outbox and accounting transactions in the demo workspace.")).toBeNull();
  expect(screen.getByRole("link", { name: "Review Outlook connection and schedule conflicts" })).toHaveAttribute("href", "/settings#outlook-integration");
  expect(document.querySelector('time[datetime="2026-12-07T13:50:00Z"]')).not.toBeNull();
});
it("shows a failed first load with Retry and recovers to actual saved results", () => {
  state.query = { ...state.query, data: undefined, isError: true, error: new Error("Integration status could not be loaded.") };
  const view = render(<IntegrationHealth />);
  expect(screen.getByRole("alert")).toHaveTextContent("Unable to load integration health");
  expect(screen.queryByText("Verified")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Retry" })); expect(state.refresh).toHaveBeenCalledOnce();
  state.query = { ...state.query, data: report, isError: false, error: null }; view.rerender(<IntegrationHealth />);
  expect(screen.queryByRole("alert")).toBeNull(); expect(screen.getByText("Verified")).toBeInTheDocument();
});
it("keeps failed background refresh results visibly stale and does not present a fresh green health badge", () => {
  state.query = { ...state.query, isError: true, error: new Error("Network interrupted") };
  render(<IntegrationHealth />);
  expect(screen.getByRole("alert")).toHaveTextContent("Unable to refresh integration health");
  expect(screen.getByText(/Saved result — refresh failed/)).toBeInTheDocument();
  expect(screen.queryByText("Verified", { exact: true })).toBeNull();
  expect(screen.getByText("Saved: Verified")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Retry refresh" })); expect(state.refresh).toHaveBeenCalledOnce();
});
it("hides prior metadata after authorization fails or an unauthorized role opens the page", () => {
  state.query = { ...state.query, isError: true, error: Object.assign(new Error("Forbidden"), { status: 403 }) };
  const view = render(<IntegrationHealth />); expect(screen.queryByText("QuickBooks Online")).toBeNull();
  state.query = { ...state.query, allowed: false }; view.rerender(<IntegrationHealth />);
  expect(screen.getByRole("alert")).toHaveTextContent("available to Owner and Operations");
  expect(screen.queryByRole("button", { name: "Refresh status" })).toBeNull();
});
it("does not render a blank success when the response is malformed", () => {
  state.query.data = {}; render(<IntegrationHealth />);
  expect(screen.getByRole("alert")).toHaveTextContent("unavailable in the response");
  fireEvent.click(within(screen.getByRole("alert")).getByRole("button", { name: "Retry" })); expect(state.refresh).toHaveBeenCalledOnce();
});
