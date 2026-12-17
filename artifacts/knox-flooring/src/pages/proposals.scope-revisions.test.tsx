import { useState } from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  selected: "controlled",
  proposals: [] as any[],
  update: vi.fn(),
  status: vi.fn(),
  convert: vi.fn(),
  navigate: vi.fn(),
  toast: vi.fn(),
  email: vi.fn(),
  sms: vi.fn(),
  copy: vi.fn(),
  print: vi.fn(),
}));
vi.mock("wouter", () => ({
  Link: ({ href, children, ...props }: any) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
  useLocation: () => ["/proposals", state.navigate],
}));
vi.mock("@/hooks/use-url-state", () => ({
  useUrlState: (key: string, fallback: string) =>
    useState(key === "proposal" ? state.selected : fallback),
  useQueryControls: () => ({ update: vi.fn() }),
}));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: state.toast }),
}));
vi.mock("@/hooks/use-store", () => ({
  useStore: () => ({
    proposals: state.proposals,
    jobs: [
      {
        id: "job",
        email: "fixture@example.invalid",
        phone: "",
        jobNumber: "J-FICTIONAL",
      },
    ],
    products: [
      {
        id: "product",
        name: "Fictional product",
        category: "Materials",
        active: true,
        unit: "box",
        price: 20,
      },
    ],
    salespeople: [
      { id: "salesperson", name: "Fictional Salesperson", active: true },
    ],
    updateProposal: state.update,
    updateProposalStatus: state.status,
    convertProposal: state.convert,
    settings: { companyName: "Fictional Works", phone: "" },
    queryState: {
      proposals: {
        data: state.proposals,
        isLoading: false,
        isError: false,
        error: null,
        refetch: vi.fn(),
      },
    },
  }),
  useCommunications: () => ({
    communications: [],
    sendEmail: state.email,
    sendSms: state.sms,
  }),
}));
vi.mock("@/components/communications", () => ({
  CommunicationsHistory: () => null,
  EmailComposeDialog: ({ open, defaultBody, toAddress }: any) =>
    open ? (
      <div data-testid="prepared-quote-email">
        <p>{toAddress}</p>
        <p>{defaultBody}</p>
      </div>
    ) : null,
  SmsComposeDialog: () => null,
}));
import Proposals from "./proposals";

function quote(patch: Record<string, unknown> = {}) {
  return {
    id: "controlled",
    revision: 1,
    customerName: "Fictional Customer",
    projectLocation: "Fictional Site",
    flooringType: "Carpet",
    jobId: "job",
    convertedJobId: null,
    convertedInvoiceId: null,
    status: "Draft",
    shareToken: "additional-token",
    estimateSnapshot: {
      scopeRevision: {
        additionalMaterialCost: 55.55,
        additionalLaborCost: 44.44,
        reviewedBy: "PRIVATE-OWNER",
      },
    },
    depositType: "none",
    depositValue: 0,
    paymentTerms: "Original custom payment terms",
    roomList: [],
    totalSqFt: 0,
    scopeOfWork: "Additional work only: fictional trim installation",
    estimatedPrice: 200,
    expectedTimeline: "Confirm with office",
    materialAssumptions: "Separate additional work",
    exclusions: "Separate review for reductions",
    warrantyNote: "Original warranty",
    salespersonId: null,
    createdAt: "2026-12-15T12:00:00Z",
    sentAt: null,
    viewedAt: null,
    acceptedAt: null,
    signature: "",
    lineItems: [
      {
        id: "line",
        name: "Additional trim",
        category: "Add-on",
        quantity: 1,
        unit: "job",
        unitPrice: 200,
        lineTotal: 200,
      },
    ],
    ...patch,
  };
}
function ordinary(patch: Record<string, unknown> = {}) {
  return quote({
    id: "ordinary",
    jobId: null,
    shareToken: "ordinary-token",
    estimateSnapshot: null,
    depositType: "amount",
    depositValue: 25,
    scopeOfWork: "Original ordinary quoted work",
    lineItems: [
      {
        id: "ordinary-line",
        name: "Ordinary material",
        category: "Materials",
        quantity: 1,
        unit: "box",
        unitPrice: 200,
      },
    ],
    ...patch,
  });
}
function quoteDialog() {
  return screen.getByRole("dialog", { name: "Quote for Fictional Customer" });
}
function section(name: string) {
  return within(quoteDialog())
    .getByRole("heading", { name })
    .closest("section")!;
}
function expectNoPrivateCosts() {
  expect(document.body.textContent).not.toContain("PRIVATE-OWNER");
  expect(document.body.textContent).not.toContain("55.55");
  expect(document.body.textContent).not.toContain("44.44");
}

beforeEach(() => {
  vi.clearAllMocks();
  state.selected = "controlled";
  state.proposals = [quote()];
  state.update.mockResolvedValue(undefined);
  state.status.mockResolvedValue(undefined);
  state.convert.mockResolvedValue({
    id: "created-job",
    jobNumber: "J-CREATED",
  });
  state.copy.mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: state.copy },
  });
  Object.defineProperty(window, "print", {
    configurable: true,
    value: state.print,
  });
});
afterEach(cleanup);

