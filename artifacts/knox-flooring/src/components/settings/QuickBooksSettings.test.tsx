import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QuickBooksSettings } from "./QuickBooksSettings";

const state = vi.hoisted(() => ({
  fetch: vi.fn(), toast: vi.fn(), environment: "sandbox", capabilityEnvironment: "sandbox", jobRefetch: vi.fn(),
}));
vi.mock("@workspace/api-client-react", () => ({ customFetch: state.fetch }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: state.toast }) }));
vi.mock("@/lib/operations", () => ({ useOperation: (path: string) => path === "/jobs" ? { data: [], refetch: state.jobRefetch } : ({ data: {
  enabled: true, realmId: "111", environment: state.capabilityEnvironment,
} }) }));
vi.mock("./InvoiceServiceMappings", () => ({ InvoiceServiceMappings: () => null }));
vi.mock("./VendorBillSandbox", () => ({ VendorBillSandbox: () => null, ProductionVendorBills: () => null }));
vi.mock("./SandboxStockItems", () => ({ SandboxStockItems: () => null, ProductionStockItems: () => null }));
vi.mock("./QuickBooksStockReconciliation", () => ({ QuickBooksStockReconciliation: () => null }));
vi.mock("./QuickBooksCustomerSettlements", () => ({ QuickBooksCustomerSettlements: () => null }));
vi.mock("./QuickBooksInvoiceReview", () => ({ QuickBooksInvoiceReview: () => <p>Dedicated invoice accounting review</p> }));

beforeEach(() => {
  state.environment = "sandbox";
  state.capabilityEnvironment = "sandbox";
  state.jobRefetch.mockResolvedValue({ data: [], isError: false });
  state.fetch.mockImplementation(async (path: string) => {
    if (path === "/api/quickbooks/status") return {
      configured: true, demoAvailable: false,
      connection: { connected: true, status: "connected", realmId: "111", companyName: "Internal sandbox",
        environment: state.environment, readinessStatus: "ready" },
    };
    if (path === "/api/quickbooks/queue") return [
      { id: "taxed-invoice", entityType: "invoice", localId: "invoice", action: "create", status: "pending_approval", accountingReviewRequired: true },
      { id: "plain-customer", entityType: "customer", localId: "job", action: "create", status: "pending_approval", accountingReviewRequired: false },
    ];
    return [];
  });
});
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it("does not offer blind retry for a retained provider mismatch with no safe recovery disposition", async () => {
  const original = state.fetch.getMockImplementation()!;
  state.fetch.mockImplementation(async (path: string, options?: unknown) => path === "/api/quickbooks/queue" ? [{
    id: "existing-uncertain", entityType: "invoice", localId: "INV-TEST", action: "create", status: "failed", accountingReviewRequired: false,
    lastError: "QuickBooks returned an invoice that differs from the approved details. Review it in QuickBooks before retrying.",
    retryPolicy: { mode: "held", available: false, message: "No safe retry is established for this exception. Review the original QuickBooks record and its accounting source first." },
  }] : original(path, options));
  render(<QuickBooksSettings />);
  expect(await screen.findByText(/No safe retry is established/)).toBeVisible();
  expect(screen.queryByRole("button", { name: /Retry corrected export|Reconcile original export|Retry when due/ })).not.toBeInTheDocument();
});

