import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ jobs: [] as any[], proposals: [] as any[], reps: [] as any[], invoices: [] as any[], labor: [] as any[], usage: [] as any[], writes: [] as string[] }));
vi.mock("@workspace/db", () => {
  const tables = Object.fromEntries(["jobs", "proposals", "salespeople", "auditEvents", "jobMaterials", "materials", "invoices", "laborEntries", "materialUsage", "crews", "crewBookings", "jobUpdates", "jobCallbacks", "settings", "users", "inventoryMovements", "inventoryStockCounts", "warehouses", "warehouseBins"].map(name => [name + "Table", { name, id: `${name}.id`, email: `${name}.email`, jobId: `${name}.jobId`, salespersonId: `${name}.salespersonId` }]));
  const rows = (name: string) => name === "salespeople" ? state.reps : name === "jobs" ? state.jobs : name === "proposals" ? state.proposals : name === "invoices" ? state.invoices : name === "laborEntries" ? state.labor : name === "materialUsage" ? state.usage : [];
  const db: any = {
    select: () => ({ from: (table: any) => {
      const result: any = { where: () => result, for: () => result, then: (resolve: any, reject: any) => Promise.resolve(structuredClone(rows(table.name))).then(resolve, reject) };
      return result;
    } }),
    insert: (table: any) => ({ values: (value: any) => {
      if (table.name === "auditEvents") return Promise.resolve();
      state.writes.push(`insert:${table.name}`);
      const inserted = { ...rows(table.name)[0], ...value }; rows(table.name).push(inserted);
      return { returning: async () => [structuredClone(inserted)] };
    } }),
    update: (table: any) => ({ set: (values: any) => ({ where: () => ({ returning: async () => {
      state.writes.push(`update:${table.name}`); Object.assign(rows(table.name)[0], values); return [structuredClone(rows(table.name)[0])];
    } }) }) }),
  };
  db.transaction = async (fn: any) => fn(db);
  return { db, ...tables };
});
vi.mock("../lib/auth", () => ({ getSession: vi.fn(), SESSION_COOKIE: "test", audit: vi.fn() }));
vi.mock("../lib/report-material-usage", () => ({ reportMaterialUsage: vi.fn() }));
vi.mock("../lib/stagnant-inventory", () => ({ stagnantInventory: vi.fn() }));
vi.mock("../lib/job-financial-query", () => ({ selectJobsWithMaterialCost: () => {
  const result: any = { where: () => result, then: (resolve: any, reject: any) => Promise.resolve(structuredClone(state.jobs)).then(resolve, reject) }; return result;
} }));
vi.mock("../lib/quickbooks-queue", () => ({ queueQuickBooksReview: vi.fn() }));
vi.mock("../lib/estimate-service", () => ({ ensureCustomer: async () => "customer", validateCustomerLinks: vi.fn() }));
vi.mock("../lib/job-deletion", () => ({ deleteUnreferencedJob: vi.fn() }));
vi.mock("../lib/entry-references", () => ({ validateLaborReferences: vi.fn(), validateUsageReferences: vi.fn() }));
vi.mock("../lib/job-accounting", () => ({ assertCostSourceEditable: vi.fn(), assertLaborNotReplaced: vi.fn() }));
vi.mock("../lib/job-cutover", () => ({ jobCutoverMoneyKeys: ["laborEstimate", "materialEstimate", "estRevenue", "estGrossProfit", "grossMarginPct", "actualRevenue", "actualLaborCost", "actualMaterialCost", "actualAddOnCost"], jobMigrationCutover: async () => null }));
vi.mock("../lib/job-cutover-invoices", () => ({ presentCutoverInvoice: async () => ({}) }));
vi.mock("../lib/conversions", () => ({ nextDocumentNumber: async () => "J-NEW", convertLead: async () => structuredClone(state.jobs[0]), convertProposal: async () => ({ job: structuredClone(state.jobs[0]), invoice: structuredClone(state.invoices[0]), materialsCreated: 1 }) }));
vi.mock("../lib/job-readiness", () => ({ JOB_STAGES: ["Approved", "Material Ordered"], installationMaterialMessages: vi.fn(), jobReadiness: async () => ({ blockers: [] }), updateJobWithReadiness: async (_tx: unknown, _id: string, values: unknown) => {
  state.writes.push("update:jobs"); Object.assign(state.jobs[0], values, { revision: state.jobs[0].revision + 1 }); return structuredClone(state.jobs[0]);
} }));
import { enforceRoleAccess } from "../middlewares/auth";
import jobsRouter from "./jobs";
import proposalsRouter from "./proposals";
import laborRouter from "./labor-entries";
import usageRouter from "./material-usage";
import jobOperationsRouter from "./job-operations";
function appFor(role: string, email = "alpha@example.invalid", actualRole = role) {
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { req.auth = { userId: role, name: role, email, role, actualRole, previewRole: role === actualRole ? null : role, csrfToken: "test" } as Express.Request["auth"]; req.log = { error: vi.fn(), warn: vi.fn() } as any; next(); });
  app.use(enforceRoleAccess); app.use(jobsRouter); app.use(proposalsRouter); app.use(laborRouter); app.use(usageRouter); app.use(jobOperationsRouter);
  app.use((error: any, _req: any, res: any, _next: any) => res.status(error.status ?? 500).json({ error: error.message }));
  return app;
}
beforeEach(() => {
  state.writes = [];
  state.reps = [{ id: "alpha", email: "ALPHA@example.invalid" }, { id: "beta", email: "beta@example.invalid" }];
  state.labor = [{ id: "labor", jobId: "job", date: "2026-12-07", crew: "Crew A", hours: 4, notes: "Installation", workerType: "Employee", workerExternalId: "PRIVATE-WORKER", hourlyCost: 915.55, accountingStatus: "ready", createdAt: "2026-12-07T12:00:00Z" }];
  state.usage = [{ id: "usage", jobId: "job", material: "Carpet", quantity: 5, cost: 819.77, vendorName: "Vendor", accountingStatus: "not_ready", notes: "Installed", createdAt: "2026-12-07T12:00:00Z" }];
  state.jobs = [{ id: "job", revision: 1, jobNumber: "J-1", customerName: "Fictional", phone: "", email: "", address: "", city: "Knoxville", flooringType: "Carpet", rooms: [], scopeOfWork: "Install carpet", squareFootage: 100, crewAssigned: "Crew A", salespersonId: "beta", materialStatus: "Ordered", laborEstimate: 731.25, estLaborHours: 5, materialEstimate: 641.5, estRevenue: 2500, estGrossProfit: 1127.25, grossMarginPct: 45.09, actualRevenue: 0, actualLaborCost: 0, actualMaterialCost: 0, actualAddOnCost: 0, trackedMaterialCost: 641.5, trackedLaborCost: 731.25, trackedExpenseCost: 25, notes: "Operational note", priorityLevel: "Low", riskLevel: "Low", status: "Approved", stageHistory: [], shareToken: "public-job-token", estimateSnapshot: { totalCost: 1372.75, secret: "PRIVATE-SNAPSHOT" }, createdAt: "2026-12-07T12:00:00Z", updatedAt: "2026-12-07T12:00:00Z" }];
  state.proposals = [{ id: "proposal", revision: 1, jobId: "job", customerName: "Fictional", projectLocation: "Knoxville", flooringType: "Carpet", roomList: [], lineItems: [{ id: "line", name: "Quoted carpet", unit: "sqft", quantity: 100, unitPrice: 25 }], salespersonId: "beta", totalSqFt: 100, scopeOfWork: "Install carpet", estimatedPrice: 2500, expectedTimeline: "One day", materialAssumptions: "", exclusions: "", warrantyNote: "", depositType: "none", depositValue: 0, paymentTerms: "Net 30", status: "Draft", shareToken: "quote-token", signature: "", estimateSnapshot: state.jobs[0].estimateSnapshot, createdAt: "2026-12-07T12:00:00Z" }];
  state.invoices = [{ id: "invoice", invoiceNumber: "PRIVATE-INVOICE", jobId: "job", jobNumber: "J-1", customerName: "Fictional", lineItems: [], subtotal: 2500, taxableAmount: 2500, taxAmount: 0, discountAmount: 0, total: 2500, depositAmount: 0, paidAmount: 1234, balanceAmount: 1266, refundedAmount: 0, taxCode: "", paymentReference: "PRIVATE-PAYMENT", status: "Partial", issueDate: "2026-12-07", dueDate: "2026-12-14", notes: "", createdAt: "2026-12-07T12:00:00Z", updatedAt: "2026-12-07T12:00:00Z" }];
});

