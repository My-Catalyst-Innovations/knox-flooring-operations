import { beforeEach, describe, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ connection: {} as any, link: {} as any, customer: {} as any, invoice: {} as any,
  remote: {} as any, payments: new Map<string, any>(), credits: new Map<string, any>(), audits: [] as any[],
  atTransaction: () => {}, updates: [] as any[], requests: [] as string[], locks: vi.fn() }));
vi.mock("@workspace/db/workspace", () => ({ workspaceEnvironment: () => process.env, workspaceScopeKey: () => "test" }));
vi.mock("@workspace/db", async () => {
  const schema = await import("../../../../lib/db/src/schema/index"), { getTableName } = await import("drizzle-orm"), { PgDialect } = await import("drizzle-orm/pg-core"), dialect = new PgDialect();
  const select = (distinct = false) => ({ from: (table: any) => ({ where: (condition: any) => {
    const name = getTableName(table), params = dialect.sqlToQuery(condition).params;
    const rows = () => name === "invoices" ? [structuredClone(m.invoice)] : name === "jobs" ? [{ id: m.invoice.jobId }] : name === "quickbooks_connections" ? [structuredClone(m.connection)]
      : name === "quickbooks_entity_mappings" ? [structuredClone(params.includes("customer") || params.includes("customer-link") ? m.customer : m.link)]
      : name === "audit_events" ? distinct ? m.audits.filter(row => row.action === "quickbooks.invoice_payment_imported").map(row => ({ quickbooksId: row.details.quickbooksId }))
      : m.audits.filter(row => params.includes(row.action) && (params.includes(row.details.evidenceFingerprint) || params.includes(row.entityId))).map(() => ({ id: "saved" })) : [];
    return { limit: async () => rows(), for: async () => rows(), then: (resolve: any) => Promise.resolve(rows()).then(resolve) };
  } }) });
  const db: any = { select: () => select(), selectDistinct: () => select(true), execute: m.locks,
    insert: () => ({ values: () => Promise.resolve() }),
    update: (table: any) => ({ set: (values: any) => ({ where: (condition: any) => {
      const name = getTableName(table), params = dialect.sqlToQuery(condition).params;
      const save = () => { if (name === "invoices" && params[1] !== m.invoice.updatedAt) return [];
        m.updates.push({ name, values }); Object.assign(name === "invoices" ? m.invoice : m.link, values); return [{ id: "invoice1" }]; };
      return { returning: async () => save(), then: (resolve: any) => Promise.resolve(save()).then(resolve) };
    } }) }),
  };
  db.transaction = async (fn: any) => { m.atTransaction(); return fn(db); };
  return { ...schema, db };
});
vi.mock("./auth", () => ({ audit: vi.fn(async (action, input) => { m.audits.push({ action, ...input }); }) }));
vi.mock("./quickbooks", async importOriginal => ({ ...await importOriginal<any>(), qboRequest: async (path: string) => {
  m.requests.push(path);
  if (path === "/invoice/8801") return { Invoice: structuredClone(m.remote) };
  if (path.startsWith("/payment/")) return { Payment: structuredClone(m.payments.get(path.slice(9))) };
  if (path.startsWith("/creditmemo/")) return { CreditMemo: structuredClone(m.credits.get(path.slice(12))) };
  if (path === "/preferences") return { Preferences: { CurrencyPrefs: { MultiCurrencyEnabled: false } } };
  throw Error("Unexpected provider read " + path);
} }));
import { importDeletedQuickBooksPayment, importInvoice, previousQuickBooksPaymentInvoiceIds } from "./quickbooks-worker";
import { invoiceAllocationWarning, invoiceDeletedWarning, invoiceReversalWarning } from "./quickbooks-payment-evidence";
describe("in-flight QuickBooks verified settlement imports", () => {
  beforeEach(() => {
    m.connection = { id: "connection-a", realmId: "123", environment: "sandbox", status: "connected" };
    m.link = { id: "link1", entityType: "invoice", localId: "invoice1", quickbooksId: "8801", realmId: "123", environment: "sandbox", status: "linked", syncToken: "1", lastError: null };
    m.customer = { id: "customer-link", entityType: "customer", localId: "job1", quickbooksId: "9101", realmId: "123", environment: "sandbox", status: "linked" };
    m.invoice = { id: "invoice1", jobId: "job1", updatedAt: "2026-11-22", total: 3190, taxAmount: 290, discountAmount: 100, depositAmount: 1000, paidAmount: 500, creditedAmount: 0, balanceAmount: 1690, refundedAmount: 0, status: "Partial", dueDate: "2026-12-22", paymentReference: "FIN03-CREDIT-CASH500", paidAt: "2026-12-10" };
    m.remote = { Id: "8801", TotalAmt: 3190, Deposit: 1000, Balance: 1590, SyncToken: "2", CustomerRef: { value: "9101" }, CurrencyRef: { value: "USD" }, LinkedTxn: [{ TxnType: "Payment", TxnId: "8802" }, { TxnType: "Payment", TxnId: "8803" }] };
    m.payments = new Map([
      ["8802", { Id: "8802", CustomerRef: { value: "9101" }, TotalAmt: 500, UnappliedAmt: 0, TxnDate: "2026-12-10", PaymentRefNum: "FIN03-CREDIT-CASH500", Line: [{ Amount: 500, LinkedTxn: [{ TxnId: "8801", TxnType: "Invoice" }] }] }],
      ["8803", { Id: "8803", CustomerRef: { value: "9101" }, TotalAmt: 0, UnappliedAmt: 0, TxnDate: "2026-12-10", Line: [{ Amount: 100, LinkedTxn: [{ TxnId: "8801", TxnType: "Invoice" }] }, { Amount: 100, LinkedTxn: [{ TxnId: "8810", TxnType: "CreditMemo" }] }] }],
    ]);
    m.credits = new Map([["8810", { Id: "8810", CustomerRef: { value: "9101" }, TotalAmt: 100, Balance: 0, DocNumber: "FIN03-CREDIT100" }]]);
    m.atTransaction = () => {}; m.updates = []; m.audits = []; m.requests = []; m.locks.mockReset();
  });
  it("imports the actual FIN03 worksheet as500cash+100credit/1590due with one scoped audit", async () => {
    await importInvoice("8801", structuredClone(m.connection));
    expect(m.locks).toHaveBeenCalledOnce();
    expect(m.invoice).toMatchObject({ paidAmount: 500, creditedAmount: 100, balanceAmount: 1590, total: 3190, taxAmount: 290, discountAmount: 100, depositAmount: 1000, refundedAmount: 0 });
    expect(m.audits).toHaveLength(1); expect(m.audits[0]).toMatchObject({ action: "quickbooks.invoice_payment_imported", details: { realmId: "123", environment: "sandbox", quickbooksId: "8801", currency: "USD" } });
    expect(m.audits[0].details.settlements.map((row: any) => row.kind)).toEqual(["cash", "credit"]);
  });
  it("rejects a connection changed while source records load", async () => {
    m.atTransaction = () => { m.connection.status = "disconnected"; };
    await expect(importInvoice("8801", structuredClone(m.connection))).rejects.toThrow(/company changed/); expect(m.updates).toEqual([]);
  });
  it("preserves a concurrent local invoice edit", async () => {
    m.atTransaction = () => { m.invoice.updatedAt = "2026-11-23"; };
    await expect(importInvoice("8801", structuredClone(m.connection))).rejects.toThrow(/local invoice changed/); expect(m.updates).toEqual([]);
  });
  it("also preserves a same-millisecond local edit by comparing the locked full invoice", async () => {
    const timestamp = m.invoice.updatedAt;
    m.atTransaction = () => { m.invoice.notes = "Newer note at the same timestamp"; };
    await expect(importInvoice("8801", structuredClone(m.connection))).rejects.toThrow(/local invoice changed/);
    expect(m.invoice.updatedAt).toBe(timestamp); expect(m.invoice.notes).toBe("Newer note at the same timestamp"); expect(m.updates).toEqual([]);
  });
  it("rejects an invoice relinked during source reads", async () => {
    m.atTransaction = () => { m.link.quickbooksId = "different"; };
    await expect(importInvoice("8801", structuredClone(m.connection))).rejects.toThrow(/mapping changed/); expect(m.updates).toEqual([]);
  });
  it("holds refunds without replacing last confirmed cash/credits", async () => {
    m.payments.get("8803").Line[1].LinkedTxn[0].TxnType = "Expense";
    await importInvoice("8801", structuredClone(m.connection));
    expect(m.invoice).toMatchObject({ paidAmount: 500, creditedAmount: 0, balanceAmount: 1690 }); expect(m.link.lastError).toBe(invoiceReversalWarning);
    expect(m.audits[0].action).toBe("quickbooks.invoice_outcome_needs_review");
  });
  it("holds a wrong customer without inferring cash", async () => {
    m.customer.quickbooksId = "another"; await importInvoice("8801", structuredClone(m.connection));
    expect(m.invoice.paidAmount).toBe(500); expect(m.link.lastError).toBe(invoiceAllocationWarning);
  });
  it("rejects a customer remapped while source records load", async () => {
    m.atTransaction = () => { m.customer.quickbooksId = "another"; };
    await expect(importInvoice("8801", structuredClone(m.connection))).rejects.toThrow(/customer mapping changed/);
    expect(m.updates).toEqual([]);
  });
  it("deduplicates repeated imports and retains verified date/reference", async () => {
    await importInvoice("8801", structuredClone(m.connection)); const updatedAt = m.invoice.updatedAt;
    await importInvoice("8801", structuredClone(m.connection));
    expect(m.audits).toHaveLength(1); expect(m.invoice.updatedAt).toBe(updatedAt); expect(m.invoice.paymentReference).toBe("FIN03-CREDIT-CASH500");
  });
  it("ignores an older SyncToken without replacing settlement evidence", async () => {
    m.link.syncToken = "3"; await importInvoice("8801", structuredClone(m.connection)); expect(m.updates).toEqual([]); expect(m.audits).toEqual([]);
  });
  it("preserves a deleted invoice and one held outcome without fetching it", async () => {
    await importInvoice("8801", structuredClone(m.connection), { deleted: true });
    await importInvoice("8801", structuredClone(m.connection), { deleted: true });
    expect(m.requests).toEqual([]); expect(m.link.lastError).toBe(invoiceDeletedWarning); expect(m.invoice.total).toBe(3190); expect(m.audits).toHaveLength(1);
  });
  it("keeps original voided terms but imports zero due/cash/credit", async () => {
    m.remote = { ...m.remote, TotalAmt: 0, Balance: 0, PrivateNote: "Voided\nOriginal", LinkedTxn: [] };
    await importInvoice("8801", structuredClone(m.connection));
    expect(m.invoice).toMatchObject({ status: "Voided", total: 3190, balanceAmount: 0, paidAmount: 0, creditedAmount: 0 });
  });
  it("uses retained company-bound evidence for fresh reads after payment deletion", async () => {
    await importInvoice("8801", structuredClone(m.connection));
    m.remote.LinkedTxn = [{ TxnType: "Payment", TxnId: "8803" }]; m.remote.Balance = 2090; m.remote.SyncToken = "3";
    await importDeletedQuickBooksPayment("8802", structuredClone(m.connection));
    expect(m.invoice).toMatchObject({ paidAmount: 0, creditedAmount: 100, balanceAmount: 2090 });
    expect(m.audits.filter(row => row.action === "quickbooks.payment_deletion_observed")).toHaveLength(1);
  });
  it("reconciles a formerly paid invoice when a live Payment moves away without an Invoice event", async () => {
    await importInvoice("8801", structuredClone(m.connection));
    m.payments.get("8802").Line = []; m.payments.get("8802").UnappliedAmt = 500;
    m.remote.LinkedTxn = [{ TxnType: "Payment", TxnId: "8803" }]; m.remote.Balance = 2090; m.remote.SyncToken = "3";
    const prior = await previousQuickBooksPaymentInvoiceIds("8802", structuredClone(m.connection));
    expect(prior).toEqual(["8801"]);
    for (const id of new Set(prior)) await importInvoice(id, structuredClone(m.connection));
    expect(m.invoice).toMatchObject({ paidAmount: 0, creditedAmount: 100, balanceAmount: 2090 });
  });
  it("accepts persisted REAL cent values and keeps edit timestamps stable on identical source replay", async () => {
    m.invoice.total = Math.fround(223.08); m.invoice.depositAmount = 0; m.invoice.paidAmount = 0; m.invoice.creditedAmount = 0; m.invoice.balanceAmount = Math.fround(223.08);
    m.remote = { ...m.remote, TotalAmt: 223.08, Deposit: 0, Balance: 122.98, LinkedTxn: [{ TxnType: "Payment", TxnId: "8802" }] };
    m.payments.get("8802").TotalAmt = 100.10; m.payments.get("8802").Line[0].Amount = 100.10;
    await importInvoice("8801", structuredClone(m.connection));
    expect(m.invoice).toMatchObject({ paidAmount: 100.10, balanceAmount: 122.98 });
    m.invoice.total = Math.fround(m.invoice.total); m.invoice.paidAmount = Math.fround(m.invoice.paidAmount); m.invoice.balanceAmount = Math.fround(m.invoice.balanceAmount);
    const firstUpdatedAt = m.invoice.updatedAt, firstSyncedAt = m.link.lastSyncedAt, count = m.audits.length;
    await importInvoice("8801", structuredClone(m.connection));
    expect(m.invoice.updatedAt).toBe(firstUpdatedAt); expect(m.link.lastSyncedAt).toBe(firstSyncedAt); expect(m.audits).toHaveLength(count);
  });
});