it("keeps the older conflicted export held and only presents the new source for exact accounting review", async () => {
  const original = state.fetch.getMockImplementation()!;
  state.fetch.mockImplementation(async (path: string, options?: unknown) => {
    if (path === "/api/quickbooks/queue") return [
      { id: "old-held", entityType: "invoice", localId: "same-invoice", action: "update", status: "failed", accountingReviewRequired: true, conflictReviewRequired: true, conflictReviewReady: false, retryPolicy: { mode: "held", available: false, message: "Review original record first." }, lastError: "The original invoice changed." },
      { id: "fresh-review", entityType: "invoice", localId: "same-invoice", action: "update", status: "pending_approval", accountingReviewRequired: true, conflictReviewRequired: true, conflictReviewReady: true },
    ];
    return original(path, options);
  });
  render(<QuickBooksSettings />);
  expect(await screen.findByText(/This older export is held/)).toBeVisible();
  expect(screen.getAllByText("Dedicated invoice accounting review")).toHaveLength(1);
  expect(screen.queryByRole("button", { name: /Retry corrected export|Reconcile original export|Retry when due/ })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Approve selected for real QuickBooks" })).not.toBeInTheDocument();
});

it("blocks new OAuth for a legacy stopped grant and offers only an available explicit retry", async () => {
  const original = state.fetch.getMockImplementation()!;
  state.fetch.mockImplementation(async (path: string, options?: unknown) => {
    if (path === "/api/quickbooks/status") return { configured: true, demoAvailable: false, connection: { connected: false, status: "disconnected", readinessStatus: "disconnected", revocationRetryAvailable: true } };
    if (path === "/api/quickbooks/disconnect") return { revocation: "not_requested", message: "No confirmed outcome is recorded." };
    return original(path, options);
  });
  render(<QuickBooksSettings />);
  const connect = await screen.findByRole("button", { name: "Connect a real company" }); expect(connect).toBeDisabled();
  const retry = screen.getByRole("button", { name: "Retry revocation" }); expect(retry).toBeEnabled(); fireEvent.click(retry);
  await waitFor(() => expect(state.fetch).toHaveBeenCalledWith("/api/quickbooks/disconnect", { method: "POST", body: JSON.stringify({ retryRevocation: true }), responseType: "json" }));
  expect(state.fetch.mock.calls.some(([path]) => path === "/api/quickbooks/connect")).toBe(false);
});

it("does not claim retry is available for an erased or unavailable stopped grant", async () => {
  const original = state.fetch.getMockImplementation()!;
  state.fetch.mockImplementation(async (path: string, options?: unknown) => path === "/api/quickbooks/status" ? { configured: true, demoAvailable: false, connection: { connected: false, status: "disconnected", readinessStatus: "disconnected", revocationRetryAvailable: false } } : original(path, options));
  render(<QuickBooksSettings />); expect(await screen.findByRole("button", { name: "Connect a real company" })).toBeDisabled(); expect(screen.getByRole("button", { name: "Retry revocation" })).toBeDisabled();
  expect(screen.getByText(/retained grant cannot currently be retried safely/)).toBeInTheDocument();
  expect(state.fetch.mock.calls.some(([path]) => path === "/api/quickbooks/disconnect")).toBe(false);
});

it("keeps sandbox accounting-review invoices out of generic approval", async () => {
  render(<QuickBooksSettings />);
  expect(await screen.findByText("Dedicated invoice accounting review")).toBeVisible();
  const selectable = screen.getAllByRole("checkbox");
  expect(selectable).toHaveLength(1);
  fireEvent.click(selectable[0]);
  fireEvent.click(screen.getByRole("button", { name: "Approve selected for real QuickBooks" }));
  await waitFor(() => expect(state.fetch).toHaveBeenCalledWith("/api/quickbooks/queue/approve", {
    method: "POST", body: JSON.stringify({ ids: ["plain-customer"] }), responseType: "json",
  }));
});

it("does not offer a review panel using a capability from a different environment", async () => {
  state.capabilityEnvironment = "production";
  render(<QuickBooksSettings />);
  expect(await screen.findByText(/requires accounting review in the connected QuickBooks company/)).toBeVisible();
  expect(screen.queryByText("Dedicated invoice accounting review")).not.toBeInTheDocument();
  expect(screen.getAllByRole("checkbox")).toHaveLength(1);
});

it("requires an explicit mapped sales category before approving an estimate", async () => {
  const original = state.fetch.getMockImplementation()!;
  state.fetch.mockImplementation(async (path: string, options?: unknown) => path === "/api/quickbooks/queue"
    ? [{ id: "estimate-approval", entityType: "estimate", localId: "proposal-1", action: "create", status: "pending_approval" }]
    : original(path, options));
  render(<QuickBooksSettings />);
  const category = await screen.findByRole("combobox", { name: "Estimate sales category for proposal-1" });
  fireEvent.click(screen.getByRole("checkbox"));
  const approve = screen.getByRole("button", { name: "Approve selected for real QuickBooks" });
  expect(approve).toBeDisabled();
  fireEvent.change(category, { target: { value: "Labor" } });
  expect(approve).toBeEnabled();
  fireEvent.click(approve);
  await waitFor(() => expect(state.fetch).toHaveBeenCalledWith("/api/quickbooks/queue/approve", {
    method: "POST", body: JSON.stringify({ ids: ["estimate-approval"], estimateCategories: { "estimate-approval": "Labor" } }), responseType: "json",
  }));
});

it("shows an unconfirmed Intuit revocation and offers only an explicit same-grant retry", async () => {
  const original = state.fetch.getMockImplementation()!;
  let stopped = false;
  state.fetch.mockImplementation(async (path: string, options?: unknown) => {
    if (path === "/api/quickbooks/disconnect") { stopped = true; return { revocation: "unknown", message: "Intuit did not confirm revocation." }; }
    if (path === "/api/quickbooks/status" && stopped) return { configured: true, demoAvailable: false, connection: { connected: false, status: "disconnected", readinessStatus: "revocation_unknown" } };
    return original(path, options);
  });
  render(<QuickBooksSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "Disconnect" }));
  expect(await screen.findByText(/Works has stopped using this connection/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Connect a real company" })).toBeDisabled();
  expect(state.toast).toHaveBeenCalledWith({ title: "Intuit revocation not confirmed", description: "Intuit did not confirm revocation." });
  fireEvent.click(screen.getByRole("button", { name: "Retry revocation" }));
  await waitFor(() => expect(state.fetch).toHaveBeenCalledWith("/api/quickbooks/disconnect", { method: "POST", body: JSON.stringify({ retryRevocation: true }), responseType: "json" }));
});

it("claims provider revocation only after an explicit confirmed response", async () => {
  const original = state.fetch.getMockImplementation()!;
  let stopped = false;
  state.fetch.mockImplementation(async (path: string, options?: unknown) => {
    if (path === "/api/quickbooks/disconnect") { stopped = true; return { revocation: "confirmed", message: "Intuit confirmed revocation." }; }
    if (path === "/api/quickbooks/status" && stopped) return { configured: true, demoAvailable: false, connection: { connected: false, status: "disconnected", readinessStatus: "revocation_confirmed" } };
    return original(path, options);
  });
  render(<QuickBooksSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "Disconnect" }));
  expect(await screen.findByText(/Existing accounting history has been preserved/)).toBeVisible();
  expect(state.toast).toHaveBeenCalledWith({ title: "QuickBooks access revoked", description: "Intuit confirmed revocation." });
  expect(screen.getByRole("button", { name: "Connect a real company" })).toBeEnabled();
  expect(screen.queryByRole("button", { name: "Retry revocation" })).not.toBeInTheDocument();
});

