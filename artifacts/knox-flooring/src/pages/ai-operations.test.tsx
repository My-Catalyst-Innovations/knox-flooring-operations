import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ role: "owner", request: vi.fn() }));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: { id: "fixture-user", role: fixture.role } }) }));
vi.mock("wouter", () => ({ useLocation: () => ["/ai-operations", vi.fn()] }));
vi.mock("@workspace/api-client-react", () => ({ customFetch: fixture.request }));
import AIOperations from "./ai-operations";

const reason = "OpenAI is not configured for this workspace. This briefing is calculated from saved system records.";
const briefing = { executiveSummary: "Two jobs need attention.", priorities: [], handoffs: [], opportunities: [], risks: [], confidence: "high", mode: "fallback", fallbackReason: reason, model: null, generatedAt: "2026-12-07T17:00:00Z", metrics: { activeJobs: 2, materialExceptions: 0 } };
beforeEach(() => { fixture.role = "owner"; fixture.request.mockReset(); });
afterEach(cleanup);

it.each(["owner", "sales", "operations"])("shows the configuration reason and keeps refresh available for %s", async role => {
  fixture.role = role; fixture.request.mockResolvedValue(briefing);
  render(<AIOperations />);
  fireEvent.click(screen.getByRole("button", { name: "Build today’s briefing" }));
  expect(await screen.findByText(`OpenAI fallback reason: ${reason}`)).toBeVisible();
  expect(screen.getByText("Deterministic fallback")).toBeVisible();
  expect(screen.queryByText("Live OpenAI")).not.toBeInTheDocument();
  const refresh = screen.getByRole("button", { name: "Refresh briefing" });
  expect(refresh).toBeEnabled(); fireEvent.click(refresh);
  await waitFor(() => expect(fixture.request).toHaveBeenCalledTimes(2));
  expect(refresh).toBeEnabled();
});

it("removes the prior explanation when a subsequent response reports a live result", async () => {
  fixture.request.mockResolvedValueOnce(briefing).mockResolvedValueOnce({ ...briefing, mode: "live", model: "controlled-test-model", fallbackReason: undefined });
  render(<AIOperations />);
  fireEvent.click(screen.getByRole("button", { name: "Build today’s briefing" }));
  expect(await screen.findByText(`OpenAI fallback reason: ${reason}`)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Refresh briefing" }));
  expect(await screen.findByText("Live OpenAI")).toBeVisible();
  expect(screen.queryByText(`OpenAI fallback reason: ${reason}`)).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Refresh briefing" })).toBeEnabled();
});
