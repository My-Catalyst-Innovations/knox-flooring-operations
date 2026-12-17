import type { EstimateInput } from "./estimate-engine";

export interface EstimateMeasurementSource {
  id: string;
  leadId: string;
  label: string;
  updatedAt: string;
}
export interface MeasuredRoomRecord {
  id: string;
  leadId?: string | null;
  label: string;
  updatedAt: string;
  totalSqft: number;
  rooms: { name: string; sqft: number; lengthFt?: number; widthFt?: number; product?: string }[];
}

// The measurement editor stores areas to hundredths; estimates retain the
// recorded dimensions and calculate quantities to six places. Never infer a
// rectangle from area alone or substitute a bounding box for imported geometry.
const hundredths = (n: number) => Math.round(n * 100);
const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
export function measurementEstimateRooms(record: MeasuredRoomRecord) {
  const issues: string[] = [];
  const rooms: EstimateInput["rooms"] = [];
  const sourceRooms = Array.isArray(record.rooms) ? record.rooms : [];
  if (sourceRooms.length === 0)
    issues.push("Add measured rooms with length and width before creating an estimate.");
  if (sourceRooms.length > 200) issues.push("Split this measurement into at most 200 rooms per estimate.");
  let savedTotal = 0;
  for (const [index, room] of sourceRooms.entries()) {
    const name = typeof room?.name === "string" ? room.name.trim() : "";
    if (!name) issues.push(`Room ${index + 1}: enter a room name.`);
    if (!room || typeof room !== "object") { issues.push(`Room ${index + 1}: review its recorded dimensions.`); continue; }
    if (!positive(room.lengthFt) || !positive(room.widthFt)) {
      issues.push(`${name}: enter positive length and width in feet. Square footage alone cannot define this room.`);
      continue;
    }
    const area = room.lengthFt * room.widthFt;
    if (!Number.isSafeInteger(Math.round(area * 1e6)) || Math.round(area * 1e6) <= 0) {
      issues.push(`${name}: dimensions exceed the estimator's supported precision.`);
      continue;
    }
    if (!positive(room.sqft) || hundredths(area) !== hundredths(room.sqft)) {
      issues.push(`${name}: length × width is ${(hundredths(area) / 100).toFixed(2)} sq ft, but saved area is ${room.sqft} sq ft. Correct the measurement or split irregular geometry into measured rectangles; do not use an inferred bounding box.`);
    }
    savedTotal += room.sqft;
    rooms.push({ id: `measurement:${record.id}:room:${index + 1}`, name: room.name, length: room.lengthFt, width: room.widthFt });
  }
  if (!positive(record.totalSqft) || !Number.isSafeInteger(Math.round(savedTotal * 1e6)) || hundredths(savedTotal) !== hundredths(record.totalSqft))
    issues.push(`Saved total (${record.totalSqft} sq ft) must match the sum of the saved room areas. Review the measurement total.`);
  return { rooms, issues };
}