function reconciliationCandidates() {
  return [
    { ...unreviewed, entityType: "customer", localId: "job-new", localName: "MOCK — Catalyst Internal Test", matches: [{ id: "157", name: "MOCK — Catalyst Internal Test", confidence: "suggested" }] },
    { ...unreviewed, entityType: "customer", localId: "job-old", localName: "MOCK — Catalyst Internal Test", matches: [{ id: "157", name: "MOCK — Catalyst Internal Test", confidence: "suggested" }] },
    { ...unreviewed, entityType: "item", localId: "product-one", localName: "Catalog flooring", matches: [{ id: "19", name: "Existing inventory item", confidence: "exact" }] },
  ];
}
const unreviewed = { savedDecision: "unreviewed", expectedMappingVersion: "a".repeat(64), sourceFingerprint: "b".repeat(64), savedCompany: null };
const testCompany = { realmId: "111", environment: "sandbox", name: "Reconciled sandbox" };
const returnedDecision = (options: any, company = testCompany) => {
  const input = JSON.parse(options.body);
  const ignored = input.decision === "ignore";
  return { quickbooksId: ignored ? "ignored" : input.quickbooksId, reconciliation: { ...unreviewed, savedDecision: ignored ? "ignored" : "linked", expectedMappingVersion: "c".repeat(64), savedCompany: { realmId: company.realmId, environment: company.environment } } };
};
const mappingCalls = () => state.fetch.mock.calls.filter(([path]) => path.includes("/entity-mappings/"));
const reviewRequest = { expectedMappingVersion: unreviewed.expectedMappingVersion, sourceFingerprint: unreviewed.sourceFingerprint, requestKey: expect.stringMatching(/^[a-f0-9-]{36}$/) };
function mockReconciliation() {
  const original = state.fetch.getMockImplementation()!;
  state.fetch.mockImplementation(async (path: string, options?: unknown) => {
    if (path === "/api/quickbooks/reconcile") return { company: testCompany, connectionId: "connected-sandbox", candidates: reconciliationCandidates(), lists: { vendor: [], item: [], account: [] } };
    if (path.includes("/entity-mappings/")) return returnedDecision(options);
    return original(path, options);
  });
}

