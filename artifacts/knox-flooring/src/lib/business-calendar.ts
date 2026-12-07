// Calendar dates are wall-clock coordinates, represented with UTC accessors only.
// They are never persisted directly. Stored timestamps remain real instants.
const zone = "America/New_York";
const formatter = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
export type TimeOccurrence = "" | "earlier" | "later";

export function easternInput(value: Date | string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  const parts = Object.fromEntries(formatter.formatToParts(date).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

export function calendarCoordinate(value: Date | string = new Date()): Date {
  const input = easternInput(value);
  return input ? new Date(`${input}:00.000Z`) : new Date(NaN);
}

/** All-day task timestamps carry an inclusive calendar date, matching the
 * Google adapter's UTC date convention. They are not timed appointments: UTC
 * midnight from an import must not become the previous Eastern calendar day.
 * Existing local Eastern-midnight rows have the same UTC date and stay valid. */
export function allDayCoordinate(value: Date | string): Date {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? new Date(`${date.toISOString().slice(0, 10)}T00:00:00.000Z`) : new Date(NaN);
}

export function easternCandidates(input: string): Date[] {
  const full = /^\d{4}-\d{2}-\d{2}$/.test(input) ? `${input}T00:00` : input;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(full)) return [];
  const coordinate = new Date(`${full}:00.000Z`);
  if (!Number.isFinite(coordinate.getTime()) || coordinate.toISOString().slice(0, 16) !== full) return [];
  // Derive candidate offsets from Intl on both sides of a clock transition.
  const offsets = new Set<number>();
  for (const days of [-2, 0, 2]) {
    const sample = new Date(coordinate.getTime() + days * 86400000);
    offsets.add(calendarCoordinate(sample).getTime() - sample.getTime());
  }
  return [...offsets].map(offset => new Date(coordinate.getTime() - offset))
    .filter(candidate => easternInput(candidate) === full).sort((a, b) => a.getTime() - b.getTime());
}

export function easternInstant(input: string, occurrence: TimeOccurrence = ""): Date {
  const candidates = easternCandidates(input);
  if (!candidates.length) throw new Error("This Eastern time does not exist or the date is invalid. Choose a valid time outside the daylight-saving clock change.");
  if (candidates.length > 1 && !occurrence) throw new Error("This Eastern time occurs twice when daylight saving ends. Choose the first or second occurrence.");
  return candidates[occurrence === "later" ? candidates.length - 1 : 0];
}

export function savedOccurrence(value: string): TimeOccurrence {
  const candidates = easternCandidates(easternInput(value));
  if (candidates.length < 2) return "";
  return new Date(value).getTime() >= candidates[1].getTime() ? "later" : "earlier";
}
