import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const fixture = vi.hoisted(() => ({ user: { id: "owner-a", role: "owner", actualRole: "owner", previewRole: null } as any, fetch: vi.fn() }));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: fixture.user }) }));
vi.mock("@workspace/api-client-react", () => ({ customFetch: fixture.fetch }));
vi.mock("wouter", () => ({ useLocation: () => ["/ai-operations", vi.fn()] }));
import AIOperations from "./ai-operations";

function briefing(role: string, summary = `${role} readout`) {
  return { accessRole: role, executiveSummary: summary, priorities: [], handoffs: [], opportunities: [], risks: [], confidence: "high", mode: "fallback", generatedAt: "2026-12-11T12:00:00Z", metrics: role === "owner" ? { openLeads: 2, activeJobs: 3, openInvoiceBalance: 4321, overdueInvoices: 1, materialExceptions: 1, proposalsAwaitingDecision: 2 } : role === "sales" ? { openLeads: 2, activeJobs: 3, proposalsAwaitingDecision: 2 } : { activeJobs: 3, materialExceptions: 1 } };
}
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (error: Error) => void; const promise = new Promise<T>((r, j) => { resolve = r; reject = j; }); return { promise, resolve, reject }; }
const build = () => fireEvent.click(screen.getByRole("button", { name: "Build today’s briefing" }));
beforeEach(() => { vi.clearAllMocks(); fixture.user = { id: "owner-a", role: "owner", actualRole: "owner", previewRole: null }; });
afterEach(cleanup);