it("retains a saved Ignore after reimport and reveals choices only for a deliberate review", async () => {
  let ignored = false;
  const original = state.fetch.getMockImplementation()!;
  state.fetch.mockImplementation(async (path: string, options?: unknown) => {
    if (path === "/api/quickbooks/reconcile") return { company: testCompany, connectionId: "connected-sandbox", candidates: reconciliationCandidates().filter(row => row.entityType === "item").map(row => ({ ...row, ...(ignored ? { savedDecision: "ignored", expectedMappingVersion: "c".repeat(64), savedCompany: testCompany } : {}) })), lists: { vendor: [], item: [], account: [] } };
    if (path.includes("/entity-mappings/")) { ignored = true; return returnedDecision(options); }
    return original(path, options);
  });
  render(<QuickBooksSettings />);
  const importRecords = await screen.findByRole("button", { name: "Import & reconcile" });
  fireEvent.click(importRecords);
  const card = within(await screen.findByRole("group", { name: "Product mapping for Catalog flooring" }));
  await waitFor(() => expect(card.getByRole("button", { name: "Ignore" })).toBeEnabled());
  fireEvent.click(card.getByRole("button", { name: "Ignore" }));
  expect(await card.findByText("Saved: Ignored")).toBeVisible();
  expect(card.queryByRole("button", { name: /Link to/ })).not.toBeInTheDocument();
  await waitFor(() => expect(card.getByRole("button", { name: "Review ignored decision" })).toBeEnabled());
  fireEvent.click(card.getByRole("button", { name: "Review ignored decision" }));
  expect(card.getByRole("button", { name: /Link to Existing inventory item/ })).toBeEnabled();
  expect(mappingCalls()).toHaveLength(1);
  fireEvent.click(importRecords);
  const refreshed = within(await screen.findByRole("group", { name: "Product mapping for Catalog flooring" }));
  expect(refreshed.getByText("Saved: Ignored")).toBeVisible();
  expect(refreshed.queryByRole("button", { name: /Link to/ })).not.toBeInTheDocument();
  expect(mappingCalls()).toHaveLength(1);
  expect(state.fetch.mock.calls.some(([path]) => path === "/api/quickbooks/queue/approve")).toBe(false);
});

