import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QuickBooksCustomerSettlements } from "./QuickBooksCustomerSettlements";
const f = vi.hoisted(() => ({ fetch: vi.fn(), user: null as any, list: null as any, detail: null as any, saves: [] as any[], previews: [] as any[], saveFailure: null as Error | null }));
vi.mock("@workspace/api-client-react", () => ({ customFetch: f.fetch }));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: f.user }) }));
const endpoint = "/api/quickbooks/customer-settlements", id = "fa8fb38c-7093-4456-800c-841c1ca2d66b", invoice = "3f7a4efe-17ea-4695-aed0-97e5b4d55663", connection = "669c15cd-25a3-46b7-a82f-bc48653ced7e";
const notice = "This is a local reviewed association, not a native QuickBooks invoice link. It does not issue money or prove bank clearance.";
beforeEach(() => {
  f.user = { id: "owner", role: "owner", actualRole: "owner", previewRole: null }; f.saves = []; f.previews = []; f.saveFailure = null;
  const row = { id, realmId: "777", environment: "sandbox", entityType: "RefundReceipt", providerId: "9001", revision: 1, version: { id: "version-a", fingerprint: "a".repeat(64), syncToken: "0", customerId: "9101", currency: "USD", totalCents: 5000, status: "recorded", reference: "RF50", transactionDate: "2026-12-15", observedAt: "2026-12-15T12:00:00Z" }, allocatedCents: 0, unallocatedCents: 5000, reviewRequired: false, notice };
  f.list = { connection: { id: connection, realmId: "777", environment: "sandbox", connected: true }, rows: [row], hasMore: false, coverageSince: null };
  f.detail = { ...row, versions: [{ id: "version-a", status: "recorded", syncToken: "0", observedAt: "2026-12-15" }], reviews: [], invoiceChoicesHasMore: false, versionsHasMore: false, invoiceChoices: [{ id: invoice, invoiceNumber: "INV-FIN03", jobNumber: "J-RF", customerName: "Fictional customer", balanceAmount: 1590 }] };
  f.fetch.mockReset().mockImplementation(async (url: string, options: any = {}) => {
    if (url.startsWith(endpoint + "?")) return structuredClone(f.list);
    if (url === `${endpoint}/${id}` || url.startsWith(`${endpoint}/${id}?`)) return structuredClone(f.detail);
    if (url === `${endpoint}/import-source`) return structuredClone(f.list.rows[0]);
    if (url === `${endpoint}/${id}/review-preview`) { const input = JSON.parse(options.body); f.previews.push(input); return { ...input, fingerprint: "b".repeat(64), sourceId: id, sourceVersionId: "version-a", sourceRevision: 1, invoiceEditVersion: "c".repeat(64), invoiceNumber: "INV-FIN03", sourceBalanceCents: 159000, invoiceTotalCents: 319000, depositCents: 100000, cashReceivedCents: 50000, invoiceGrossCashCents: 150000, creditedCents: 10000, previousRefundCents: 0, nextRefundCents: input.amountCents, notice, source: structuredClone(f.list.rows[0]) }; }
    if (url === `${endpoint}/${id}/reviews`) { const input = JSON.parse(options.body); f.saves.push(input); if (f.saveFailure) { const failure = f.saveFailure; f.saveFailure = null; throw failure; } f.detail.allocatedCents = input.amountCents; f.detail.unallocatedCents = 5000 - input.amountCents; return { ...input, id: "review-a", sourceId: id, sourceVersionId: "version-a", sourceRevision: 2, reviewedBy: "owner", reviewedAt: "2026-12-15", replayed: f.saves.length > 1, currentlyEffective: true, notice }; }
    if (url === `/api/invoices/${invoice}/settlement-history`) return { invoiceId: invoice, paymentHistory: [{ id: "cash-credit", observedAt: "2026-12-15", settlements: [{ id: "8802", kind: "cash", amountCents: 50000, currency: "USD", reference: "CASH500" }, { id: "8810", kind: "credit", amountCents: 10000, currency: "USD", reference: "CREDIT100" }] }], refundReviews: [], hasMore: false, notice };
    throw Error("Unexpected local component request " + url);
  });
});
afterEach(() => cleanup());
const mount = () => render(<QuickBooksCustomerSettlements realmId="777" environment="sandbox" />);
async function selectSource() { fireEvent.click(await screen.findByRole("button", { name: /Refund receipt 9001/ })); await screen.findByLabelText("Invoice to review"); }
async function prepare() { fireEvent.change(screen.getByLabelText("Invoice to review"), { target: { value: invoice } }); fireEvent.change(screen.getByLabelText("Refund amount to associate"), { target: { value: "50.00" } }); fireEvent.change(screen.getByLabelText("Reviewed basis and reason"), { target: { value: "Reviewed the fictional refund and invoice worksheet" } }); fireEvent.click(screen.getByRole("button", { name: "Preview local association" })); return screen.findByLabelText("Reviewed refund worksheet"); }
it.each([null, { id: "sales", role: "sales", actualRole: "sales" }, { id: "ops", role: "operations", actualRole: "operations" }, { id: "installer", role: "installer", actualRole: "installer" }, { id: "owner", role: "sales", actualRole: "owner", previewRole: "sales" }, { id: "unverified", role: "owner" }])("does not fetch or show private financial sources without actual effective Owner: %j", async user => { f.user = user; const result = mount(); await Promise.resolve(); expect(result.container).toBeEmptyDOMElement(); expect(f.fetch).not.toHaveBeenCalled(); });
it("leaves imported refunds unallocated and requires a reviewed preview plus explicit acknowledgement", async () => {
  mount(); await selectSource(); expect(screen.getByLabelText("Invoice to review")).toHaveValue(""); expect(f.previews).toHaveLength(0); expect(f.saves).toHaveLength(0);
  const worksheet = await prepare(); const cell = (label: string) => within(worksheet).getByText(label).nextElementSibling;
  expect(cell("Deposit recorded once")).toHaveTextContent("$1,000.00"); expect(cell("Cash payments recorded")).toHaveTextContent("$500.00"); expect(cell("Gross cash including deposit")).toHaveTextContent("$1,500.00"); expect(cell("Credits applied separately")).toHaveTextContent("$100.00"); expect(cell("Refunds after this local decision")).toHaveTextContent("$50.00"); expect(cell("Net cash after recorded refunds")).toHaveTextContent("$1,450.00"); expect(cell("Amount due from QuickBooks")).toHaveTextContent("$1,590.00");
  expect(screen.getByRole("button", { name: "Save reviewed local association" })).toBeDisabled(); fireEvent.click(screen.getByRole("checkbox", { name: /I reviewed this exact source/ })); fireEvent.click(screen.getByRole("button", { name: "Save reviewed local association" }));
  await screen.findByText(/Saved local refund review/); expect(f.saves).toHaveLength(1); expect(f.saves[0]).toMatchObject({ connectionId: connection, invoiceId: invoice, amountCents: 5000, decision: "associate", fingerprint: "b".repeat(64) });
});
it("keeps an uncertain save frozen and checks the identical original request instead of rebinding it", async () => {
  mount(); await selectSource(); await prepare(); f.saveFailure = new TypeError("Connection ended after the save"); fireEvent.click(screen.getByRole("checkbox", { name: /I reviewed this exact source/ })); fireEvent.click(screen.getByRole("button", { name: "Save reviewed local association" }));
  await screen.findByRole("button", { name: "Check this saved request" }); await waitFor(() => expect(screen.getByLabelText("Refund amount to associate")).toBeDisabled()); expect(screen.getByRole("button", { name: "Read this source" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Check this saved request" })); await screen.findByText(/Saved local refund review/); expect(f.saves).toHaveLength(2); expect(f.saves[1]).toEqual(f.saves[0]);
});
it("retains a rejected stale draft and requires a new explicit preview", async () => {
  mount(); await selectSource(); await prepare(); f.saveFailure = Object.assign(new Error("The source changed. Refresh this review."), { name: "ApiError", status: 409 }); fireEvent.click(screen.getByRole("checkbox", { name: /I reviewed this exact source/ })); fireEvent.click(screen.getByRole("button", { name: "Save reviewed local association" })); await screen.findByRole("alert");
  expect(screen.getByLabelText("Refund amount to associate")).toHaveValue("50.00"); expect(screen.getByLabelText("Reviewed basis and reason")).toHaveValue("Reviewed the fictional refund and invoice worksheet"); expect(screen.queryByRole("button", { name: "Save reviewed local association" })).not.toBeInTheDocument();
  const first = f.previews[0].requestKey; fireEvent.click(screen.getByRole("button", { name: "Preview local association" })); await screen.findByLabelText("Reviewed refund worksheet"); expect(f.previews[1].requestKey).not.toBe(first);
});
it("invalidates the preview when the user edits the amount or when a connection is replaced", async () => {
  mount(); await selectSource(); await prepare(); fireEvent.change(screen.getByLabelText("Refund amount to associate"), { target: { value: "40.00" } }); expect(screen.queryByLabelText("Reviewed refund worksheet")).not.toBeInTheDocument(); await prepare();
  f.list.connection.id = "b78d7167-e18f-424d-a7a4-03483d209e15"; fireEvent.click(screen.getByRole("button", { name: "Refresh refund history" })); await screen.findByText(/The connection changed/); expect(screen.queryByLabelText("Reviewed refund worksheet")).not.toBeInTheDocument(); expect(f.saves).toHaveLength(0);
});
it("shows source deletion/held history without pretending cash was reversed or invoice debt reopened", async () => {
  f.list.rows[0].version.status = "deleted"; f.detail.version.status = "deleted"; f.detail.reviewRequired = true; f.detail.allocatedCents = 5000; f.detail.unallocatedCents = null; mount(); fireEvent.click(await screen.findByRole("button", { name: /Refund receipt 9001/ })); await screen.findByText(/does not prove a bank reversal or reopen invoice debt/); expect(screen.getByText(/Locally associated:.*Unallocated: needs review/)).toBeVisible();
});
it("reads separate cash/credit snapshots and searches the bounded invoice choices without saving money", async () => {
  mount(); await selectSource(); fireEvent.change(screen.getByLabelText("Find a matching invoice by invoice or job number"), { target: { value: "INV-FIN03" } }); fireEvent.click(screen.getByRole("button", { name: "Find invoice" })); await waitFor(() => expect(f.fetch).toHaveBeenCalledWith(`${endpoint}/${id}?invoiceSearch=INV-FIN03`, { responseType: "json" }));
  fireEvent.change(screen.getByLabelText("Invoice to review"), { target: { value: invoice } }); fireEvent.click(screen.getByRole("button", { name: "Read invoice settlement history" })); const history = await screen.findByLabelText("Invoice settlement history"); expect(within(history).getByText(/Cash payment.*8802.*500.00.*CASH500/)).toBeVisible(); expect(within(history).getByText(/Applied credit.*8810.*100.00.*CREDIT100/)).toBeVisible(); expect(f.saves).toHaveLength(0);
});
it("does not render another company's financial data or keep its old preview actionable", async () => {
  mount(); await selectSource(); await prepare(); f.list.connection.realmId = "888"; fireEvent.click(screen.getByRole("button", { name: "Refresh refund history" })); await screen.findByRole("alert"); expect(screen.queryByLabelText("Selected accounting source")).not.toBeInTheDocument(); expect(screen.queryByLabelText("Reviewed refund worksheet")).not.toBeInTheDocument(); expect(f.saves).toHaveLength(0);
});
