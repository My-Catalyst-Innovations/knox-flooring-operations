import { z } from "zod";

const text = z.string().trim().min(1);
const textList = z.array(text);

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
  city: z.string().optional(),
  rooms: z.array(z.object({
    length: z.number().finite().nonnegative(),
    width: z.number().finite().nonnegative(),
  }).passthrough()).default([]),
  customer: z.object({ city: z.string().optional() }).passthrough().optional(),
  catalog: z.array(z.object({ id: text }).passthrough()).default([]),
}).passthrough();

export type EstimateContext = z.infer<typeof estimateContext>;
export type EstimateRecommendation = z.infer<typeof estimateRecommendation>;

export function estimateFacts(input: EstimateContext) {
  return {
    flooringType: input.flooringType,
    squareFeet: input.rooms.reduce((sum, room) => sum + room.length * room.width, 0),
    roomsCount: input.rooms.length,
    city: input.customer?.city ?? input.city ?? "",
  };
}

export function validateEstimateRecommendation(value: unknown, input: EstimateContext) {
  const result = estimateRecommendation.parse(value);
  const facts = estimateFacts(input);
  const matchesFacts = result.suppliedFacts.flooringType === facts.flooringType
    && result.suppliedFacts.city === facts.city
    && result.suppliedFacts.roomsCount === facts.roomsCount
    && result.suppliedFacts.squareFeet === facts.squareFeet;
  const catalogIds = new Set(input.catalog.map(product => product.id));
  if (!matchesFacts || result.recommendedProducts.some(id => !catalogIds.has(id))) {
    throw new Error("Recommendation does not match the supplied facts or catalog");
  }
  return result;
}
