import { describe, expect, it } from "vitest";
import {
  financialMoney,
  financialSourceError,
  historicalSettlementLabel,
  readFinancialSource,
  sourceControlCents,
} from "./financial-cutover";

describe("historical source input boundaries", () => {
  it("keeps unknown controls distinct from an explicit zero and preserves exact cents", () => {
    expect(sourceControlCents("")).toBeNull();
    expect(sourceControlCents("0")).toBe(0);
    expect(sourceControlCents("500.01")).toBe(50001);
    for (const value of [
      "-1",
      "1e2",
      "1,000.00",
      "1.001",
      "Infinity",
      "9007199254740992",
    ])
      expect(sourceControlCents(value)).toBeNull();
    expect(financialMoney(null)).toBe("Unknown");
    expect(financialMoney(0)).toBe("$0.00");
    expect(sourceControlCents("90071992547409.91")).toBe(
      Number.MAX_SAFE_INTEGER,
    );
    expect(financialMoney(Number.MAX_SAFE_INTEGER)).toBe(
      "$90,071,992,547,409.91",
    );
    expect(financialMoney(-1)).toBe("-$0.01");
    expect(historicalSettlementLabel(0)).toBe("Settled as of this source date");
  });
  it("retains UTF-8 BOM and source bytes but rejects invalid encoding instead of retaining an older file", async () => {
    const raw = new Uint8Array([
      0xef,
      0xbb,
      0xbf,
      ...new TextEncoder().encode("id,name\r\n00001,Source\r\n"),
    ]);
    const file = {
      name: "source.csv",
      size: raw.length,
      arrayBuffer: async () => raw.buffer,
    } as File;
    const source = await readFinancialSource(file);
    expect(source.csv).toBe("\ufeffid,name\r\n00001,Source\r\n");
    const invalid = {
      name: "invalid.csv",
      size: 1,
      arrayBuffer: async () => new Uint8Array([0xff]).buffer,
    } as File;
    await expect(readFinancialSource(invalid)).rejects.toThrow(
      "previous file has been cleared",
    );
  });
  it("requires every complete source and enforces the combined byte limit", () => {
    expect(financialSourceError({})).toContain("all three");
    const file = { fileName: "header.csv", csv: "header\r\n" };
    expect(
      financialSourceError({
        documents: file,
        settlements: file,
        allocations: file,
      }),
    ).toBeNull();
    expect(
      financialSourceError({
        documents: { ...file, csv: "é".repeat(524288) },
        settlements: file,
        allocations: file,
      }),
    ).toContain("exceed");
  });
});
