import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  audit: vi.fn().mockResolvedValue(undefined),
  provider: vi.fn(),
  configured: true,
  remaining: 10,
}));
vi.mock("@workspace/db", () => ({
  aiRequestAuditsTable: "audits",
  db: { insert: () => ({ values: fixture.audit }) },
}));
vi.mock("../middlewares/auth", () => ({ requireRole: () => (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock("../lib/openai", () => ({
  hasOpenAI: () => fixture.configured,
  getOpenAIModel: () => "test-model",
  getOpenAIUsageToday: async () => ({ remaining: fixture.remaining, limit: 10 }),
  createStructuredResponse: fixture.provider,
}));
import router from "./ai-estimates";

const input = {
  flooringType: "LVP", customer: { city: "Knoxville" },
  rooms: [{ length: 12, width: 10 }, { length: 5, width: 6 }],
  catalog: [{ id: "product-one", name: "Practice flooring", price: 48 }],
  deterministicTotals: { suggestedPrice: 2500 },
};
const recommendation = () => ({
  scopeOfWork: "Prepare and install the selected LVP.",
  recommendedProducts: ["product-one"], wasteFactor: 10,
  wasteExplanation: "Confirm cuts against the final layout.",
  labor: { hours: 3, crewSize: 2, durationDays: 1 },
  preparation: ["Inspect the subfloor"], risks: [], missingInformation: ["Confirm moisture readings"],
  marginWarnings: [], proposalSummary: "LVP installation, pending final measurements.",
  internalNotes: "Confirm quantities before approval.", confidence: "medium",
  suppliedFacts: { flooringType: "LVP", squareFeet: 150, roomsCount: 2, city: "Knoxville" },
  assumptions: ["Rooms are rectangular"],
});
const providerResponse = (value: unknown) => ({ value, usage: { inputTokens: 200, outputTokens: 100 }, model: "test-model" });
const app = express();
app.use(express.json());
app.use((req, _res, next) => { (req as unknown as { auth: { userId: string } }).auth = { userId: "owner" }; next(); });
app.use(router);

beforeEach(() => {
  vi.clearAllMocks(); fixture.configured = true; fixture.remaining = 10;
  fixture.provider.mockReset().mockResolvedValue(providerResponse(recommendation()));
});

describe("estimate provider response validation (EST-12)", () => {
  it.each([
    ["missing every required field", {}],
    ["null", null],
    ["wrong list type", { ...recommendation(), risks: "none" }],
    ["missing labor", { ...recommendation(), labor: undefined }],
    ["negative hours", { ...recommendation(), labor: { hours: -1, crewSize: 2, durationDays: 1 } }],
    ["noninteger crew", { ...recommendation(), labor: { hours: 3, crewSize: 1.5, durationDays: 1 } }],
    ["out-of-range waste", { ...recommendation(), wasteFactor: 31 }],
    ["non-finite waste", { ...recommendation(), wasteFactor: Infinity }],
    ["invented product", { ...recommendation(), recommendedProducts: ["not-in-catalog"] }],
    ["changed measurements", { ...recommendation(), suppliedFacts: { ...recommendation().suppliedFacts, squareFeet: 160 } }],
    ["changed room count", { ...recommendation(), suppliedFacts: { ...recommendation().suppliedFacts, roomsCount: 3 } }],
    ["changed flooring", { ...recommendation(), suppliedFacts: { ...recommendation().suppliedFacts, flooringType: "Tile" } }],
    ["changed location", { ...recommendation(), suppliedFacts: { ...recommendation().suppliedFacts, city: "Elsewhere" } }],
    ["invented total", { ...recommendation(), total: 1 }],
  ])("uses labeled fallback for %s and never audits success", async (_name, value) => {
    fixture.provider.mockResolvedValue(providerResponse(value));
    const response = await request(app).post("/ai/estimate").send(input);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ mode: "fallback", model: null, suppliedFacts: recommendation().suppliedFacts });
    expect(response.body.fallbackReason).toBeTruthy();
    expect(response.body.risks).toBeInstanceOf(Array);
    expect(response.body.total).toBeUndefined();
    expect(fixture.audit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: "fallback", inputTokens: 200, outputTokens: 100 }));
  });

  it("accepts only a complete grounded recommendation and records its usage", async () => {
    const response = await request(app).post("/ai/estimate").send(input);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ...recommendation(), mode: "live", model: "test-model" });
    expect(response.body.total).toBeUndefined();
    expect(fixture.provider).toHaveBeenCalledWith(expect.objectContaining({ input: { ...input, suppliedFacts: recommendation().suppliedFacts } }));
    expect(fixture.audit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: "success", inputTokens: 200, outputTokens: 100 }));
  });

  it("recovers after provider failure without modifying estimator inputs", async () => {
    fixture.provider.mockRejectedValueOnce(new Error("Provider timeout")).mockResolvedValueOnce(providerResponse(recommendation()));
    const before = structuredClone(input);
    const failed = await request(app).post("/ai/estimate").send(input);
    const recovered = await request(app).post("/ai/estimate").send(input);
    expect(failed.body).toMatchObject({ mode: "fallback", fallbackReason: "Provider timeout" });
    expect(recovered.body.mode).toBe("live");
    expect(input).toEqual(before);
    expect(fixture.audit.mock.calls.map(([audit]) => audit.status)).toEqual(["fallback", "success"]);
  });

  it("does not call the provider after the daily limit", async () => {
    fixture.remaining = 0;
    const response = await request(app).post("/ai/estimate").send(input);
    expect(response.body.mode).toBe("fallback");
    expect(response.body.fallbackReason).toContain("Daily OpenAI request limit reached");
    expect(fixture.provider).not.toHaveBeenCalled();
  });

  it("returns complete deterministic guidance when unconfigured, including empty rooms", async () => {
    fixture.configured = false;
    const response = await request(app).post("/ai/estimate").send({});
    expect(response.body).toMatchObject({ mode: "fallback", labor: { hours: 1 }, suppliedFacts: { flooringType: "flooring", squareFeet: 0, roomsCount: 0, city: "" } });
    expect(response.body.fallbackReason).toBe("OpenAI is not configured for this workspace. Review the rule-based guidance or continue estimating manually.");
    expect(response.body.model).toBeNull();
    expect(fixture.audit).toHaveBeenCalledWith(expect.objectContaining({ status: "fallback" }));
    expect(fixture.provider).not.toHaveBeenCalled();
  });

  it.each([null, { rooms: [{ length: -1, width: 10 }] }, { rooms: [{ length: "invalid", width: 10 }] }, { rooms: [{ length: 1e308, width: 1e308 }] }])("rejects invalid input before provider or audit work", async (body) => {
    const response = await request(app).post("/ai/estimate").set("Content-Type", "application/json").send(JSON.stringify(body));
    expect(response.status).toBe(400);
    expect(fixture.provider).not.toHaveBeenCalled();
    expect(fixture.audit).not.toHaveBeenCalled();
  });
});
