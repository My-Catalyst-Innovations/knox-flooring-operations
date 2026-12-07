import { describe, expect, it, vi } from "vitest";
vi.mock("@workspace/db", () => ({ db: {}, salespeopleTable: {} }));
import { assertFinancialAssignmentChange, assertJobFinancialEdit, presentConversionInvoice, presentJobFinancials, presentProposalFinancials, privateJobFinancialFields } from "./financial-access";
const job = {
  id: "job-b", jobNumber: "J-B", salespersonId: "rep-b", customerName: "Fictional", status: "Approved", estRevenue: 2500,
  rooms: [{ id: "room", name: "Hall", length: 10, width: 8, internalCost: "PRIVATE-ROOM" }], stageHistory: [{ stage: "Approved", at: "2026-12-07", margin: "PRIVATE-STAGE" }],
  ...Object.fromEntries(privateJobFinancialFields.map(key => [key, 912345])),
  futurePrivateCost: "PRIVATE-FUTURE", estimateSnapshot: { inputs: { lines: [{ unitCost: "PRIVATE-INPUT" }] }, totalCost: "PRIVATE-SNAPSHOT" },
  migrationCutover: { revision: 1, source: { sourceId: "external-b", sourceDownloadUrl: "PRIVATE-DOWNLOAD" }, operational: { current: true, status: "verified" }, financial: { current: true, fullJobLaborForecastCents: "PRIVATE-FORECAST" }, billing: { remainingCents: "PRIVATE-BILLING" }, forecastReportsEligible: true, blockedActions: [], futureCost: "PRIVATE-CUTOVER" },
};
const proposal = { id: "proposal-b", salespersonId: "rep-b", estimatedPrice: 2500, status: "Draft", estimateSnapshot: job.estimateSnapshot, lineItems: [{ id: "line", name: "Quoted material", quantity: 10, unitPrice: 250, lineTotal: 2500, unitCost: "PRIVATE-LINE" }], unknownCost: "PRIVATE-UNKNOWN" };
describe("financial response projection", () => {
  it.each(["sales", "operations", "installer"])("keeps operational work and customer prices while excluding unauthorized %s internal values", role => {
    const scope = { role, salespersonId: "rep-a" };
    const presented = presentJobFinancials(job, scope);
    expect(presented).toMatchObject({ id: "job-b", jobNumber: "J-B", customerName: "Fictional", status: "Approved", estRevenue: 2500, financialAccess: "restricted" });
    for (const field of privateJobFinancialFields) expect(presented[field]).toBeNull();
    expect(presented.estimateSnapshot).toEqual({ financialAccess: "restricted" });
    expect(presented.migrationCutover.operational).toEqual({ current: true, status: "verified" });
    expect(JSON.stringify(presented)).not.toMatch(/PRIVATE-|912345/);
    const quote = presentProposalFinancials(proposal, scope);
    expect(quote.estimatedPrice).toBe(2500); expect(quote.lineItems[0].unitPrice).toBe(250);
    expect(quote.estimateSnapshot).toBeTruthy();
    expect(JSON.stringify(quote)).not.toContain("PRIVATE-");
    expect(presentConversionInvoice({ id: "invoice", paidAmount: 912345, paymentReference: "PRIVATE-INVOICE" }, scope)).toEqual({ id: "invoice", financialAccess: "restricted" });
  });
  it("preserves owner's values and Sales' explicitly assigned internal costs without disclosing billing authority", () => {
    const owner = presentJobFinancials(job, { role: "owner", salespersonId: null });
    expect(owner).toMatchObject({ laborEstimate: 912345, financialAccess: "full", migrationCutover: { billing: { remainingCents: "PRIVATE-BILLING" } } });
    const own = presentJobFinancials(job, { role: "sales", salespersonId: "rep-b" });
    expect(own).toMatchObject({ laborEstimate: 912345, financialAccess: "full", estimateSnapshot: job.estimateSnapshot });
    expect(own.migrationCutover.billing.remainingCents).toBeNull();
    expect(JSON.stringify(own)).not.toContain("PRIVATE-BILLING");
    expect(presentProposalFinancials(proposal, { role: "sales", salespersonId: "rep-b" }).estimateSnapshot).toEqual(job.estimateSnapshot);
  });
  it("does not mutate stored objects, invent zero costs, or unlock a redacted snapshot", () => {
    const before = structuredClone(job);
    presentJobFinancials(job, { role: "operations", salespersonId: null });
    expect(job).toEqual(before);
    expect(presentJobFinancials({ ...job, salespersonId: null }, { role: "sales", salespersonId: null }).financialAccess).toBe("restricted");
  });
  it("denies self-assignment grants and private cost edits but permits operational changes", () => {
    const sales = { role: "sales", salespersonId: "rep-a" };
    expect(() => assertFinancialAssignmentChange(sales, job, { salespersonId: "rep-a" })).toThrow(/Only the owner/);
    expect(() => assertJobFinancialEdit(sales, job, { laborEstimate: null })).toThrow(/restricted/);
    expect(() => assertJobFinancialEdit(sales, job, { status: "Scheduled", salespersonId: "rep-b" })).not.toThrow();
    expect(() => assertJobFinancialEdit({ role: "owner", salespersonId: null }, job, { laborEstimate: 100, salespersonId: "rep-a" })).not.toThrow();
    expect(() => assertJobFinancialEdit({ role: "sales", salespersonId: "rep-b" }, job, { laborEstimate: 100 })).not.toThrow();
  });
});
