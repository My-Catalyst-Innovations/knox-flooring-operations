import { createHash } from "node:crypto";
import { DomainError } from "./operations-rules";
import type { JobRow, ProposalRow } from "@workspace/db";

export type AdditionalScopeInput = {
  requestKey: string;
  baseProposalId: string;
  expectedJobRevision: number;
  description: string;
  additionalPrice: number;
  additionalMaterialCost: number;
  additionalLaborCost: number;
  forecastReviewed: boolean;
};
export type ScopeRevisionMetadata = {
  version: 1;
  kind: "additional_scope";
  requestKey: string;
  requestFingerprint: string;
  jobId: string;
  baseProposalId: string;
  expectedJobRevision: number;
  baseFingerprint: string;
  description: string;
  additionalPrice: number;
  additionalMaterialCost: number;
  additionalLaborCost: number;
  reviewedBy: string;
  reviewedAt: string;
  proposalFingerprint?: string;
};
type JobBase = Pick<
  JobRow,
  | "id"
  | "jobNumber"
  | "customerId"
  | "siteId"
  | "revision"
  | "rooms"
  | "scopeOfWork"
  | "squareFootage"
  | "estRevenue"
  | "materialEstimate"
  | "laborEstimate"
  | "estGrossProfit"
> &
  Partial<Pick<JobRow, "address" | "city" | "flooringType" | "customerName">>;
type PublicTerms = Pick<
  ProposalRow,
  | "jobId"
  | "customerId"
  | "siteId"
  | "scopeOfWork"
  | "lineItems"
  | "roomList"
  | "estimatedPrice"
> &
  Partial<
    Pick<
      ProposalRow,
      | "customerName"
      | "projectLocation"
      | "flooringType"
      | "totalSqFt"
      | "expectedTimeline"
      | "materialAssumptions"
      | "exclusions"
      | "warrantyNote"
      | "depositType"
      | "depositValue"
      | "paymentTerms"
    >
  >;
type QuoteBase = PublicTerms &
  Pick<
    ProposalRow,
    "id" | "convertedJobId" | "status" | "revision" | "acceptedAt" | "signature"
  >;
