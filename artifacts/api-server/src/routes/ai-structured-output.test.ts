import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  env: {} as Record<string, string>,
  rows: {} as Record<string, any[]>,
  audits: [] as any[],
  reads: [] as string[],
  writes: [] as string[],
  requests: [] as any[],
  fetch: vi.fn(),
}));
vi.mock("@workspace/db/workspace", () => ({ workspaceEnvironment: () => fixture.env }));
vi.mock("@workspace/db", async () => {
  const schema = await import("@workspace/db/schema");
  const { getTableName } = await import("drizzle-orm");
  const forbiddenWrite = () => { throw new Error("Business writes are forbidden in an advice request"); };
  return { ...schema, db: {
    select: (columns?: Record<string, unknown>) => ({ from: async (table: any) => {
      const name = getTableName(table); fixture.reads.push(name);
      const rows = name === "ai_request_audits" ? fixture.audits : fixture.rows[name] ?? [];
      return structuredClone(columns ? rows.map(row => Object.fromEntries(Object.keys(columns).map(key => [key, row[key]]))) : rows);
    } }),
    insert: (table: any) => ({ values: async (value: any) => {
      const name = getTableName(table); fixture.writes.push(name);
      if (name !== "ai_request_audits") forbiddenWrite();
      fixture.audits.push(structuredClone(value));
    } }),
    update: forbiddenWrite, delete: forbiddenWrite, transaction: forbiddenWrite,
  } };
});
vi.mock("../lib/auth", () => ({ getSession: vi.fn(), SESSION_COOKIE: "fixture_session" }));
// Keep the actual shared OpenAI helper and consumer routes. Only the provider
// HTTP transport is replaced, so JSON parsing/validation/auditing really run.
import estimateRouter from "./ai-estimates";
import briefingRouter from "./ai-operations";