it("keeps an uncertain save visible and requires reading the retained decision before retrying", async () => {
  let stored = false;
  const original = state.fetch.getMockImplementation()!;
  state.fetch.mockImplementation(async (path: string, options?: unknown) => {
    if (path === "/api/quickbooks/reconcile") return { company: testCompany, connectionId: "connected-sandbox", candidates: reconciliationCandidates().filter(row => row.entityType === "item").map(row => ({ ...row, ...(stored ? { savedDecision: "ignored", expectedMappingVersion: "c".repeat(64), savedCompany: testCompany } : {}) })), lists: { vendor: [], item: [], account: [] } };
    if (path.includes("/entity-mappings/")) { stored = true; throw new Error("Reply interrupted"); }
    return original(path, options);
  });
  render(<QuickBooksSettings />);
  const importRecords = await screen.findByRole("button", { name: "Import & reconcile" });
  fireEvent.click(importRecords);
  const row = within(await screen.findByRole("group", { name: "Product mapping for Catalog flooring" }));
  await waitFor(() => expect(row.getByRole("button", { name: "Ignore" })).toBeEnabled());
  fireEvent.click(row.getByRole("button", { name: "Ignore" }));
  expect(await row.findByRole("alert")).toHaveTextContent(/Import & reconcile.*before trying again/);
  expect(row.getByRole("button", { name: "Ignore" })).toBeDisabled();
  await waitFor(() => expect(importRecords).toBeEnabled());
  fireEvent.click(importRecords);
  expect(await screen.findByText("Saved: Ignored")).toBeVisible();
  expect(mappingCalls()).toHaveLength(1);
});

it("keeps a foreign decision distinct and requires explicit replacement confirmation", async () => {
  const original = state.fetch.getMockImplementation()!;
  state.fetch.mockImplementation(async (path: string, options?: unknown) => {
    if (path === "/api/quickbooks/reconcile") return { company: testCompany, connectionId: "connected-sandbox", candidates: reconciliationCandidates().filter(row => row.entityType === "item").map(row => ({ ...row, savedDecision: "other_company", savedCompany: { realmId: "999", environment: "production" } })), lists: { vendor: [], item: [], account: [] } };
    if (path.includes("/entity-mappings/")) return returnedDecision(options);
    return original(path, options);
  });
  render(<QuickBooksSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "Import & reconcile" }));
  const row = within(await screen.findByRole("group", { name: "Product mapping for Catalog flooring" }));
  expect(row.getByText(/production company 999/)).toBeVisible();
  expect(row.getByRole("button", { name: "Ignore" })).toBeDisabled();
  const confirm = row.getByRole("checkbox", { name: /I reviewed the company/ });
  await waitFor(() => expect(confirm).toBeEnabled());
  fireEvent.click(confirm);
  expect(mappingCalls()).toHaveLength(0);
  fireEvent.click(row.getByRole("button", { name: "Ignore" }));
  await waitFor(() => expect(mappingCalls()).toHaveLength(1));
  expect(JSON.parse(mappingCalls()[0][1].body)).toMatchObject({ decision: "ignore", confirmCompanyReplacement: true, ...reviewRequest });
});

it("explains an overlong item ID and retains leading zeroes in the reviewed request", async () => {
  mockReconciliation();
  render(<QuickBooksSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "Import & reconcile" }));
  const row = within(await screen.findByRole("group", { name: "Product mapping for Catalog flooring" }));
  await waitFor(() => expect(row.getByRole("button", { name: "Link by item ID" })).toBeEnabled());
  fireEvent.click(row.getByRole("button", { name: "Link by item ID" }));
  const field = row.getByRole("textbox", { name: "Item ID for Catalog flooring" });
  const confirm = row.getByRole("button", { name: "Confirm item link" });
  fireEvent.change(field, { target: { value: "1".repeat(31) } });
  expect(field).toHaveAccessibleDescription(/1 to 30 digits/);
  expect(confirm).toBeDisabled();
  fireEvent.change(field, { target: { value: "00019" } });
  fireEvent.click(confirm);
  await waitFor(() => expect(mappingCalls()).toHaveLength(1));
  expect(JSON.parse(mappingCalls()[0][1].body)).toMatchObject({ decision: "link", quickbooksId: "00019", ...reviewRequest });
});

