import { describe, expect, it } from "vitest";
import {
  prepareScopeRevision,
  reviewedScopeProjection,
  scopeBaseFingerprint,
  scopeProposalFingerprint,
  readScopeRevision,
} from "./scope-revision-rules";

const job = {
  id: "j1",
  jobNumber: "J-1",
  customerId: "c1",
  siteId: null,
  revision: 3,
  rooms: [],
  scopeOfWork: "Original signed work",
  squareFootage: 100,
  estRevenue: 1000,
  materialEstimate: 200,
  laborEstimate: 200,
  estGrossProfit: 600,
};
const quote = {
  id: "q1",
  customerId: "c1",
  siteId: null,
  jobId: "j1",
  convertedJobId: "j1",
  status: "Accepted",
  revision: 4,
  acceptedAt: "2026-12-15",
  signature: "Fictional Customer",
  scopeOfWork: "Original signed work",
  roomList: [],
  lineItems: [],
  estimatedPrice: 1000,
};
const input = {
  requestKey: "11111111-1111-4111-8111-111111111111",
  baseProposalId: "q1",
  expectedJobRevision: 3,
  description: "Additional trim installation",
  additionalPrice: 200,
  additionalMaterialCost: 50,
  additionalLaborCost: 50,
  forecastReviewed: true,
};
const prepare = () =>
  prepareScopeRevision(job, quote, input, "owner", "2026-12-15");
describe("separate accepted additional-work scope", () => {
  it("keeps the original agreement and actual job values untouched while calculating only the approved addition", () => {
    const before = JSON.stringify({ job, quote });
    expect(reviewedScopeProjection(job, quote, prepare())).toMatchObject({
      estRevenue: 1200,
      materialEstimate: 250,
      laborEstimate: 250,
      estGrossProfit: 700,
    });
    expect(JSON.stringify({ job, quote })).toBe(before);
  });
  it("detects a changed price, cost, room, scope or accepted signature before applying", () => {
    const m = prepare();
    for (const change of [
      { estRevenue: 1001 },
      { materialEstimate: 201 },
      { scopeOfWork: "Changed" },
      { rooms: [{ id: "r", name: "Room", length: 2, width: 3 }] },
    ])
      expect(() =>
        reviewedScopeProjection({ ...job, ...change }, quote, m),
      ).toThrow(/changed/i);
    expect(() =>
      reviewedScopeProjection(job, { ...quote, signature: "Different" }, m),
    ).toThrow(/changed/i);
  });
  it("allows operational status, notes and recorded actuals to advance without erasing the independent agreed forecast", () => {
    const progressed = {
      ...job,
      revision: 4,
      status: "In Progress",
      notes: "New site update",
      actualMaterialCost: 80,
    };
    expect(scopeBaseFingerprint(progressed, quote)).toBe(
      scopeBaseFingerprint(job, quote),
    );
    expect(
      reviewedScopeProjection(progressed, quote, prepare()).estRevenue,
    ).toBe(1200);
  });
  it("requires current job review, a signature and the exact customer/job agreement", () => {
    expect(() =>
      prepareScopeRevision(
        job,
        quote,
        { ...input, expectedJobRevision: 2 },
        "owner",
        "now",
      ),
    ).toThrow(/changed/i);
    for (const q of [
      { ...quote, customerId: "foreign" },
      { ...quote, convertedJobId: null, jobId: "foreign" },
      { ...quote, signature: "" },
      { ...quote, status: "Draft" },
    ])
      expect(() => prepareScopeRevision(job, q, input, "owner", "now")).toThrow(
        /signed agreement/i,
      );
    expect(() =>
      prepareScopeRevision(
        job,
        quote,
        { ...input, forecastReviewed: false },
        "owner",
        "now",
      ),
    ).toThrow(/review/i);
  });
  it.each([-1, Infinity, NaN, 0.001])(
    "rejects unsupported additional prices %s rather than changing the signed baseline",
    (additionalPrice) => {
      expect(() =>
        prepareScopeRevision(
          job,
          quote,
          { ...input, additionalPrice },
          "owner",
          "now",
        ),
      ).toThrow(/amount/i);
    },
  );
  it("reports a lower revised margin while preserving pre-existing forecast profit components", () => {
    const m = prepareScopeRevision(
      job,
      quote,
      { ...input, additionalPrice: 100, additionalMaterialCost: 150 },
      "owner",
      "now",
    );
    expect(reviewedScopeProjection(job, quote, m)).toMatchObject({
      estGrossProfit: 500,
      marginDecreased: true,
    });
  });
  it("requires a stored quote fingerprint and never classifies an arbitrary estimate as a change order", () => {
    expect(readScopeRevision({ sellingPrice: 1000 })).toBeNull();
    expect(() => readScopeRevision({ scopeRevision: prepare() })).toThrow(
      /source review/i,
    );
    const fields = {
      ...quote,
      estimatedPrice: 200,
      depositType: "none" as const,
      depositValue: 0,
      paymentTerms: "Existing agreement terms",
      scopeOfWork: "Additional only",
    };
    const bound = {
      ...prepare(),
      proposalFingerprint: scopeProposalFingerprint(fields),
    };
    expect(readScopeRevision({ scopeRevision: bound })).toEqual(bound);
    expect(
      scopeProposalFingerprint({ ...fields, estimatedPrice: 201 }),
    ).not.toBe(bound.proposalFingerprint);
  });
});