function appFor(role = "owner", actualRole = role) {
  return express().use(express.json(), (req, _res, next) => {
    req.auth = { userId: `${actualRole}-fixture`, role, actualRole, previewRole: role === actualRole ? null : role, email: "fixture@example.invalid", name: "Fictional user", csrfToken: "fictional" } as Express.Request["auth"];
    next();
  }, estimateRouter, briefingRouter);
}
const input = {
  customer: { name: "Fictional customer", city: "Knoxville" }, flooringType: "Tile",
  rooms: [{ id: "one", length: 10, width: 12 }, { id: "two", length: 8, width: 10 }],
  catalog: [{ id: "tile-one", sku: "FICTIONAL-TILE", name: "Fictional tile", price: 4 }],
  deterministicTotals: { rawSquareFeet: 200, suggestedPrice: 1413.33 },
};
const validEstimate = {
  scopeOfWork: "Install the supplied fictional Tile in two rooms.", recommendedProducts: ["tile-one"], wasteFactor: 10,
  wasteExplanation: "Confirm allowance against the final layout.", labor: { hours: 4, crewSize: 2, durationDays: 1 },
  preparation: ["Verify field measurements"], risks: ["Confirm subfloor condition"], missingInformation: [], marginWarnings: [],
  proposalSummary: "Fictional guidance only", internalNotes: "Keep reviewed prices unchanged", confidence: "medium",
  suppliedFacts: { flooringType: "Tile", squareFeet: 200, roomsCount: 2, city: "Knoxville" }, assumptions: [],
};
const validBriefing = { executiveSummary: "Review installation readiness", priorityIds: ["job:job-one"], handoffs: ["Confirm materials"], opportunities: [], risks: [], confidence: "high" };
function provider(value: unknown, options: { text?: string; status?: string; nested?: boolean } = {}) {
  const text = options.text ?? JSON.stringify(value);
  return new Response(JSON.stringify({ model: "controlled-response-model", status: options.status ?? "completed",
    ...(options.nested ? { output: [{ content: [{ type: "output_text", text }] }] } : { output_text: text }),
    usage: { input_tokens: 11, output_tokens: 5, input_tokens_details: { cached_tokens: 3 } },
  }), { status: 200, headers: { "content-type": "application/json" } });
}
function sentRequest() {
  const init = fixture.fetch.mock.calls[0][1] as RequestInit;
  return { body: JSON.parse(String(init.body)), signal: init.signal };
}
const advise = (value = input, role = "owner", actualRole = role) => request(appFor(role, actualRole)).post("/ai/estimate").send(value);
beforeEach(() => {
  fixture.env = { OPENAI_API_KEY: "SYNTHETIC-NOT-A-REAL-KEY", OPENAI_ESTIMATOR_MODEL: "controlled-model", OPENAI_DAILY_REQUEST_LIMIT: "100" };
  fixture.audits = []; fixture.reads = []; fixture.writes = []; fixture.requests = []; fixture.fetch.mockReset();
  fixture.rows = {
    invoices: [{ id: "private", invoiceNumber: "OWNER-INVOICE-4321", status: "Overdue", balanceAmount: 4321, dueDate: "2020-01-01" }],
    leads: [{ id: "private-lead", stage: "New", followUpDate: "2020-01-01", city: "SALES-ONLY", flooringInterest: "Tile", estimatedValue: 8765 }],
    proposals: [{ status: "Sent" }],
    jobs: [{ id: "job-one", jobNumber: "JOB-ONE", status: "Approved", riskLevel: "High", materialStatus: "Delayed", flooringType: "Tile", actualRevenue: 9876 }],
    tasks: [], materials: [],
    estimate_drafts: [{ id: "saved-estimate", inputs: structuredClone(input), total: 1413.33, revision: 1 }],
  };
  fixture.fetch.mockImplementation(async (url: string, init: RequestInit) => {
    expect(url).toBe("https://api.openai.com/v1/responses");
    fixture.requests.push({ body: JSON.parse(String(init.body)), signal: init.signal });
    return provider(validEstimate);
  });
  vi.stubGlobal("fetch", fixture.fetch);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("actual estimate route and shared structured-output boundary", () => {
  it.each([
    ["empty object", {}], ["null", null], ["array", []],
    ["missing fields", { scopeOfWork: "Incomplete" }],
    ["numeric scope", { ...validEstimate, scopeOfWork: 7 }],
    ["blank scope", { ...validEstimate, scopeOfWork: "  " }],
    ["waste range", { ...validEstimate, wasteFactor: 999 }],
    ["negative labor", { ...validEstimate, labor: { hours: -5, crewSize: 0, durationDays: 1.5 } }],
    ["nonfinite encoded as null", { ...validEstimate, wasteFactor: null }],
    ["wrong list elements", { ...validEstimate, preparation: [9] }],
    ["wrong confidence", { ...validEstimate, confidence: ["invalid"] }],
    ["invented price field", { ...validEstimate, total: 1 }],
    ["invented catalog ID", { ...validEstimate, recommendedProducts: ["not-in-catalog"] }],
    ["changed measurements", { ...validEstimate, suppliedFacts: { ...validEstimate.suppliedFacts, squareFeet: 201 } }],
    ["changed city", { ...validEstimate, suppliedFacts: { ...validEstimate.suppliedFacts, city: "Other" } }],
    ["changed room count", { ...validEstimate, suppliedFacts: { ...validEstimate.suppliedFacts, roomsCount: 3 } }],
    ["changed flooring", { ...validEstimate, suppliedFacts: { ...validEstimate.suppliedFacts, flooringType: "Carpet" } }],
  ])("rejects %s as usable Live advice and retains usage in fallback audit", async (_name, value) => {
    fixture.fetch.mockImplementationOnce(async () => provider(value));
    const before = JSON.stringify(fixture.rows);
    const { body } = await advise().expect(200);
    expect(body.mode).toBe("fallback"); expect(body.model).toBeNull();
    expect(body.fallbackReason).toContain("unusable advice");
    expect(body.scopeOfWork).toContain("professionally install Tile");
    expect(body.suppliedFacts).toEqual(validEstimate.suppliedFacts);
    expect(fixture.audits[0]).toMatchObject({ status: "fallback", inputTokens: 11, outputTokens: 5, model: "controlled-response-model" });
    expect(fixture.writes).toEqual(["ai_request_audits"]);
    expect(JSON.stringify(fixture.rows)).toBe(before);
  });

  it("accepts complete grounded output through the actual nested provider format", async () => {
    fixture.fetch.mockImplementationOnce(async () => provider(validEstimate, { nested: true }));
    const before = JSON.stringify(input);
    const { body } = await advise(input, "sales").expect(200);
    expect(body.mode).toBe("live"); expect(body.model).toBe("controlled-response-model");
    expect(body.scopeOfWork).toBe(validEstimate.scopeOfWork); expect(body.labor).toEqual(validEstimate.labor);
    expect(fixture.audits[0]).toMatchObject({ status: "success", inputTokens: 11, outputTokens: 5, userId: "sales-fixture" });
    expect(JSON.stringify(input)).toBe(before);
    expect(sentRequest().body).toMatchObject({ store: false, max_output_tokens: 1800, text: { format: { strict: true, type: "json_schema" } } });
    expect(JSON.parse(sentRequest().body.input).suppliedFacts).toEqual(validEstimate.suppliedFacts);
  });

  it.each(["{invalid", "", "null"])("uses a readable fallback for malformed/unusable JSON %j", async text => {
    fixture.fetch.mockImplementationOnce(async () => provider(null, { text }));
    const { body } = await advise().expect(200);
    expect(body.mode).toBe("fallback"); expect(body.fallbackReason).toContain("unusable advice");
    expect(fixture.audits[0]).toMatchObject({ status: "fallback", inputTokens: 11, outputTokens: 5 });
  });

  it("rejects a provider-declared incomplete response even when its visible JSON is well shaped", async () => {
    fixture.fetch.mockImplementationOnce(async () => provider(validEstimate, { status: "incomplete" }));
    expect((await advise().expect(200)).body.mode).toBe("fallback");
    expect(fixture.audits[0].status).toBe("fallback");
  });

  it("recovers on a later valid response and keeps request-limit dispatch behavior", async () => {
    fixture.env.OPENAI_DAILY_REQUEST_LIMIT = "2";
    fixture.fetch.mockImplementationOnce(async () => provider({}));
    expect((await advise().expect(200)).body.mode).toBe("fallback");
    expect((await advise().expect(200)).body.mode).toBe("live");
    expect((await advise().expect(200)).body.mode).toBe("live");
    const blocked = await advise().expect(200);
    expect(blocked.body.mode).toBe("fallback"); expect(blocked.body.fallbackReason).toContain("limit reached (2)");
    expect(fixture.fetch).toHaveBeenCalledTimes(3);
    expect(fixture.audits.map(row => row.status)).toEqual(["fallback", "success", "success", "fallback"]);
    expect(fixture.audits.map(row => row.inputTokens)).toEqual([11, 11, 11, 0]);
  });

  it("retains the real 30-second signal contract and safely falls back on its controlled abort", async () => {
    const controller = new AbortController();
    const deadline = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    fixture.fetch.mockImplementationOnce((_url: unknown, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      controller.abort(new DOMException("Controlled timeout", "TimeoutError"));
    }));
    const { body } = await advise().expect(200);
    expect(deadline).toHaveBeenCalledWith(30_000);
    expect(body.mode).toBe("fallback"); expect(body.fallbackReason).toContain("could not complete");
    expect(fixture.audits[0].status).toBe("fallback");
  });

  it("does not reflect provider diagnostics and allows manual/no-key fallback without dispatch", async () => {
    fixture.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "PRIVATE-DIAGNOSTIC" } }), { status: 503 }));
    const failed = await advise().expect(200);
    expect(failed.body.mode).toBe("fallback"); expect(JSON.stringify(failed.body)).not.toContain("PRIVATE-DIAGNOSTIC");
    delete fixture.env.OPENAI_API_KEY;
    const missing = await advise().expect(200);
    expect(missing.body.fallbackReason).toContain("not configured"); expect(fixture.fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects malformed source dimensions before dispatch and denies Operations or preview elevation", async () => {
    await advise({ ...input, rooms: [{ id: "bad", length: -1, width: 10 }] }).expect(400);
    await advise(input, "operations").expect(403);
    await advise(input, "operations", "owner").expect(403);
    expect(fixture.fetch).not.toHaveBeenCalled(); expect(fixture.writes).toEqual([]);
  });
});