it("identifies equal-name customer cards by exact job ID rather than either list order", async () => {
  mockReconciliation();
  // Deliberately reverse the ordinary job lookup order from the candidate order.
  state.jobRefetch.mockResolvedValue({ isError: false, data: [
    { id: "job-old", jobNumber: "J-1014", customerName: "MOCK — Catalyst Internal Test" },
    { id: "job-new", jobNumber: "J-1019", customerName: "MOCK — Catalyst Internal Test" },
  ] });
  render(<QuickBooksSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "Import & reconcile" }));
  const current = await screen.findByRole("group", { name: "Customer mapping for J-1019" });
  expect(within(current).getByText("J-1019 ·")).toBeVisible();
  expect(screen.getByRole("group", { name: "Customer mapping for J-1014" })).toBeVisible();
  const details = within(current).getByRole("link", { name: "Open J-1019 in a new tab" });
  expect(details).toHaveAttribute("href", "/jobs/job-new");
  expect(details).toHaveAttribute("target", "_blank");
  expect(details).toHaveAttribute("rel", "noopener noreferrer");
  expect(state.fetch.mock.calls.filter(([path]) => path.includes("/entity-mappings/") || path === "/api/quickbooks/queue/approve")).toEqual([]);
  fireEvent.click(within(current).getByRole("button", { name: "Link to MOCK — Catalyst Internal Test · suggested" }));
  await waitFor(() => expect(mappingCalls()).toHaveLength(1));
  expect(mappingCalls()[0][0]).toBe("/api/quickbooks/entity-mappings/customer/job-new");
  expect(JSON.parse(mappingCalls()[0][1].body)).toEqual({ decision: "link", quickbooksId: "157", connectionId: "connected-sandbox", expectedQuickBooksName: "MOCK — Catalyst Internal Test", ...reviewRequest });
  expect(screen.getByRole("group", { name: "Customer mapping for J-1014" })).toBeVisible();
  expect(state.fetch.mock.calls.some(([path]) => path === "/api/quickbooks/queue/approve")).toBe(false);
});

it("refuses ambiguous customer actions when fresh job identity loading fails, while preserving product reconciliation", async () => {
  mockReconciliation();
  state.jobRefetch.mockResolvedValue({ isError: true, data: [{ id: "job-new", jobNumber: "STALE-JOB", customerName: "MOCK — Catalyst Internal Test" }] });
  render(<QuickBooksSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "Import & reconcile" }));
  const unverified = await screen.findAllByRole("group", { name: "Customer mapping for unverified job" });
  for (const card of unverified) {
    expect(within(card).getByText(/exact job identity could not be verified/)).toBeVisible();
    expect(within(card).getByRole("button", { name: /Link to/ })).toBeDisabled();
    expect(within(card).getByRole("button", { name: "Ignore" })).toBeDisabled();
    expect(within(card).queryByRole("link")).toBeNull();
  }
  expect(screen.queryByText("STALE-JOB")).toBeNull();
  expect(within(screen.getByRole("group", { name: "Product mapping for Catalog flooring" })).getByRole("button", { name: /Link to Existing inventory item/ })).toBeEnabled();
  expect(state.fetch.mock.calls.some(([path]) => path.includes("/entity-mappings/"))).toBe(false);
});

it("keeps the exact job details available but blocks linking a changed customer identity until a fresh review", async () => {
  mockReconciliation();
  state.jobRefetch.mockResolvedValue({ isError: false, data: [{ id: "job-new", jobNumber: "J-1019", customerName: "Changed customer" }] });
  render(<QuickBooksSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "Import & reconcile" }));
  const current = await screen.findByRole("group", { name: "Customer mapping for J-1019" });
  expect(within(current).getByText(/customer changed after reconciliation/)).toBeVisible();
  expect(within(current).getByRole("link", { name: "Open J-1019 in a new tab" })).toHaveAttribute("href", "/jobs/job-new");
  expect(within(current).getByRole("button", { name: /Link to/ })).toBeDisabled();
  expect(state.fetch.mock.calls.some(([path]) => path.includes("/entity-mappings/"))).toBe(false);
});

