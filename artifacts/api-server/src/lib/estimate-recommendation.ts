import { z } from "zod";

const text = z.string().trim().min(1);
const textList = z.array(text);

// Provider structured output is a request contract, not a runtime trust boundary.
// Validate again before showing a live recommendation or recording success.
export const estimateRecommendation = z.object({
  scopeOfWork: text,
  recommendedProducts: textList,
  wasteFactor: z.number().finite().min(0).max(30),
  wasteExplanation: text,
  labor: z.object({
    hours: z.number().finite().min(1),
    crewSize: z.number().int().min(1),
    durationDays: z.number().int().min(1),
  }).strict(),
  preparation: textList,
  risks: textList,
  missingInformation: textList,
  marginWarnings: textList,
  proposalSummary: text,
  internalNotes: text,
  confidence: z.enum(["low", "medium", "high"]),
  suppliedFacts: z.object({
    flooringType: z.string(),
    squareFeet: z.number().finite().nonnegative(),
    roomsCount: z.number().int().nonnegative(),
    city: z.string(),
  }).strict(),
  assumptions: textList,
}).strict();

export const estimateContext = z.object({
  flooringType: z.string().default("flooring"),
  rooms: z.array(z.object({
    length: z.number().finite().nonnegative(),
    width: z.number().finite().nonnegative(),
  }).passthrough()).default([]),
  customer: z.object({ city: z.string().optional() }).passthrough().optional(),
  catalog: z.array(z.object({ id: text }).passthrough()).default([]),
}).passthrough();

export type EstimateContext = z.infer<typeof estimateContext>;

export function estimateFacts(input: EstimateContext) {
  return {
    flooringType: input.flooringType,
    squareFeet: input.rooms.reduce((sum, room) => sum + room.length * room.width, 0),
    roomsCount: input.rooms.length,
    city: input.customer?.city ?? "",
  };
}

export function validateEstimateRecommendation(value: unknown, input: EstimateContext) {
  const parsed = estimateRecommendation.safeParse(value);
  if (!parsed.success) throw new Error("AI returned an incomplete or invalid recommendation. Review the rule-based guidance instead.");
  const result = parsed.data;
  const facts = estimateFacts(input);
  const matchesFacts = result.suppliedFacts.flooringType === facts.flooringType
    && result.suppliedFacts.city === facts.city
    && result.suppliedFacts.roomsCount === facts.roomsCount
    && Math.abs(result.suppliedFacts.squareFeet - facts.squareFeet) <= 0.000001;
  const catalogIds = new Set(input.catalog.map((product) => product.id));
  if (!matchesFacts || result.recommendedProducts.some((id) => !catalogIds.has(id))) {
    throw new Error("AI recommendations did not match the supplied measurements or catalog. Review the rule-based guidance instead.");
  }
  return result;
}
