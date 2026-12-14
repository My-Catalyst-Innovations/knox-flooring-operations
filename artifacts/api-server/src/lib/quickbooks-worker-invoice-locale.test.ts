import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  connection: {} as any, invoice: {} as any, queue: [] as any[], links: [] as any[],
  countryResponse: undefined as any, recovered: undefined as any,
  afterCountry: () => {}, request: vi.fn(), query: vi.fn(),
}));
vi.mock("@workspace/db/workspace", () => ({ workspaceEnvironment: () => process.env, workspaceScopeKey: () => "test" }));
vi.mock("@workspace/db", async () => {
  const schema = await import("../../../../lib/db/src/schema/index");
  const { getTableName } = await import("drizzle-orm");
  const { PgDialect } = await import("drizzle-orm/pg-core");
  const dialect = new PgDialect();
  const rows = (table: any, condition?: any) => {
    const params = condition ? dialect.sqlToQuery(condition).params : [];
    switch (getTableName(table)) {
      case "invoices": return [structuredClone(state.invoice)];
      case "jobs": return [{ id: state.invoice.jobId }];
      case "quickbooks_connections": return !params.length || params.includes(state.connection.id) ? [structuredClone(state.connection)] : [];
      case "quickbooks_company_quantity_policies": return [{ mode: "qbo_quantities", revision: 1, reviewedAt: "2026-12-14" }];
      case "quickbooks_sync_jobs":
        if (state.queue.some(row => params.includes(row.id))) return state.queue.filter(row => params.includes(row.id)).map(row => structuredClone(row));
        if (params.includes("processing")) return state.queue.filter(row => row.status === "processing" && row.startedAt <= String(params.at(-1))).map(row => structuredClone(row));
        return state.queue.filter(row => params.includes(row.localId)
          ? !!row.payload.quickBooksInvoiceCreateAttempt : ["approved", "retry"].includes(row.status)).map(row => structuredClone(row));
      case "quickbooks_entity_mappings":
        return state.links.filter(row => params.includes(row.entityType) && params.includes(row.localId)).map(row => structuredClone(row));
      default: return [];
    }
  };
  const selection = (table: any, condition?: any): any => ({
    where: (next: any) => selection(table, next),
    orderBy: () => selection(table, condition),
    limit: async () => rows(table, condition),
    for: async () => rows(table, condition),
    then: (resolve: any, reject: any) => Promise.resolve(rows(table, condition)).then(resolve, reject),
  });
  const db: any = {
    select: () => ({ from: (table: any) => selection(table) }),
    execute: async () => {},
    update: (table: any) => ({ set: (values: any) => ({ where: (condition: any) => {
      const apply = () => {
        const params = dialect.sqlToQuery(condition).params;
        const candidates = getTableName(table) === "quickbooks_sync_jobs" ? state.queue : state.links;
        const matched = candidates.filter(row => params.includes(row.id));
        matched.forEach(row => Object.assign(row, structuredClone(values)));
        return matched.map(row => structuredClone(row));
      };
      return { returning: async () => apply(), then: (resolve: any, reject: any) => Promise.resolve(apply()).then(resolve, reject) };
    } }) }),
    insert: () => ({ values: (values: any) => ({ onConflictDoNothing: () => ({ returning: async () => {
      state.links.push(structuredClone(values)); return [{ id: values.id }];
    } }) }) }),
  };
  db.transaction = (work: any) => work(db);
  return { ...schema, db };
});
vi.mock("./auth", () => ({ audit: vi.fn() }));
vi.mock("./logger", () => ({ logger: { error: vi.fn() } }));
vi.mock("./job-accounting", () => ({ costEntities: [], processQueuedJobCost: vi.fn() }));
vi.mock("./quickbooks-projects", () => ({ verifiedProjectForJob: async () => undefined }));
vi.mock("./job-cutover-invoices", () => ({ assertCutoverInvoiceSubmission: async () => undefined }));
vi.mock("./job-cutover", () => ({ assertCutoverProviderJobAllowed: async () => {} }));
vi.mock("./quickbooks", async importOriginal => ({
  ...await importOriginal<any>(),
  getConnection: async () => structuredClone(state.connection),
  qboRequest: state.request, qboQuery: state.query,
}));

import { prepareReviewedInvoice, processQuickBooksQueue } from "./quickbooks-worker";
import { prepareQuickBooksInvoiceCreate } from "./quickbooks-invoice-create";
import { quickBooksInvoiceLines } from "./quickbooks-invoice";