function mockExistingCustomerChoices(company = { realmId: "111", environment: "sandbox", name: "Reconciled sandbox" }, connectionChanges = false) {
  const original = state.fetch.getMockImplementation()!;
  let reconciled = false;
  state.fetch.mockImplementation(async (path: string, options?: unknown) => {
    if (path === "/api/quickbooks/status" && connectionChanges && reconciled) return {
      configured: true, demoAvailable: false,
      connection: { connected: true, status: "connected", realmId: company.realmId, companyName: "Old status label",
        environment: company.environment, readinessStatus: "ready" },
    };
    if (path.includes("/entity-mappings/")) return returnedDecision(options, company);
    if (path !== "/api/quickbooks/reconcile") return original(path, options);
    reconciled = true;
    return {
      company,
      connectionId: "connected-sandbox",
      candidates: [
        { ...unreviewed, entityType: "customer", localId: "job-new", localName: "Imported customer", customerId: "50505c52-0bb6-4d79-807c-8d01c55b5196", matches: [] },
        { ...unreviewed, savedDecision: "linked", entityType: "customer", localId: "job-existing", localName: "Imported customer", customerId: null, hasExistingLink: true, matches: [] },
      ],
      lists: {
        vendor: [], item: [], account: [],
        customer: [
          { Id: "65", DisplayName: "Existing sandbox customer", Active: true },
          { Id: "75", DisplayName: "Existing sandbox customer", Active: true },
          { Id: "90", DisplayName: "Inactive sandbox customer", Active: false },
          { Id: "../other", DisplayName: "Invalid identity", Active: true },
        ],
      },
    };
  });
  state.jobRefetch.mockResolvedValue({ isError: false, data: [
    { id: "job-existing", jobNumber: "J-1019", customerName: "Imported customer" },
    { id: "job-new", jobNumber: "J-1020", customerName: "Imported customer" },
  ] });
}

it("links only a deliberately selected active QuickBooks customer to the exact imported job", async () => {
  mockExistingCustomerChoices();
  render(<QuickBooksSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "Import & reconcile" }));
  const card = within(await screen.findByRole("group", { name: "Customer mapping for J-1020" }));
  const linked = within(screen.getByRole("group", { name: "Customer mapping for J-1019" }));
  expect(linked.queryByRole("button", { name: "Choose existing QuickBooks customer" })).not.toBeInTheDocument();
  const choose = card.getByRole("button", { name: "Choose existing QuickBooks customer" });
  await waitFor(() => expect(choose).toBeEnabled());
  fireEvent.click(choose);
  const picker = card.getByRole("combobox", { name: "QuickBooks customer for J-1020" });
  const link = card.getByRole("button", { name: "Link selected customer" });
  expect(link).toBeDisabled();
  expect(within(picker).getByRole("option", { name: "Existing sandbox customer · ID 65" })).toBeInTheDocument();
  expect(within(picker).getByRole("option", { name: "Existing sandbox customer · ID 75" })).toBeInTheDocument();
  expect(within(picker).queryByRole("option", { name: /inactive|invalid/i })).not.toBeInTheDocument();

  fireEvent.change(card.getByRole("searchbox", { name: "Find QuickBooks customer for J-1020" }), { target: { value: "65" } });
  expect(within(picker).queryByRole("option", { name: /ID 75/ })).not.toBeInTheDocument();
  fireEvent.change(picker, { target: { value: "65" } });
  expect(card.getByText("Link J-1020 to Existing sandbox customer (ID 65) in Reconciled sandbox.")).toBeVisible();
  expect(state.fetch.mock.calls.some(([path]) => path.includes("/entity-mappings/"))).toBe(false);
  fireEvent.click(link);
  await waitFor(() => expect(mappingCalls()).toHaveLength(1));
  expect(mappingCalls()[0][0]).toBe("/api/quickbooks/entity-mappings/customer/job-new");
  expect(JSON.parse(mappingCalls()[0][1].body)).toEqual({
        decision: "link", quickbooksId: "65", connectionId: "connected-sandbox",
        expectedCustomerName: "Imported customer", expectedCustomerId: "50505c52-0bb6-4d79-807c-8d01c55b5196",
        expectedQuickBooksName: "Existing sandbox customer", manualCustomerLink: true,
        ...reviewRequest,
  });
  expect(await card.findByText("Saved: Linked")).toBeVisible();
  expect(state.fetch.mock.calls.some(([path]) => path === "/api/quickbooks/queue/approve")).toBe(false);
});

