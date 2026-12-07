import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { measurementEstimateRooms, type EstimateInput, type MeasuredRoomRecord } from "@workspace/domain";
import { DomainError } from "./operations-rules";

type SourceLead = { id: string; customerId?: string | null; siteId?: string | null };
// Existing demo/import identifiers are text keys, not necessarily UUIDs.
export const estimateMeasurementSourceSchema = z.object({
  id: z.string().min(1).max(200), leadId: z.string().min(1).max(200),
  label: z.string().max(500), updatedAt: z.string().datetime({ offset: true }),
});
export async function reviewEstimateMeasurementSource(
  input: EstimateInput,
  previous: EstimateInput | undefined,
  load: (id: string, leadId: string) => Promise<{ measurement?: MeasuredRoomRecord; lead?: SourceLead }>,
) {
  const source = input.measurementSource;
  if (previous?.measurementSource) {
    if (!isDeepStrictEqual(source, previous.measurementSource) || input.leadId !== previous.leadId ||
        input.customerId !== previous.customerId || input.siteId !== previous.siteId)
      throw new DomainError(409, "This estimate keeps its original measurement and lead identity. Start a new estimate to use another source.");
    // Saved geometry is an editable snapshot. Source edits/deletion must never
    // refresh it, invalidate an unrelated draft edit, or overwrite reviewed work.
    return;
  }
  if (!source) return;
  if (!input.leadId || input.leadId !== source.leadId)
    throw new DomainError(400, "The selected measurement must belong to this lead.");
  const { measurement, lead } = await load(source.id, source.leadId);
  if (!measurement || !lead || lead.id !== input.leadId || measurement.id !== source.id || measurement.leadId !== input.leadId)
    throw new DomainError(404, "The selected lead measurement is unavailable. Return to the lead and choose a saved measurement.");
  if ((lead.customerId ?? undefined) !== input.customerId || (lead.siteId ?? undefined) !== input.siteId)
    throw new DomainError(409, "The lead's customer or location changed. Return to the lead and reopen its measurement.");
  if (measurement.updatedAt !== source.updatedAt)
    throw new DomainError(409, "This measurement changed after it was opened. Return to the lead and review the current measurement before creating an estimate.");
  const { issues } = measurementEstimateRooms(measurement);
  if (issues.length) throw new DomainError(422, issues.join(" "));
  input.measurementSource = { id: measurement.id, leadId: lead.id, label: measurement.label, updatedAt: measurement.updatedAt };
}
