import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QuickBooksSettings } from "./QuickBooksSettings";

const state = vi.hoisted(() => ({
  fetch: vi.fn(), toast: vi.fn(), environment: "sandbox", capabilityEnvironment: "sandbox", jobRefetch: vi.fn(), policyMode: "qbo_quantities",
}));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: { id: "owner", role: "owner", actualRole: "owner", previewRole: null } }) }));
vi.mock("@workspace/api-client-react", () => ({ customFetch: state.fetch }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: state.toast }) }));
vi.mock("@/lib/operations", () => ({ useOperation: (path: string) => path === "/jobs" ? { data: [], refetch: state.jobRefetch } : ({ data: {
  enabled: true, realmId: "111", environment: state.capabilityEnvironment,
} }) }));
vi.mock("./InvoiceServiceMappings", () => ({ InvoiceServiceMappings: () => null }));
vi.mock("./VendorBillSandbox", () => ({ VendorBillSandbox: () => null, ProductionVendorBills: () => null }));
vi.mock("./SandboxStockItems", () => ({ EnabledSandboxStockItems: () => <p>Enabled sandbox stock creator</p>, ProductionStockItems: () => <p>Enabled production stock creator</p> }));
vi.mock("./QuickBooksStockReconciliation", () => ({ QuickBooksStockReconciliation: () => <p>QuickBooks stock comparison panel</p> }));
vi.mock("./QuickBooksInvoiceReview", () => ({ QuickBooksInvoiceReview: () => <p>Dedicated invoice accounting review</p> }));

beforeEach(() => {
  state.environment = "sandbox";
  state.capabilityEnvironment = "sandbox";
  state.policyMode = "qbo_quantities";
  state.jobRefetch.mockResolvedValue({ data: [], isError: false });
  state.fetch.mockImplementation(async (path: string) => {
    if (path === "/api/quickbooks/status") return {
      configured: true, demoAvailable: false,
      connection: { connected: true, status: "connected", realmId: "111", companyName: "Internal sandbox",
        environment: state.environment, readinessStatus: "ready" },
    };
    if (path === "/api/quickbooks/quantity-policy") return {
      connectionId: "connected-sandbox", realmId: "111", environment: state.environment, mode: state.policyMode, revision: 1, reviewedAt: "2026-12-14T12:00:00Z",
      mappings: [], inventoryMappings: 0, unverifiedMappings: 0,
    };
    if (path.startsWith("/api/quickbooks/queue/page?")) {
      const items = await state.fetch("/api/quickbooks/queue");
      return { items, total:items.length,filteredTotal:items.length,viewTotal:items.length,statusCounts:Object.fromEntries([...new Set(items.map((item:any)=>item.status))].map(status=>[status,items.filter((item:any)=>item.status===status).length])),entityCounts:{customer:1,invoice:1,estimate:1},pageSize:50,nextCursor:null,hasMore:false,readAt:"2026-12-11T12:00:00Z" };
    }
    if (path === "/api/quickbooks/queue") return [
      { id: "taxed-invoice", entityType: "invoice", localId: "invoice", action: "create", status: "pending_approval", accountingReviewRequired: true },
      { id: "plain-customer", entityType: "customer", localId: "job", action: "create", status: "pending_approval", accountingReviewRequired: false },
    ];
    return [];
  });
});
afterEach(() => { cleanup(); vi.resetAllMocks(); });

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
  fireEvent.click(screen.getByRole("button", { name: "Approve selected records" }));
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
  const approve = screen.getByRole("button", { name: "Approve selected records" });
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

const reviewedCandidate = (candidate: any) => ({ savedDecision: "unreviewed", expectedMappingVersion: "a".repeat(64), sourceFingerprint: "b".repeat(64), savedCompany: null, ...candidate });
function reconciliationCandidates() {
  return [
    { entityType: "customer", localId: "job-new", localName: "MOCK — Catalyst Internal Test", matches: [{ id: "157", name: "MOCK — Catalyst Internal Test", confidence: "suggested" }] },
    { entityType: "customer", localId: "job-old", localName: "MOCK — Catalyst Internal Test", matches: [{ id: "157", name: "MOCK — Catalyst Internal Test", confidence: "suggested" }] },
    { entityType: "item", localId: "product-one", localName: "Catalog flooring", matches: [{ id: "19", name: "Existing inventory item", confidence: "exact" }] },
  ].map(reviewedCandidate);
}
function mockReconciliation() {
  const original = state.fetch.getMockImplementation()!;
  state.fetch.mockImplementation(async (path: string, options?: unknown) => path === "/api/quickbooks/reconcile"
    ? { connectionId: "connected-sandbox", realmId: "111", environment: state.environment, candidates: reconciliationCandidates(), lists: { vendor: [], item: [], account: [] } }
    : original(path, options));
}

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
  await waitFor(() => {
    const write = state.fetch.mock.calls.find(([path]) => path === "/api/quickbooks/entity-mappings/customer/job-new");
    expect(write).toBeDefined();
    expect(JSON.parse(write![1].body)).toMatchObject({ decision: "link", quickbooksId: "157", connectionId: "connected-sandbox", expectedMappingVersion: "a".repeat(64), sourceFingerprint: "b".repeat(64), requestKey: expect.stringMatching(/^[a-f0-9-]{36}$/) });
  });  expect(screen.getByRole("group", { name: "Customer mapping for J-1014" })).toBeVisible();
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