it("clears the unconfirmed customer choice when the owner imports fresh reconciliation results", async () => {
  mockExistingCustomerChoices();
  render(<QuickBooksSettings />);
  const reconcile = await screen.findByRole("button", { name: "Import & reconcile" });
  fireEvent.click(reconcile);
  const card = within(await screen.findByRole("group", { name: "Customer mapping for J-1020" }));
  const choose = card.getByRole("button", { name: "Choose existing QuickBooks customer" });
  await waitFor(() => expect(choose).toBeEnabled());
  fireEvent.click(choose);
  fireEvent.change(card.getByRole("combobox", { name: "QuickBooks customer for J-1020" }), { target: { value: "75" } });
  expect(card.getByRole("button", { name: "Link selected customer" })).toBeEnabled();

  fireEvent.click(reconcile);
  const refreshed = within(await screen.findByRole("group", { name: "Customer mapping for J-1020" }));
  expect(refreshed.queryByRole("button", { name: "Link selected customer" })).not.toBeInTheDocument();
  const chooseAgain = refreshed.getByRole("button", { name: "Choose existing QuickBooks customer" });
  await waitFor(() => expect(chooseAgain).toBeEnabled());
  fireEvent.click(chooseAgain);
  expect(refreshed.getByRole("combobox", { name: "QuickBooks customer for J-1020" })).toHaveValue("");
  expect(refreshed.getByRole("button", { name: "Link selected customer" })).toBeDisabled();
  expect(state.fetch.mock.calls.some(([path]) => path.includes("/entity-mappings/"))).toBe(false);
});

it("requires a fresh reconciliation if the response was loaded from a different realm than the displayed connection", async () => {
  mockExistingCustomerChoices({ realmId: "222", environment: "sandbox", name: "New reconciled company" }, true);
  render(<QuickBooksSettings />);

  const reconcile = await screen.findByRole("button", { name: "Import & reconcile" });
  fireEvent.click(reconcile);
  const first = within(await screen.findByRole("group", { name: "Customer mapping for J-1020" }));
  expect(first.queryByRole("button", { name: "Choose existing QuickBooks customer" })).not.toBeInTheDocument();
  expect(screen.getByText(/connected QuickBooks company could not be confirmed/)).toBeVisible();
  await screen.findByText("Old status label");
  expect(first.queryByRole("button", { name: "Choose existing QuickBooks customer" })).not.toBeInTheDocument();

  fireEvent.click(reconcile);
  const second = within(await screen.findByRole("group", { name: "Customer mapping for J-1020" }));
  const choose = second.getByRole("button", { name: "Choose existing QuickBooks customer" });
  await waitFor(() => expect(choose).toBeEnabled());
  fireEvent.click(choose);
  fireEvent.change(second.getByRole("combobox", { name: "QuickBooks customer for J-1020" }), { target: { value: "65" } });
  expect(second.getByText("Link J-1020 to Existing sandbox customer (ID 65) in New reconciled company.")).toBeVisible();
  expect(state.fetch.mock.calls.some(([path]) => path.includes("/entity-mappings/"))).toBe(false);
});