const posts = () => state.request.mock.calls.filter(([, init]) => init?.method === "POST");
const countryReads = () => state.request.mock.calls.filter(([path]) => path.startsWith("/companyinfo/"));
beforeEach(() => {
  state.connection = { id: "connection-us", realmId: "123456", environment: "sandbox", status: "connected" };
  state.invoice = {
    id: "invoice-a", jobId: "job-a", invoiceNumber: "CW-LOCAL-01", updatedAt: "2026-12-11T12:00:00.000Z",
    issueDate: "2026-12-11", dueDate: "2027-01-10", notes: "Synthetic worker boundary test",
    taxAmount: 0, discountAmount: 0, depositAmount: 0, paidAmount: 0, refundedAmount: 0,
    total: 100, balanceAmount: 100, status: "Sent",
    lineItems: [{ id: "line-a", productId: "product-a", category: "Materials", sku: "TEST", description: "Fictional stock", quantity: 1, unitPrice: 100 }],
  };
  state.queue = [{ id: "queue-a", entityType: "invoice", localId: "invoice-a", action: "create", status: "approved", attempts: 0, payload: {}, createdAt: "2026-12-11T12:00:00.000Z" }];
  state.queue[0].payload.quickBooksQuantityPolicyApproval = { connectionId: "connection-us", realmId: "123456", environment: "sandbox", mode: "qbo_quantities", revision: 1 };
  state.links = [{ id: "customer-link", entityType: "customer", localId: "job-a", quickbooksId: "21", status: "linked", realmId: "123456", environment: "sandbox" },
    { id: "item-link", entityType: "item", localId: "product-a", quickbooksId: "31", itemId: "31", status: "linked", realmId: "123456", environment: "sandbox" }];
  state.countryResponse = { CompanyInfo: { Country: "US" } };
  state.recovered = undefined;
  state.afterCountry = () => {};
  state.query.mockReset().mockImplementation(async () => ({ QueryResponse: { Invoice: state.recovered ? [structuredClone(state.recovered)] : [] } }));
  state.request.mockReset().mockImplementation(async (path, init) => {
    if (path === "/preferences") return { Preferences: { CurrencyPrefs: { HomeCurrency: { value: "USD" } }, SalesFormsPrefs: { CustomTxnNumbers: true }, TaxPrefs: { UsingSalesTax: true } } };
    if (path === "/customer/21") return { Customer: { Id: "21", Active: true, DisplayName: "Fictional customer", Taxable: true } };
    if (path === "/item/31") return { Item: { Id: "31", Active: true, Type: "Inventory" } };
    if (path === "/taxcode/41") return { TaxCode: { Id: "41", Active: true, Taxable: true, TaxGroup: true, Name: "Synthetic ten percent", SalesTaxRateList: { TaxRateDetail: [{ TaxRateRef: { value: "42" }, TaxTypeApplicable: "TaxOnAmount" }] } } };
    if (path === "/taxrate/42") return { TaxRate: { Id: "42", Active: true, RateValue: 10 } };
    if (path === "/companyinfo/123456") { state.afterCountry(); return structuredClone(state.countryResponse); }
    if (path.startsWith("/invoice") && init?.method === "POST") return { Invoice: { ...JSON.parse(init.body), Id: "51", SyncToken: "0", TotalAmt: state.invoice.total, Balance: state.invoice.balanceAmount } };
    throw new Error(`Unexpected provider path: ${path}`);
  });
});