describe("operational HTTP responses protect internal finance", () => {
  it.each(["sales", "operations"])("retains jobs but redacts unrelated costs from %s collection/detail and operational-save responses", async role => {
    const app = appFor(role);
    for (const path of ["/jobs", "/jobs/job"]) {
      const response = await request(app).get(path).expect(200);
      const job = Array.isArray(response.body) ? response.body[0] : response.body;
      expect(job).toMatchObject({ id: "job", estRevenue: 2500, laborEstimate: null, materialEstimate: null, financialAccess: "restricted" });
      expect(JSON.stringify(job)).not.toMatch(/731\.25|641\.5|1127\.25|PRIVATE-SNAPSHOT/);
    }
    const saved = await request(app).patch("/jobs/job").send({ revision: 1, notes: "Corrected operational note" }).expect(200);
    expect(saved.body.notes).toBe("Corrected operational note"); expect(saved.body.laborEstimate).toBeNull();
    expect(state.jobs[0].laborEstimate).toBe(731.25);
  });
  it("allows Owner and the assigned Sales account to see actual source values", async () => {
    for (const [role, email] of [["owner", "owner@example.invalid"], ["sales", "beta@example.invalid"]]) {
      const response = await request(appFor(role, email)).get("/jobs/job").expect(200);
      expect(response.body).toMatchObject({ financialAccess: "full", laborEstimate: 731.25, trackedMaterialCost: 641.5 });
    }
  });
  it("does not let an owner preview, unlinked account or duplicate email regain company finance", async () => {
    for (const email of ["alpha@example.invalid", "missing@example.invalid"]) {
      const response = await request(appFor("sales", email, "owner")).get("/jobs/job").expect(200);
      expect(response.body.financialAccess).toBe("restricted");
    }
    state.reps.push({ id: "duplicate", email: "BETA@example.invalid" });
    const duplicate = await request(appFor("sales", "beta@example.invalid")).get("/jobs/job").expect(200);
    expect(duplicate.body.financialAccess).toBe("restricted");
  });
  it("blocks self-assignment and restricted financial saves without touching source costs", async () => {
    const app = appFor("sales");
    await request(app).patch("/jobs/job").send({ revision: 1, salespersonId: "alpha" }).expect(403);
    await request(app).patch("/jobs/job").send({ revision: 1, laborEstimate: 1 }).expect(403);
    await request(app).patch("/proposals/proposal").send({ revision: 1, salespersonId: "alpha" }).expect(403);
    expect(state.writes).toEqual([]); expect(state.jobs[0].laborEstimate).toBe(731.25);
  });
  it("protects snapshots in quote reads and saves while preserving sell prices and read-only snapshot markers", async () => {
    const app = appFor("sales");
    const read = await request(app).get("/proposals").expect(200);
    expect(read.body[0]).toMatchObject({ estimatedPrice: 2500, estimateSnapshot: { financialAccess: "restricted" } });
    expect(read.body[0].lineItems[0].unitPrice).toBe(25);
    const saved = await request(app).patch("/proposals/proposal").send({ revision: 1, paymentTerms: "Net 15" }).expect(200);
    expect(saved.body.paymentTerms).toBe("Net 15"); expect(JSON.stringify(saved.body)).not.toContain("PRIVATE-SNAPSHOT");
    expect(state.proposals[0].estimateSnapshot.secret).toBe("PRIVATE-SNAPSHOT");
  });
  it("conversion cannot bypass either job cost privacy or the invoice endpoint restriction", async () => {
    const app = appFor("sales");
    const converted = await request(app).post("/proposals/proposal/convert").send({}).expect(200);
    expect(converted.body.job.financialAccess).toBe("restricted");
    expect(converted.body.invoice).toEqual({ id: "invoice", financialAccess: "restricted" });
    expect(JSON.stringify(converted.body)).not.toMatch(/PRIVATE-|731\.25|641\.5|1127\.25/);
    const owner = await request(appFor("owner")).post("/proposals/proposal/convert").send({}).expect(200);
    expect(owner.body.invoice.paidAmount).toBe(1234); expect(owner.body.job.laborEstimate).toBe(731.25);
  });
  it("nested labor and material endpoints cannot bypass unrelated Sales finance restrictions", async () => {
    const app = appFor("sales");
    const labor = await request(app).get("/jobs/job/labor").expect(200);
    expect(labor.body[0]).toMatchObject({ hours: 4, crew: "Crew A", financialAccess: "restricted" });
    expect(JSON.stringify(labor.body)).not.toMatch(/915\.55|PRIVATE-WORKER/);
    const usage = await request(app).get("/jobs/job/material-usage").expect(200);
    expect(usage.body[0]).toMatchObject({ material: "Carpet", quantity: 5, cost: null, financialAccess: "restricted" });
    await request(app).post("/jobs/job/material-usage").send({ material: "Carpet", quantity: 1, cost: 2 }).expect(403);
    await request(app).patch("/jobs/job/material-usage/usage").send({ quantity: 1 }).expect(403);
    await request(app).delete("/jobs/job/material-usage/usage").expect(403);
    expect(state.writes).toEqual([]);
  });
  it("keeps Operations warehouse costs and quantities while protecting payroll rates; assigned Sales retain own costs", async () => {
    const operations = appFor("operations");
    const usage = await request(operations).get("/jobs/job/material-usage").expect(200);
    expect(usage.body[0].cost).toBe(819.77);
    const labor = await request(operations).get("/jobs/job/labor").expect(200);
    expect(labor.body[0].hours).toBe(4); expect(labor.body[0].hourlyCost).toBeUndefined();
    const own = appFor("sales", "beta@example.invalid");
    expect((await request(own).get("/jobs/job/labor").expect(200)).body[0].hourlyCost).toBe(915.55);
    expect((await request(own).get("/jobs/job/material-usage").expect(200)).body[0].cost).toBe(819.77);
  });
  it("lead conversion and stage transitions apply the same financial projection as ordinary job reads", async () => {
    const converted = await request(appFor("sales")).post("/leads/lead/convert").send({ revision: 1 }).expect(200);
    expect(converted.body).toMatchObject({ id: "job", financialAccess: "restricted", materialEstimate: null, estRevenue: 2500 });
    expect(JSON.stringify(converted.body)).not.toContain("PRIVATE-SNAPSHOT");
    for (const role of ["sales", "operations"]) {
      const saved = await request(appFor(role)).post("/jobs/job/transition").send({ revision: state.jobs[0].revision, targetStage: "Material Ordered" }).expect(200);
      expect(saved.body).toMatchObject({ status: "Material Ordered", financialAccess: "restricted", laborEstimate: null });
      expect(JSON.stringify(saved.body)).not.toMatch(/731\.25|641\.5|1127\.25/);
    }
    const owner = await request(appFor("owner")).post("/jobs/job/transition").send({ revision: state.jobs[0].revision, targetStage: "Approved" }).expect(200);
    expect(owner.body.laborEstimate).toBe(731.25);
  });
});