it("keeps QuickBooks stock tools hidden for saved Off while preserving product and customer reconciliation", async () => {
  state.policyMode = "works_only";
  mockReconciliation();
  render(<QuickBooksSettings />);
  expect(await screen.findByText(/Saved Off: Works physical stock remains active/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Import & reconcile" }));
  expect(await screen.findByRole("group", { name: "Product mapping for Catalog flooring" })).toBeVisible();
  expect(screen.queryByText("QuickBooks stock comparison panel")).not.toBeInTheDocument();
  expect(screen.queryByText("Enabled sandbox stock creator")).not.toBeInTheDocument();
  expect(screen.queryByText("Enabled production stock creator")).not.toBeInTheDocument();
  expect(state.fetch.mock.calls.some(([path, options]) => path === "/api/quickbooks/quantity-policy" && options?.method === "PUT")).toBe(false);
});

it("holds inventory tools for an unreviewed choice and a failed company-policy read", async () => {
  state.policyMode = "unreviewed";
  const view = render(<QuickBooksSettings />);
  expect(await screen.findByText(/Off is a draft suggestion/)).toBeVisible();
  expect(screen.queryByText("QuickBooks stock comparison panel")).not.toBeInTheDocument();
  view.unmount();
  const original = state.fetch.getMockImplementation()!;
  state.fetch.mockImplementation(async (path: string, options?: unknown) => {
    if (path === "/api/quickbooks/quantity-policy") throw new Error("Policy could not be loaded");
    return original(path, options);
  });
  render(<QuickBooksSettings />);
  expect(await screen.findByText("Policy could not be loaded")).toBeVisible();
  expect(screen.queryByText("QuickBooks stock comparison panel")).not.toBeInTheDocument();
});

it("preserves enabled On stock tools and explains actual imported item types on suggested and manual links", async () => {
  const original = state.fetch.getMockImplementation()!;
  state.fetch.mockImplementation(async (path: string, options?: unknown) => path === "/api/quickbooks/reconcile" ? {
    connectionId: "connected-sandbox", realmId: "111", environment: state.environment, candidates: [{ ...reviewedCandidate({}), entityType: "item", localId: "product-one", localName: "Catalog flooring", matches: [
      { id: "19", name: "Existing inventory item", confidence: "exact" },
      { id: "20", name: "Accounting product", confidence: "suggested" },
    ] }], lists: { vendor: [], account: [], item: [
      { Id: "19", Name: "Existing inventory item", Type: "Inventory", Active: true },
      { Id: "20", Name: "Accounting product", Type: "NonInventory", Active: true },
      { Id: "21", Name: "Accounting service", Type: "Service", Active: true },
    ] },
  } : original(path, options));
  render(<QuickBooksSettings />);
  expect(await screen.findByText("QuickBooks stock comparison panel")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Import & reconcile" }));
  expect(await screen.findByRole("button", { name: /Link to Existing inventory item · exact · Inventory · Tracks quantities in QuickBooks/ })).toBeVisible();
  expect(screen.getByRole("button", { name: /Link to Accounting product · suggested · Non-inventory · Not tracked in QuickBooks/ })).toBeVisible();
  expect(await screen.findByText("Enabled sandbox stock creator")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Link by item ID" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Item ID for Catalog flooring" }), { target: { value: "21" } });
  expect(screen.getByText("Service · Not tracked in QuickBooks")).toBeVisible();
  expect(screen.getByRole("button", { name: "Confirm item link" })).toBeEnabled();
  fireEvent.change(screen.getByRole("textbox", { name: "Item ID for Catalog flooring" }), { target: { value: "999" } });
  expect(screen.getByText(/Quantity effect unverified.*absent from the imported catalog/)).toBeVisible();
});

function mockSavedDecision(initial = "unreviewed", loseReply = false) {
  const original = state.fetch.getMockImplementation()!;
  let decision = initial;
  state.jobRefetch.mockResolvedValue({ isError: false, data: [{ id: "job-new", jobNumber: "J-1019", customerName: "MOCK — Catalyst Internal Test" }] });
  state.fetch.mockImplementation(async (path: string, options?: any) => {
    const candidate = reviewedCandidate({ ...reconciliationCandidates()[0], savedDecision: decision, expectedMappingVersion: decision === "ignored" ? "c".repeat(64) : "a".repeat(64) });
    if (path === "/api/quickbooks/reconcile") return { connectionId: "connected-sandbox", realmId: "111", environment: state.environment, candidates: [candidate], lists: { vendor: [], item: [], account: [] } };
    if (path === "/api/quickbooks/entity-mappings/customer/job-new") {
      decision = JSON.parse(options.body).decision === "ignore" ? "ignored" : "linked";
      if (loseReply) throw new Error("Decision reply was lost");
      return { reconciliation: { ...candidate, savedDecision: decision, expectedMappingVersion: "c".repeat(64) } };
    }
    return original(path, options);
  });
}

it("QBO03 retains a visible saved Ignore through reimport and a full settings remount", async () => {
  mockSavedDecision("ignored");
  const view = render(<QuickBooksSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "Import & reconcile" }));
  const card = await screen.findByRole("group", { name: "Customer mapping for J-1019" });
  expect(within(card).getByText("Saved: Ignored")).toBeVisible();
  expect(within(card).queryByRole("button", { name: /Link to/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Import & reconcile" }));
  expect(await screen.findByText("Saved: Ignored")).toBeVisible();
  view.unmount(); render(<QuickBooksSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "Import & reconcile" }));
  expect(await screen.findByText("Saved: Ignored")).toBeVisible();
  expect(state.fetch.mock.calls.some(([path]) => path.includes("/entity-mappings/"))).toBe(false);
});