describe("actual role-scoped briefing and shared validation", () => {
  it.each([{}, { ...validBriefing, risks: "wrong type" }, { ...validBriefing, executiveSummary: " " }, { ...validBriefing, priorityIds: ["invoice:private"] }])("falls back safely for invalid or unauthorized priority output %j", async value => {
    fixture.fetch.mockImplementationOnce(async () => provider(value));
    const before = JSON.stringify(fixture.rows);
    const { body } = await request(appFor("operations", "owner")).post("/ai/operations-brief").expect(200);
    expect(body.mode).toBe("fallback"); expect(body.accessRole).toBe("operations");
    expect(body.fallbackReason).toContain("unusable advice");
    expect(JSON.stringify(body)).not.toMatch(/4321|4,321|OWNER-INVOICE|SALES-ONLY|8765|9876/);
    const sent = JSON.parse(sentRequest().body.input);
    expect(sent.role).toBe("operations"); expect(JSON.stringify(sent)).not.toMatch(/4321|invoice:|SALES-ONLY|8765|9876/);
    expect(fixture.audits[0]).toMatchObject({ status: "fallback", inputTokens: 11, outputTokens: 5 });
    expect(fixture.reads).not.toContain("invoices"); expect(fixture.reads).not.toContain("leads");
    expect(JSON.stringify(fixture.rows)).toBe(before);
  });

  it("restores valid scoped briefing output and retains Installer denial", async () => {
    fixture.fetch.mockImplementation(async () => provider(validBriefing));
    const { body } = await request(appFor("operations")).post("/ai/operations-brief").expect(200);
    expect(body.mode).toBe("live"); expect(body.accessRole).toBe("operations");
    expect(body.priorities.some((row: any) => row.id === "job:job-one")).toBe(true);
    expect(body.metrics).toEqual({ activeJobs: 1, materialExceptions: 0 });
    await request(appFor("installer")).post("/ai/operations-brief").expect(403);
    expect(fixture.fetch).toHaveBeenCalledTimes(1);
  });
});