describe("normal Proposals page preserves reviewed additional-work terms", () => {
  it.each([
    {
      scopeRevision: {
        additionalMaterialCost: 55.55,
        additionalLaborCost: 44.44,
        reviewedBy: "PRIVATE-OWNER",
      },
    },
    { controlledAdditionalScope: true },
    { scopeRevision: null },
  ])(
    "locks financial and assignment edits for a controlled Draft marker %j",
    (estimateSnapshot) => {
      state.proposals = [quote({ estimateSnapshot })];
      render(<Proposals />);
      expect(
        within(quoteDialog()).getByText(
          "This quote covers additional work only. Its reviewed terms are preserved; apply accepted work from the job review.",
        ),
      ).toBeInTheDocument();
      expect(
        within(quoteDialog()).getByRole("combobox", { name: "Deposit Type" }),
      ).toBeDisabled();
      expect(
        within(quoteDialog()).getByPlaceholderText("Custom payment terms"),
      ).toBeDisabled();
      expect(
        within(section("Salesperson")).getByRole("combobox"),
      ).toBeDisabled();
      expect(
        within(section("Quoted items")).queryByRole("spinbutton"),
      ).not.toBeInTheDocument();
      expect(
        within(quoteDialog()).queryByRole("combobox", {
          name: "Add from catalog",
        }),
      ).not.toBeInTheDocument();
      expect(state.update).not.toHaveBeenCalled();
      expect(state.convert).not.toHaveBeenCalled();
      expectNoPrivateCosts();
    },
  );
  it("keeps the normal explicit Enable customer link action for an additional Draft", async () => {
    render(<Proposals />);
    fireEvent.click(
      within(quoteDialog()).getByRole("button", {
        name: "Enable customer link",
      }),
    );
    await waitFor(() =>
      expect(state.status).toHaveBeenCalledExactlyOnceWith(
        "controlled",
        "Sent",
      ),
    );
    expect(state.convert).not.toHaveBeenCalled();
    expect(state.email).not.toHaveBeenCalled();
    expect(state.sms).not.toHaveBeenCalled();
  });
  it("retains ordinary email preparation, copy and print controls for a sent additional quote without auto-sending", async () => {
    state.proposals = [quote({ status: "Sent" })];
    render(<Proposals />);
    fireEvent.click(
      within(quoteDialog()).getByRole("button", { name: "Email quote link" }),
    );
    expect(screen.getByTestId("prepared-quote-email")).toHaveTextContent(
      "fixture@example.invalid",
    );
    expect(screen.getByTestId("prepared-quote-email")).toHaveTextContent(
      "/q/additional-token",
    );
    fireEvent.click(
      within(quoteDialog()).getByRole("button", { name: "Copy Customer Link" }),
    );
    await waitFor(() =>
      expect(state.copy).toHaveBeenCalledExactlyOnceWith(
        `${window.location.origin}/q/additional-token`,
      ),
    );
    fireEvent.click(
      within(quoteDialog()).getByRole("button", { name: "Print / PDF" }),
    );
    expect(state.print).toHaveBeenCalledTimes(1);
    expect(state.email).not.toHaveBeenCalled();
    expect(state.sms).not.toHaveBeenCalled();
    expect(state.convert).not.toHaveBeenCalled();
    expectNoPrivateCosts();
  });
  it("routes an accepted additional quote to its job review and hides generic conversion", () => {
    state.proposals = [
      quote({
        status: "Accepted",
        acceptedAt: "2026-12-15T12:30:00Z",
        signature: "Fictional Customer",
      }),
    ];
    render(<Proposals />);
    expect(
      within(quoteDialog()).getByRole("link", {
        name: "Review additional work on job",
      }),
    ).toHaveAttribute("href", "/jobs/job");
    expect(
      within(quoteDialog()).queryByRole("button", {
        name: /Create invoice for linked job|Convert to Job \+ Invoice/,
      }),
    ).not.toBeInTheDocument();
    expect(state.convert).not.toHaveBeenCalled();
    expectNoPrivateCosts();
  });
  it("keeps ordinary Draft payment, assignment and quoted item edits available", async () => {
    state.selected = "ordinary";
    state.proposals = [ordinary()];
    render(<Proposals />);
    expect(
      within(quoteDialog()).getByRole("combobox", { name: "Deposit Type" }),
    ).toBeEnabled();
    expect(within(section("Salesperson")).getByRole("combobox")).toBeEnabled();
    const terms = within(quoteDialog()).getByPlaceholderText(
      "Custom payment terms",
    );
    expect(terms).toBeEnabled();
    fireEvent.change(terms, {
      target: { value: "Reviewed ordinary payment terms" },
    });
    await waitFor(() =>
      expect(state.update).toHaveBeenCalledWith("ordinary", {
        paymentTerms: "Reviewed ordinary payment terms",
      }),
    );
    const quantity = within(section("Quoted items")).getByRole("spinbutton", {
      name: "",
    });
    fireEvent.blur(quantity, { target: { value: "2" } });
    await waitFor(() =>
      expect(state.update).toHaveBeenCalledWith("ordinary", {
        lineItems: [
          expect.objectContaining({ id: "ordinary-line", quantity: 2 }),
        ],
      }),
    );
  });
  it("retains ordinary accepted quote conversion through its confirmation dialog", async () => {
    state.selected = "ordinary";
    state.proposals = [
      ordinary({
        status: "Accepted",
        acceptedAt: "2026-12-15T12:30:00Z",
        signature: "Fictional Customer",
      }),
    ];
    render(<Proposals />);
    fireEvent.click(
      within(quoteDialog()).getByRole("button", {
        name: "Convert to Job + Invoice",
      }),
    );
    const confirmation = screen.getByRole("dialog", {
      name: "Convert quote to job",
    });
    fireEvent.click(
      within(confirmation).getByRole("button", {
        name: "Create Job + Invoice",
      }),
    );
    await waitFor(() =>
      expect(state.convert).toHaveBeenCalledExactlyOnceWith("ordinary"),
    );
    await waitFor(() =>
      expect(state.navigate).toHaveBeenCalledWith("/jobs/created-job"),
    );
  });
});