it("QBO03 keeps the confirmed Ignore card and sends the exact reviewed source/mapping versions once", async () => {
  mockSavedDecision(); render(<QuickBooksSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "Import & reconcile" }));
  const card = await screen.findByRole("group", { name: "Customer mapping for J-1019" });
  fireEvent.click(within(card).getByRole("button", { name: "Ignore" }));
  expect(await screen.findByText("Saved: Ignored")).toBeVisible();
  const writes = state.fetch.mock.calls.filter(([path]) => path.includes("/entity-mappings/"));
  expect(writes).toHaveLength(1);
  expect(JSON.parse(writes[0][1].body)).toMatchObject({ decision: "ignore", connectionId: "connected-sandbox", expectedMappingVersion: "a".repeat(64), sourceFingerprint: "b".repeat(64), requestKey: expect.stringMatching(/^[a-f0-9-]{36}$/) });
  fireEvent.click(screen.getByRole("button", { name: "Review ignored decision" }));
  expect(screen.getByRole("button", { name: /Link to/ })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Keep ignored" }));
  expect(screen.queryByRole("button", { name: /Link to/ })).toBeNull();
  expect(state.fetch.mock.calls.filter(([path]) => path.includes("/entity-mappings/"))).toHaveLength(1);
});

it("QBO03 holds an unconfirmed reply until reimport reveals the durable decision without another PUT", async () => {
  mockSavedDecision("unreviewed", true); render(<QuickBooksSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "Import & reconcile" }));
  fireEvent.click(await screen.findByRole("button", { name: "Ignore" }));
  expect(await screen.findByText(/Decision not confirmed.*Import & reconcile/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Ignore" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Import & reconcile" }));
  expect(await screen.findByText("Saved: Ignored")).toBeVisible();
  expect(screen.queryByText(/Decision not confirmed/)).toBeNull();
  expect(state.fetch.mock.calls.filter(([path]) => path.includes("/entity-mappings/"))).toHaveLength(1);
  expect(state.fetch.mock.calls.some(([path]) => path === "/api/quickbooks/queue/approve")).toBe(false);
});

it("QBO03 requires explicit company replacement and never treats a foreign Ignore as current", async () => {
  mockSavedDecision("other_company");
  const original = state.fetch.getMockImplementation()!;
  state.fetch.mockImplementation(async (path: string, options?: any) => {
    const result = await original(path, options);
    return path !== "/api/quickbooks/reconcile" ? result : { ...result, candidates: result.candidates.map((row: any) => ({ ...row, savedCompany: { realmId: "999", environment: "sandbox" } })) };
  });
  render(<QuickBooksSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "Import & reconcile" }));
  expect(await screen.findByText(/saved decision belongs to sandbox company 999/)).toBeVisible();
  expect(screen.queryByText("Saved: Ignored")).toBeNull();
  expect(screen.getByRole("button", { name: "Ignore" })).toBeDisabled();
  fireEvent.click(screen.getByRole("checkbox", { name: /intend to replace this record/ }));
  fireEvent.click(screen.getByRole("button", { name: "Ignore" }));
  expect(await screen.findByText("Saved: Ignored")).toBeVisible();
  const write = state.fetch.mock.calls.find(([path]) => path.includes("/entity-mappings/"));
  expect(JSON.parse(write![1].body).confirmCompanyReplacement).toBe(true);
});

it("QBO03 disables stale company decisions when a separate status refresh changes the environment", async () => {
  mockSavedDecision(); render(<QuickBooksSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "Import & reconcile" }));
  const ignore = await screen.findByRole("button", { name: "Ignore" });
  state.environment = "production";
  fireEvent.click(ignore);
  expect(await screen.findByText(/QuickBooks company changed.*Import & reconcile/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Review ignored decision" })).toBeDisabled();
  expect(state.fetch.mock.calls.filter(([path]) => path.includes("/entity-mappings/"))).toHaveLength(1);
});
