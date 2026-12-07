import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Proposals from "./proposals";
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: { role: "owner" } }) }));

const mocks = vi.hoisted(() => ({ save: vi.fn(), confirm: vi.fn() }));
const proposals = ["Alpha", "Beta"].map((name, index) => ({
  id: `proposal-${index + 1}`, customerName: name, projectLocation: "Knoxville", flooringType: "Tile",
  status: "Draft", depositType: "amount", depositValue: 500, estimatedPrice: 2500, revision: 3,
  lineItems: [], roomList: [], totalSqFt: 120, paymentTerms: "Net 30", createdAt: "2026-11-30T12:00:00Z",
}));
vi.mock("@/hooks/use-store", () => ({ useStore: () => ({
  proposals, jobs: [], products: [], salespeople: [], settings: { companyName: "Fixture" },
  queryState: { proposals: { isLoading: false, isError: false, data: proposals } },
  updateProposal: mocks.save, updateProposalStatus: vi.fn(), convertProposal: vi.fn(),
}), useCommunications: () => ({ communications: [] }) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/components/layout/Brand", () => ({ CompanyBrand: () => <span>Fixture brand</span> }));
vi.mock("@/components/communications", () => ({ CommunicationsHistory: () => null, EmailComposeDialog: () => null, SmsComposeDialog: () => null }));
vi.mock("wouter", () => ({ Link: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a>, useLocation: () => ["/proposals", vi.fn()] }));
vi.mock("@/hooks/use-url-state", async () => {
  const { useState } = await import("react");
  return {
    useUrlState: (key: string, fallback: string) => {
      const [value, setValue] = useState(fallback);
      return [value, (next: string) => {
        const target = new URL(window.location.href);
        if (next && next !== fallback) target.searchParams.set(key, next); else target.searchParams.delete(key);
        const event = new Event("navigate", { cancelable: true });
        Object.assign(event, { canIntercept: true, destination: { url: target.href } });
        (window as Window & { navigation?: EventTarget }).navigation?.dispatchEvent(event);
        if (event.defaultPrevented) return;
        window.history.replaceState({}, "", target);
        setValue(next);
      }];
    },
    useQueryControls: () => ({ params: new URLSearchParams(), update: vi.fn() }),
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.save.mockReset().mockResolvedValue(undefined);
  mocks.confirm.mockReset().mockReturnValue(false);
  vi.stubGlobal("confirm", mocks.confirm);
  vi.stubGlobal("navigation", new EventTarget());
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  window.history.replaceState({}, "", "/proposals");
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function openAndEdit() {
  render(<Proposals />);
  fireEvent.click(screen.getAllByRole("button", { name: "Open proposal" })[0]);
  fireEvent.change(screen.getByLabelText("Amount ($)"), { target: { value: "650" } });
}

it.each(["Close", "Escape"])("keeps an unsaved deposit when %s discard is canceled", close => {
  openAndEdit();
  if (close === "Escape") fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  else fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(mocks.confirm).toHaveBeenCalledOnce();
  expect(screen.getByRole("dialog", { name: "Quote for Alpha" })).toBeInTheDocument();
  expect(screen.getByLabelText("Amount ($)")).toHaveValue(650);
  expect(mocks.save).not.toHaveBeenCalled();
});

it("discards only after confirmation and does not ask twice for the resulting query navigation", () => {
  openAndEdit();
  mocks.confirm.mockReturnValue(true);
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(mocks.confirm).toHaveBeenCalledOnce();
  expect(window.location.search).not.toContain("proposal=");
  fireEvent.click(screen.getAllByRole("button", { name: "Open proposal" })[0]);
  expect(screen.getByLabelText("Amount ($)")).toHaveValue(500);
});

it("guards a proposal switch and opens the next proposal only after confirmed discard", () => {
  openAndEdit();
  fireEvent.click(screen.getAllByRole("button", { name: "Open proposal", hidden: true })[1]);
  expect(screen.getByRole("dialog", { name: "Quote for Alpha" })).toBeInTheDocument();
  expect(screen.getByLabelText("Amount ($)")).toHaveValue(650);
  mocks.confirm.mockReturnValue(true);
  fireEvent.click(screen.getAllByRole("button", { name: "Open proposal", hidden: true })[1]);
  expect(screen.getByRole("dialog", { name: "Quote for Beta" })).toBeInTheDocument();
  expect(screen.getByLabelText("Amount ($)")).toHaveValue(500);
  expect(mocks.confirm).toHaveBeenCalledTimes(2);
});

it("blocks close and navigation during a pending save, then closes without discard after success", async () => {
  let resolveSave!: () => void;
  mocks.save.mockImplementation(() => new Promise<void>(resolve => { resolveSave = resolve; }));
  openAndEdit();
  fireEvent.click(screen.getByRole("button", { name: "Save deposit" }));
  expect(screen.getByRole("button", { name: "Close" })).toBeDisabled();
  expect(screen.getByLabelText("Amount ($)")).toBeDisabled();
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(screen.getByRole("dialog", { name: "Quote for Alpha" })).toBeInTheDocument();
  const navigation = new Event("navigate", { cancelable: true });
  Object.assign(navigation, { canIntercept: true, destination: { url: new URL("/jobs", window.location.href).href } });
  (window as Window & { navigation?: EventTarget }).navigation?.dispatchEvent(navigation);
  expect(navigation.defaultPrevented).toBe(true);
  expect(mocks.confirm).not.toHaveBeenCalled();
  await act(async () => { resolveSave(); });
  await waitFor(() => expect(screen.getByRole("button", { name: "Close" })).toBeEnabled());
  expect(mocks.save).toHaveBeenCalledWith("proposal-1", { depositType: "amount", depositValue: 650, revision: 3 });
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(mocks.confirm).not.toHaveBeenCalled();
});

it.each(["/proposals?proposal=proposal-2", "/proposals", "/jobs"])("protects external navigation to %s and browser reload", target => {
  openAndEdit();
  const navigation = new Event("navigate", { cancelable: true });
  Object.assign(navigation, { canIntercept: true, destination: { url: new URL(target, window.location.href).href } });
  (window as Window & { navigation?: EventTarget }).navigation?.dispatchEvent(navigation);
  expect(navigation.defaultPrevented).toBe(true);
  expect(mocks.confirm).toHaveBeenCalledOnce();
  const unload = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(unload);
  expect(unload.defaultPrevented).toBe(true);
  expect(screen.getByLabelText("Amount ($)")).toHaveValue(650);
});