describe("worker invoice tax-code locale boundary", () => {
  it.each(["US", "USA", "United States"])("checks %s on the pinned connection before a new compiled NON invoice", async country => {
    state.countryResponse.CompanyInfo.Country = country;
    await processQuickBooksQueue();
    expect(state.queue[0]).toMatchObject({ status: "completed", lastError: null });
    expect(state.query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("CW-LOCAL-01"), "connection-us");
    expect(countryReads()).toEqual([["/companyinfo/123456", {}, "connection-us"]]);
    expect(posts()).toHaveLength(1);
    expect(posts()[0][2]).toBe("connection-us");
    expect(JSON.parse(posts()[0][1].body).Line[0].SalesItemLineDetail.TaxCodeRef).toEqual({ value: "NON" });
    expect(state.request.mock.invocationCallOrder[state.request.mock.calls.findIndex(([path]) => path.startsWith("/companyinfo/"))])
      .toBeLessThan(state.request.mock.invocationCallOrder[state.request.mock.calls.findIndex(([, init]) => init?.method === "POST")]);
  });

  it.each([
    undefined, {}, { CompanyInfo: null }, { CompanyInfo: {} },
    { CompanyInfo: { Country: null } }, { CompanyInfo: { Country: ["US"] } },
    { CompanyInfo: { Country: 1 } }, { CompanyInfo: { Country: "GB" } },
    { CompanyInfo: { Country: "CA" } }, { CompanyInfo: { Country: "us" } },
  ])("does not POST an invoice when the company country is missing, malformed or unsupported: %j", async response => {
    state.countryResponse = response;
    await processQuickBooksQueue();
    expect(posts()).toHaveLength(0);
    expect(countryReads()).toHaveLength(1);
    expect(state.queue[0]).toMatchObject({ status: "failed", lastError: expect.stringContaining("verified US QuickBooks company") });
    expect(state.queue[0].lastError).toContain("No invoice was sent");
    expect(state.links.some(row => row.entityType === "invoice")).toBe(false);
  });

  it.each(["US", "GB"])("uses the same locale check for an existing invoice update (%s)", async country => {
    state.countryResponse.CompanyInfo.Country = country;
    state.queue[0].action = "update";
    state.links.push({ id: "invoice-link", entityType: "invoice", localId: "invoice-a", quickbooksId: "51", syncToken: "2", status: "linked", realmId: "123456", environment: "sandbox" });
    await processQuickBooksQueue();
    expect(countryReads()).toEqual([["/companyinfo/123456", {}, "connection-us"]]);
    expect(posts()).toHaveLength(country === "US" ? 1 : 0);
    if (country === "US") expect(JSON.parse(posts()[0][1].body)).toMatchObject({ Id: "51", SyncToken: "2", sparse: false, Line: [{ SalesItemLineDetail: { TaxCodeRef: { value: "NON" } } }] });
    expect(state.queue[0].status).toBe(country === "US" ? "completed" : "failed");
  });

  it.each(["id", "realmId", "environment", "status"])("rechecks company %s after the country lookup before sending the invoice", async field => {
    state.afterCountry = () => { state.connection[field] = "changed"; };
    await processQuickBooksQueue();
    expect(countryReads()).toHaveLength(1);
    expect(posts()).toHaveLength(0);
    expect(state.queue[0]).toMatchObject({ status: "failed", lastError: expect.stringContaining("company changed before invoice submission") });
  });

  it.each(["US", "GB"])("rechecks the country immediately before a reviewed TAX invoice submission (%s)", async finalCountry => {
    vi.stubEnv("QUICKBOOKS_ENVIRONMENT", "sandbox");
    vi.stubEnv("DEMO_MODE", "false");
    try {
      Object.assign(state.invoice, { taxAmount: 10, total: 110, balanceAmount: 110 });
      const choice = { taxCodeId: "41", taxableLineIds: ["line-a"] };
      const approved = await prepareReviewedInvoice(state.invoice, state.connection, choice);
      state.queue[0].payload.quickBooksAccountingReview = { request: choice, fingerprint: approved.fingerprint };
      state.request.mockClear();
      state.afterCountry = () => { if (countryReads().length === 2) state.countryResponse.CompanyInfo.Country = finalCountry; };
      await processQuickBooksQueue();
      expect(countryReads(), JSON.stringify({ status: state.queue[0].status, error: state.queue[0].lastError, calls: state.request.mock.calls.map(([path]) => path) })).toHaveLength(2);
      expect(countryReads().every(([, , id]) => id === "connection-us")).toBe(true);
      expect(posts()).toHaveLength(finalCountry === "US" ? 1 : 0);
      if (finalCountry === "US") {
        expect(JSON.parse(posts()[0][1].body)).toMatchObject({ TxnTaxDetail: { TotalTax: 10 }, Line: [{ SalesItemLineDetail: { TaxCodeRef: { value: "TAX" } } }] });
        expect(state.queue[0].status).toBe("completed");
      } else expect(state.queue[0]).toMatchObject({ status: "failed", lastError: expect.stringContaining("verified US QuickBooks company") });
    } finally { vi.unstubAllEnvs(); }
  });

  it("retains query-first recovery for an old immutable attempt without a country lookup or repeat write", async () => {
    const line = quickBooksInvoiceLines(state.invoice, new Map([["product-a", "31"]]), new Map(), false, "existing");
    const original = prepareQuickBooksInvoiceCreate(state.connection, "invoice-a", { CustomerRef: { value: "21" }, DocNumber: "CW-LOCAL-01", TxnDate: "2026-12-11", DueDate: "2027-01-10", PrivateNote: state.invoice.notes, Line: line });
    state.queue[0].payload.quickBooksInvoiceCreateAttempt = structuredClone(original);
    state.recovered = { ...structuredClone(original.document), Id: "51", SyncToken: "0", TotalAmt: 100, Balance: 100 };
    state.countryResponse = { CompanyInfo: { Country: "GB" } };
    await processQuickBooksQueue();
    expect(posts()).toHaveLength(0);
    expect(countryReads()).toHaveLength(0);
    expect(state.request).not.toHaveBeenCalled();
    expect(state.query).toHaveBeenCalledOnce();
    expect(state.queue[0].payload.quickBooksInvoiceCreateAttempt).toEqual(original);
    expect(state.links.find(row => row.entityType === "invoice")).toMatchObject({ quickbooksId: "51", realmId: "123456" });
    expect(state.queue[0].lastError).toContain("Recovered the original QuickBooks invoice link");
  });

  it("does not require country access for an already linked create that performs no write", async () => {
    state.links.push({ id: "invoice-link", entityType: "invoice", localId: "invoice-a", quickbooksId: "51", status: "linked", realmId: "123456", environment: "sandbox" });
    await processQuickBooksQueue();
    expect(state.queue[0].status).toBe("completed");
    expect(state.request).not.toHaveBeenCalled();
    expect(state.query).not.toHaveBeenCalled();
  });
});