describe("briefing access lifecycle", () => {
  it("hides Owner data immediately on a role switch and renders Operations without fake zero finance", async () => {
    fixture.fetch.mockResolvedValueOnce(briefing("owner", "PRIVATE OWNER SUMMARY"));
    const { rerender } = render(<AIOperations />); build();
    expect(await screen.findByText("$4,321")).toBeInTheDocument();
    fixture.user = { ...fixture.user, role: "operations", previewRole: "operations" }; rerender(<AIOperations />);
    expect(screen.queryByText("PRIVATE OWNER SUMMARY")).not.toBeInTheDocument();
    expect(screen.queryByText("$4,321")).not.toBeInTheDocument();
    expect(screen.queryByText("Cash visibility")).not.toBeInTheDocument();
    expect(screen.queryByText("Sales continuity")).not.toBeInTheDocument();
    fixture.fetch.mockResolvedValueOnce(briefing("operations")); build();
    expect(await screen.findByText("operations readout")).toBeInTheDocument();
    expect(screen.queryByText("Open balance")).not.toBeInTheDocument();
    expect(screen.queryByText("Overdue invoices")).not.toBeInTheDocument();
    expect(screen.queryByText("Open leads")).not.toBeInTheDocument();
    expect(screen.getByText("Active jobs")).toBeInTheDocument();
    expect(screen.getByText("Operational opportunities")).toBeInTheDocument();
  });

  it("cancels an Owner request on preview and ignores a late response while Operations builds", async () => {
    const owner = deferred<any>(), operations = deferred<any>();
    fixture.fetch.mockReturnValueOnce(owner.promise).mockReturnValueOnce(operations.promise);
    const { rerender } = render(<AIOperations />); build();
    const ownerSignal = fixture.fetch.mock.calls[0][1].signal as AbortSignal;
    fixture.user = { ...fixture.user, role: "operations", previewRole: "operations" }; rerender(<AIOperations />);
    expect(ownerSignal.aborted).toBe(true); build();
    await act(async () => owner.resolve(briefing("owner", "LATE PRIVATE OWNER SUMMARY")));
    expect(screen.queryByText("LATE PRIVATE OWNER SUMMARY")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Building briefing…" })).toBeDisabled();
    await act(async () => operations.resolve(briefing("operations")));
    expect(screen.getByText("operations readout")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh briefing" })).toBeEnabled();
  });

  it("does not show a prior account's error or let it clear a new account's loading state", async () => {
    const owner = deferred<any>(), operations = deferred<any>();
    fixture.fetch.mockReturnValueOnce(owner.promise).mockReturnValueOnce(operations.promise);
    const { rerender } = render(<AIOperations />); build();
    fixture.user = { id: "operations-b", role: "operations", actualRole: "operations", previewRole: null }; rerender(<AIOperations />); build();
    await act(async () => owner.reject(new Error("PRIVATE OWNER DIAGNOSTIC")));
    expect(screen.queryByText("PRIVATE OWNER DIAGNOSTIC")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Building briefing…" })).toBeDisabled();
    await act(async () => operations.resolve(briefing("operations")));
    expect(screen.getByText("operations readout")).toBeInTheDocument();
  });

  it("removes a saved error when the account changes and can build again", async () => {
    fixture.fetch.mockRejectedValueOnce(new Error("PRIVATE OWNER SAVED ERROR"));
    const { rerender } = render(<AIOperations />); build();
    expect(await screen.findByText("PRIVATE OWNER SAVED ERROR")).toBeInTheDocument();
    fixture.user = { id: "operations-b", role: "operations", actualRole: "operations", previewRole: null }; rerender(<AIOperations />);
    expect(screen.queryByText("PRIVATE OWNER SAVED ERROR")).not.toBeInTheDocument();
    fixture.fetch.mockResolvedValueOnce(briefing("operations")); build();
    expect(await screen.findByText("operations readout")).toBeInTheDocument();
  });

  it("clears the previous Owner account even when the next account has the same role", async () => {
    fixture.fetch.mockResolvedValueOnce(briefing("owner", "OWNER A PRIVATE SUMMARY"));
    const { rerender } = render(<AIOperations />); build();
    expect(await screen.findByText("OWNER A PRIVATE SUMMARY")).toBeInTheDocument();
    fixture.user = { id: "owner-b", role: "owner", actualRole: "owner", previewRole: null }; rerender(<AIOperations />);
    expect(screen.queryByText("OWNER A PRIVATE SUMMARY")).not.toBeInTheDocument();
    expect(screen.queryByText("$4,321")).not.toBeInTheDocument();
  });

  it("cannot revive an old Owner request when a persona cycles back to Owner", async () => {
    const pending = deferred<any>(); fixture.fetch.mockReturnValueOnce(pending.promise);
    const { rerender } = render(<AIOperations />); build();
    fixture.user = { ...fixture.user, role: "operations", previewRole: "operations" }; rerender(<AIOperations />);
    fixture.user = { ...fixture.user, role: "owner", previewRole: null }; rerender(<AIOperations />);
    await act(async () => pending.resolve(briefing("owner", "OLD CONTEXT SUMMARY")));
    expect(screen.queryByText("OLD CONTEXT SUMMARY")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Build today’s briefing" })).toBeEnabled();
  });

  it("rejects a response for a different effective role before rendering any of it", async () => {
    fixture.user = { id: "operations-b", role: "operations", actualRole: "operations", previewRole: null };
    fixture.fetch.mockResolvedValueOnce(briefing("owner", "WRONG ROLE PRIVATE SUMMARY"));
    render(<AIOperations />); build();
    expect(await screen.findByText("Your access changed. Refresh your session and rebuild the briefing.")).toBeInTheDocument();
    expect(screen.queryByText("WRONG ROLE PRIVATE SUMMARY")).not.toBeInTheDocument();
    expect(screen.queryByText("$4,321")).not.toBeInTheDocument();
  });

  it("aborts and discards the request on sign out, and does not request another briefing", async () => {
    const pending = deferred<any>(); fixture.fetch.mockReturnValueOnce(pending.promise);
    const { rerender } = render(<AIOperations />); build();
    const signal = fixture.fetch.mock.calls[0][1].signal as AbortSignal;
    fixture.user = null; rerender(<AIOperations />);
    expect(signal.aborted).toBe(true);
    await act(async () => pending.resolve(briefing("owner", "SIGNED OUT OWNER")));
    expect(screen.queryByText("SIGNED OUT OWNER")).not.toBeInTheDocument();
    build(); expect(fixture.fetch).toHaveBeenCalledTimes(1);
  });

  it("aborts an outstanding request on unmount", () => {
    fixture.fetch.mockReturnValue(new Promise(() => {}));
    const { unmount } = render(<AIOperations />); build();
    const signal = fixture.fetch.mock.calls[0][1].signal as AbortSignal;
    unmount(); expect(signal.aborted).toBe(true);
  });

  it("retains Sales metrics without presenting restricted material or financial totals", async () => {
    fixture.user = { id: "sales", role: "sales", actualRole: "sales", previewRole: null };
    fixture.fetch.mockResolvedValueOnce(briefing("sales")); render(<AIOperations />); build();
    expect(await screen.findByText("sales readout")).toBeInTheDocument();
    expect(screen.getByText("Open leads")).toBeInTheDocument();
    expect(screen.getByText("Awaiting decision")).toBeInTheDocument();
    expect(screen.queryByText("Material exceptions")).not.toBeInTheDocument();
    expect(screen.queryByText("Open balance")).not.toBeInTheDocument();
  });
});
it("shows an honest fallback reason, keeps retry enabled and replaces it after restored service", async () => { fixture.user = { id: "operations", role: "operations", actualRole: "operations", previewRole: null }; fixture.fetch.mockResolvedValueOnce({ ...briefing("operations"), fallbackReason: "OpenAI could not complete this request. This briefing is calculated from saved system records." }).mockResolvedValueOnce({ ...briefing("operations", "Restored service guidance"), mode: "live", model: "controlled-provider" }); render(<AIOperations />); build(); expect(await screen.findByText(/OpenAI fallback reason: OpenAI could not complete/)).toBeInTheDocument(); expect(screen.getByRole("button", { name: "Refresh briefing" })).toBeEnabled(); fireEvent.click(screen.getByRole("button", { name: "Refresh briefing" })); expect(await screen.findByText("Restored service guidance")).toBeInTheDocument(); expect(screen.getByText("Live OpenAI")).toBeInTheDocument(); expect(screen.queryByText(/OpenAI fallback reason:/)).not.toBeInTheDocument(); expect(screen.getByRole("button", { name: "Refresh briefing" })).toBeEnabled(); expect(fixture.fetch).toHaveBeenCalledTimes(2); });
