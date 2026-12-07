import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import LeadDetail from "./lead-detail";
const fixture = vi.hoisted(() => ({ settings: { companyName: "Practice Flooring", ownerName: "Practice Owner", website: "https://company.example.test" } as Record<string, string>, copy: vi.fn(), update: vi.fn(), toast: vi.fn() }));
vi.mock("@/hooks/use-store", () => ({ useStore: () => ({
  leads: [{ id: "lead", customerName: "Fictional Lead", phone: "8655550100", email: "fixture@example.invalid", address: "100 Fictional Street", city: "Knoxville", flooringInterest: "Carpet", estimatedValue: 100, source: "Referral", stage: "Won", salesperson: "", activityLog: [], notes: "", revision: 1, createdAt: "2026-12-07T10:00:00Z", updatedAt: "2026-12-07T10:00:00Z" }], jobs: [], updateLead: fixture.update, settings: fixture.settings, queryState: { leads: { isLoading: false, isError: false } },
}) }));
vi.mock("wouter", () => ({ useParams: () => ({ id: "lead" }), useLocation: () => ["/leads/lead", vi.fn()], Link: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a> }));
vi.mock("@/hooks/use-url-state", () => ({ useUrlState: () => ["overview", vi.fn()] }));
vi.mock("@/hooks/use-lead-conversion", () => ({ useLeadConversion: () => ({ convertLeadToJob: vi.fn(), pendingLeadIds: new Set() }) }));
vi.mock("@/hooks/use-unsaved-changes", () => ({ useUnsavedChanges: () => () => true }));
vi.mock("@/components/leads/lead-tabs", () => ({ LeadTabs: () => null }));
vi.mock("./leads", () => ({ getFollowUpStatus: () => "none" }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: fixture.toast }) }));
beforeEach(() => { vi.clearAllMocks(); fixture.copy.mockResolvedValue(undefined); delete fixture.settings.customerReviewUrl; Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: fixture.copy } }); });
afterEach(cleanup);
it.each([undefined, "", "https://user:secret@reviews.example.test/form"])("keeps Copy disabled without a valid configured review URL instead of guessing from website", customerReviewUrl => {
  if (customerReviewUrl !== undefined) fixture.settings.customerReviewUrl = customerReviewUrl;
  render(<LeadDetail />);
  expect(screen.getByRole("link", { name: "8655550100" })).toHaveAttribute("href", "tel:8655550100");
  expect(screen.getByRole("link", { name: "Google Maps" })).toHaveAttribute("href", "https://www.google.com/maps/search/?api=1&query=100%20Fictional%20Street%2C%20Knoxville");
  expect(screen.getByRole("link", { name: "View on Zillow" })).toHaveAttribute("href", "https://www.zillow.com/homes/100-Fictional-Street-Knoxville_rb/");
  fireEvent.click(screen.getByRole("button", { name: "Request Review" }));
  const dialog = within(screen.getByRole("dialog", { name: "Request a review" }));
  expect(dialog.getByRole("button", { name: "Copy Message" })).toBeDisabled();
  expect(dialog.getByRole("status")).toHaveTextContent("owner");
  expect(dialog.getByRole("status")).toHaveTextContent("Settings → Company Profile");
  expect(dialog.queryByRole("textbox")).not.toBeInTheDocument();
  expect(fixture.copy).not.toHaveBeenCalled();
  expect(fixture.update).not.toHaveBeenCalled();
});
it("copies only the configured exact review URL and never sends or saves a lead change", async () => {
  const url = "https://reviews.example.test/Review?place=AbC%2F123#write";
  fixture.settings.customerReviewUrl = url;
  render(<LeadDetail />);
  fireEvent.click(screen.getByRole("button", { name: "Request Review" }));
  const dialog = within(screen.getByRole("dialog", { name: "Request a review" }));
  expect(dialog.getByRole("textbox", { name: "Review message" })).toHaveValue(`Hi Fictional Lead, thank you for choosing Practice Flooring! We'd love it if you could share your experience with a quick review:\n${url}\n\nIt really helps our small business. Thank you! — Practice Owner`);
  fireEvent.click(dialog.getByRole("button", { name: "Copy Message" }));
  await waitFor(() => expect(fixture.copy).toHaveBeenCalledOnce());
  expect(fixture.copy.mock.calls[0][0]).toContain(url);
  expect(fixture.copy.mock.calls[0][0].split("\n")[1]).toBe(url);
  expect(fixture.copy.mock.calls[0][0]).not.toContain("company.example.test");
  expect(fixture.update).not.toHaveBeenCalled();
});