const SHA = /^[a-f0-9]{64}$/,
  UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`,
      )
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
export function scopeFingerprint(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}
export function scopeProposalFingerprint(quote: PublicTerms): string {
  return scopeFingerprint(
    Object.fromEntries(
      [
        "jobId",
        "customerId",
        "siteId",
        "customerName",
        "projectLocation",
        "flooringType",
        "scopeOfWork",
        "lineItems",
        "roomList",
        "totalSqFt",
        "estimatedPrice",
        "expectedTimeline",
        "materialAssumptions",
        "exclusions",
        "warrantyNote",
        "depositType",
        "depositValue",
        "paymentTerms",
      ].map((key) => [key, quote[key as keyof PublicTerms] ?? null]),
    ),
  );
}
function money(value: unknown, name: string): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > 1_000_000 ||
    Math.abs(value * 100 - Math.round(value * 100)) > 0.000001
  )
    throw new DomainError(
      400,
      `${name} must be a nonnegative amount with at most two decimal places.`,
    );
  return Math.round(value * 100) / 100;
}
function known(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}
function storedMoney(value: unknown, name: string, signed = false) {
  if (!known(value) || (!signed && value < 0) || Math.abs(value) > 1_000_000)
    throw new DomainError(409, `${name} needs a known reviewed forecast.`);
  const cents = Math.round(value * 100),
    exact = cents / 100;
  if (value !== exact && value !== Math.fround(exact))
    throw new DomainError(
      409,
      `${name} is not represented by an exact cent amount. Review the source forecast.`,
    );
  return exact;
}
export function scopeCurrentForecast(job: JobBase) {
  const revenue = storedMoney(job.estRevenue, "Revenue"),
    materialCost = storedMoney(job.materialEstimate, "Material cost"),
    laborCost = storedMoney(job.laborEstimate, "Labor cost"),
    grossProfit = storedMoney(job.estGrossProfit, "Gross profit", true);
  return {
    revenue,
    materialCost,
    laborCost,
    grossProfit,
    marginPct: revenue > 0 ? (grossProfit / revenue) * 100 : 0,
  };
}
function requestValues(input: AdditionalScopeInput) {
  if (
    !UUID.test(input.requestKey) ||
    !input.baseProposalId ||
    !Number.isInteger(input.expectedJobRevision) ||
    input.expectedJobRevision < 1 ||
    typeof input.description !== "string" ||
    input.description.trim().length < 10 ||
    input.description.trim().length > 2000 ||
    input.forecastReviewed !== true
  )
    throw new DomainError(
      400,
      "Provide an additional-work description, current review and valid request reference.",
    );
  return {
    description: input.description.trim(),
    additionalPrice: money(input.additionalPrice, "Additional price"),
    additionalMaterialCost: money(
      input.additionalMaterialCost,
      "Additional material cost",
    ),
    additionalLaborCost: money(
      input.additionalLaborCost,
      "Additional labor cost",
    ),
  };
}
export function scopeRequestFingerprint(
  jobId: string,
  input: AdditionalScopeInput,
) {
  return scopeFingerprint({
    ...requestValues(input),
    jobId,
    baseProposalId: input.baseProposalId,
    expectedJobRevision: input.expectedJobRevision,
  });
}
export function scopeBaseFingerprint(job: JobBase, quote: QuoteBase): string {
  return scopeFingerprint({
    job: {
      id: job.id,
      address: job.address ?? null,
      city: job.city ?? null,
      flooringType: job.flooringType ?? null,
      customerName: job.customerName ?? null,
      customerId: job.customerId,
      siteId: job.siteId,
      rooms: job.rooms,
      scopeOfWork: job.scopeOfWork,
      squareFootage: job.squareFootage,
      estRevenue: job.estRevenue,
      materialEstimate: job.materialEstimate,
      laborEstimate: job.laborEstimate,
      estGrossProfit: job.estGrossProfit,
    },
    acceptedAgreement: {
      id: quote.id,
      convertedJobId: quote.convertedJobId,
      status: quote.status,
      revision: quote.revision,
      acceptedAt: quote.acceptedAt,
      signature: quote.signature,
      publicTermsFingerprint: scopeProposalFingerprint(quote),
    },
  });
}
export function prepareScopeRevision(
  job: JobBase,
  quote: QuoteBase,
  input: AdditionalScopeInput,
  actor: string,
  now: string,
): ScopeRevisionMetadata {
  const values = requestValues(input);
  if (job.revision !== input.expectedJobRevision)
    throw new DomainError(
      409,
      "The job changed. Refresh and review it before preparing additional work.",
    );
  if (
    !job.customerId ||
    job.customerId !== quote.customerId ||
    job.siteId !== quote.siteId ||
    ![quote.jobId, quote.convertedJobId].includes(job.id) ||
    quote.id !== input.baseProposalId ||
    quote.status !== "Accepted" ||
    !quote.acceptedAt ||
    !quote.signature.trim()
  )
    throw new DomainError(
      409,
      "Choose the original signed agreement for this exact customer and job.",
    );
  if (
    !actor ||
    ![
      job.estRevenue,
      job.materialEstimate,
      job.laborEstimate,
      job.estGrossProfit,
    ].every(known)
  )
    throw new DomainError(
      400,
      "Review the current revenue and cost forecast before preparing additional work.",
    );
  scopeCurrentForecast(job);
  return {
    version: 1,
    kind: "additional_scope",
    requestKey: input.requestKey,
    requestFingerprint: scopeRequestFingerprint(job.id, input),
    jobId: job.id,
    baseProposalId: quote.id,
    expectedJobRevision: input.expectedJobRevision,
    baseFingerprint: scopeBaseFingerprint(job, quote),
    ...values,
    reviewedBy: actor,
    reviewedAt: now,
  };
}
export function readScopeRevision(
  snapshot: Record<string, unknown> | null | undefined,
): ScopeRevisionMetadata | null {
  if (!snapshot || !Object.hasOwn(snapshot, "scopeRevision")) return null;
  const data = snapshot.scopeRevision as Partial<ScopeRevisionMetadata> | null;
  if (
    !data ||
    data.version !== 1 ||
    data.kind !== "additional_scope" ||
    typeof data.jobId !== "string" ||
    typeof data.baseProposalId !== "string" ||
    !SHA.test(data.baseFingerprint ?? "") ||
    !SHA.test(data.requestFingerprint ?? "") ||
    !SHA.test(data.proposalFingerprint ?? "") ||
    typeof data.description !== "string" ||
    typeof data.requestKey !== "string" ||
    !data.reviewedBy ||
    typeof data.reviewedAt !== "string" ||
    !Number.isFinite(Date.parse(data.reviewedAt)) ||
    !Number.isInteger(data.expectedJobRevision) ||
    Number(data.expectedJobRevision) < 1
  )
    throw new DomainError(
      409,
      "This additional-work record needs source review before it can be used.",
    );
  const input: AdditionalScopeInput = {
    requestKey: data.requestKey,
    baseProposalId: data.baseProposalId,
    expectedJobRevision: data.expectedJobRevision!,
    description: data.description,
    additionalPrice: data.additionalPrice!,
    additionalMaterialCost: data.additionalMaterialCost!,
    additionalLaborCost: data.additionalLaborCost!,
    forecastReviewed: true,
  };
  if (scopeRequestFingerprint(data.jobId, input) !== data.requestFingerprint)
    throw new DomainError(
      409,
      "This additional-work request no longer matches its saved review.",
    );
  return data as ScopeRevisionMetadata;
}
export function reviewedScopeProjection(
  job: JobBase,
  original: QuoteBase,
  change: ScopeRevisionMetadata,
) {
  if (
    change.jobId !== job.id ||
    change.baseProposalId !== original.id ||
    change.baseFingerprint !== scopeBaseFingerprint(job, original)
  )
    throw new DomainError(
      409,
      "The agreed scope or forecast changed. Review a fresh additional-work draft; the original agreement is preserved.",
    );
  const current = scopeCurrentForecast(job);
  const estRevenue = money(
      current.revenue + change.additionalPrice,
      "Revised revenue",
    ),
    materialEstimate = money(
      current.materialCost + change.additionalMaterialCost,
      "Revised material cost",
    ),
    laborEstimate = money(
      current.laborCost + change.additionalLaborCost,
      "Revised labor cost",
    );
  const estGrossProfit =
    Math.round(
      (current.grossProfit +
        change.additionalPrice -
        change.additionalMaterialCost -
        change.additionalLaborCost) *
        100,
    ) / 100;
  storedMoney(estGrossProfit, "Revised gross profit", true);
  const grossMarginPct =
      estRevenue > 0 ? (estGrossProfit / estRevenue) * 100 : 0,
    baselineMargin = current.revenue > 0 ? current.marginPct : null;
  return {
    estRevenue,
    materialEstimate,
    laborEstimate,
    estGrossProfit,
    grossMarginPct,
    marginDecreased: baselineMargin !== null && grossMarginPct < baselineMargin,
    scopeOfWork:
      `${job.scopeOfWork}\n\nAccepted additional work: ${change.description}`.trim(),
  };
}