it("binds a request to the exact reviewed job revision instead of silently accepting a new baseline", () => {
  const first = prepare();
  const later = prepareScopeRevision(
    { ...job, revision: 4 },
    quote,
    { ...input, expectedJobRevision: 4 },
    "owner",
    "2026-12-15",
  );
  expect(later.requestFingerprint).not.toBe(first.requestFingerprint);
  expect(first).toHaveProperty("expectedJobRevision", 3);
});
it.each([
  "materialAssumptions",
  "exclusions",
  "warrantyNote",
  "expectedTimeline",
  "projectLocation",
  "customerName",
])("protects changed signed public term %s", (field) => {
  const fields = {
    ...quote,
    depositType: "none" as const,
    depositValue: 0,
    paymentTerms: "Existing agreement terms",
    materialAssumptions: "Reviewed",
    exclusions: "No extras",
    warrantyNote: "Standard",
    expectedTimeline: "Agreed",
    projectLocation: "Site",
    customerName: "Fictional Customer",
  };
  expect(
    scopeProposalFingerprint({ ...fields, [field]: "Different signed term" }),
  ).not.toBe(scopeProposalFingerprint(fields));
});
it("reconciles PostgreSQL REAL readback to its exact cent forecast without changing stored actuals", () => {
  const decimal = {
    ...job,
    estRevenue: Math.fround(1000.12),
    materialEstimate: Math.fround(200.12),
    laborEstimate: Math.fround(200.12),
    estGrossProfit: Math.fround(599.88),
  };
  const meta = prepareScopeRevision(
    decimal,
    quote,
    input,
    "owner",
    "2026-12-15",
  );
  expect(reviewedScopeProjection(decimal, quote, meta)).toMatchObject({
    estRevenue: 1200.12,
    materialEstimate: 250.12,
    laborEstimate: 250.12,
    estGrossProfit: 699.88,
  });
});
it("rejects an unsupported resulting gross-profit range before any forecast is written", () => {
  const zero = {
    ...job,
    estRevenue: 0,
    materialEstimate: 0,
    laborEstimate: 0,
    estGrossProfit: 0,
  };
  const meta = prepareScopeRevision(
    zero,
    quote,
    {
      ...input,
      additionalPrice: 0,
      additionalMaterialCost: 600000,
      additionalLaborCost: 600000,
    },
    "owner",
    "2026-12-15",
  );
  expect(() => reviewedScopeProjection(zero, quote, meta)).toThrow(
    /gross profit|forecast/i,
  );
});

it.each(["address", "city", "flooringType", "customerName"])(
  "holds a reviewed additional quote if the job's visible identity or site field %s changed",
  (field) => {
    const located = {
      ...job,
      address: "Original site",
      city: "Test City",
      flooringType: "Tile",
      customerName: "Fictional Customer",
    };
    const meta = prepareScopeRevision(
      located,
      quote,
      input,
      "owner",
      "2026-12-15",
    );
    expect(() =>
      reviewedScopeProjection(
        { ...located, [field]: "Changed site or identity" },
        quote,
        meta,
      ),
    ).toThrow(/changed/);
  },
);
