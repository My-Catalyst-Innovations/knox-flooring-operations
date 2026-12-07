import { describe, expect, it } from "vitest";
import { allDayCoordinate, calendarCoordinate, easternCandidates, easternInput, easternInstant, savedOccurrence } from "./business-calendar";

describe("Eastern calendar dates and instants", () => {
  it.each([
    ["2026-12-10T05:00:00Z", "2026-12-10T00:00"],
    ["2026-07-10T04:00:00Z", "2026-07-10T00:00"],
    ["2026-12-01T04:30:00Z", "2026-11-30T23:30"],
    ["2026-03-08T06:30:00Z", "2026-03-08T01:30"],
    ["2026-03-08T07:30:00Z", "2026-03-08T03:30"],
  ])("preserves business date for %s", (instant, input) => {
    expect(easternInput(instant)).toBe(input);
    expect(calendarCoordinate(instant).toISOString().slice(0, 16)).toBe(input);
    expect(easternInstant(input).toISOString()).toBe(new Date(instant).toISOString());
  });
  it("stores all-day dates at Eastern midnight rather than device midnight", () => {
    expect(easternInstant("2026-12-10").toISOString()).toBe("2026-12-10T05:00:00.000Z");
    expect(easternInstant("2026-07-10").toISOString()).toBe("2026-07-10T04:00:00.000Z");
  });
  it.each([
    ["2026-12-10T00:00:00Z", "2026-12-10"],
    ["2026-12-10T23:59:59Z", "2026-12-10"],
    ["2026-12-10T05:00:00Z", "2026-12-10"],
    ["2026-07-10T04:00:00Z", "2026-07-10"],
  ])("preserves the inclusive all-day date for %s", (instant, date) => {
    expect(allDayCoordinate(instant).toISOString()).toBe(`${date}T00:00:00.000Z`);
  });
  it("does not turn an invalid all-day value into a calendar date", () => {
    expect(Number.isNaN(allDayCoordinate("invalid").getTime())).toBe(true);
  });
  it.each(["2026-03-08T02:30", "2026-02-30T12:00", "2026-04-31", "2026-12-10T25:00", "nonsense"])("rejects invalid or skipped time %s", input => {
    expect(easternCandidates(input)).toEqual([]);
    expect(() => easternInstant(input)).toThrow(/does not exist|invalid/);
  });
  it("requires an explicit selection for the repeated hour", () => {
    expect(() => easternInstant("2026-11-01T01:30")).toThrow(/occurs twice/);
    expect(easternInstant("2026-11-01T01:30", "earlier").toISOString()).toBe("2026-11-01T05:30:00.000Z");
    expect(easternInstant("2026-11-01T01:30", "later").toISOString()).toBe("2026-11-01T06:30:00.000Z");
    expect(savedOccurrence("2026-11-01T05:30:00Z")).toBe("earlier");
    expect(savedOccurrence("2026-11-01T06:30:00Z")).toBe("later");
  });
});
