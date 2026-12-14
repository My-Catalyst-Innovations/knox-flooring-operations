import { cutoverFixture } from "./financial-cutover.fixture";
import { describe, it, expect } from "vitest";
import {
  financialCutoverCents,
  parseFinancialCutover,
} from "@workspace/domain";

describe("historical financial cutover graph", () => {
  it("keeps deposits and cash separate with exact AR/AP controls and unknown completeness", () => {
    const graph = parseFinancialCutover(cutoverFixture());
    expect(graph.totals).toEqual({
      arGrossCents: 140000,
      arDepositCents: 20000,
      arCashCents: 70000,
      arCreditCents: 0,
      arOpenCents: 50000,
      apGrossCents: 70000,
      apDepositCents: 0,
      apCashCents: 20000,
      apCreditCents: 0,
      apOpenCents: 50000,
    });
    expect(graph.warnings).toHaveLength(1);
    expect(graph.documents[1].dueDate).toBeNull();
  });
  it("keeps a credit separate from cash", () => {
    const f = cutoverFixture();
    f.files.settlements.csv = f.files.settlements.csv.replace(
      "PAY01,ar,cash_payment",
      "PAY01,ar,credit",
    );
    const g = parseFinancialCutover(f);
    expect(g.totals.arCreditCents).toBe(30000);
    expect(g.totals.arCashCents).toBe(40000);
    expect(g.totals.arOpenCents).toBe(50000);
  });
  it.each([
    "1e3",
    "$1.00",
    "1,000.00",
    "-1",
    "NaN",
    "Infinity",
    "0.001",
    " 1.00",
    "01.00",
    "90071992547409.92",
  ])("rejects ambiguous/unsafe money %s", (value) =>
    expect(() => financialCutoverCents(value)).toThrow(),
  );
  it("refuses cross-party allocations rather than moving a deposit", () => {
    const f = cutoverFixture();
    f.files.allocations.csv = f.files.allocations.csv.replace(
      "DEP01,AR01",
      "DEP01,AR02",
    );
    expect(() => parseFinancialCutover(f)).toThrow(/cross parties/);
  });
  it("refuses global over-allocation of the same source settlement", () => {
    const f = cutoverFixture();
    f.files.allocations.csv += "EXTRA,DEP01,AR01,0.01\n";
    expect(() => parseFinancialCutover(f)).toThrow(/allocated more/);
  });
  it("refuses a one-cent source balance discrepancy", () => {
    const f = cutoverFixture();
    f.files.documents.csv = f.files.documents.csv.replace(
      "1000.00,500.00",
      "1000.00,500.01",
    );
    expect(() => parseFinancialCutover(f)).toThrow(/Source open/);
  });
  it("refuses unknown allocation history instead of assuming unpaid", () => {
    const f = cutoverFixture();
    f.files.documents.csv = f.files.documents.csv.replace(
      "500.00,true",
      "500.00,false",
    );
    expect(() => parseFinancialCutover(f)).toThrow(/unknown/);
  });
  it("retains leading-zero source IDs and formula-looking references as literal text", () => {
    const f = cutoverFixture();
    f.files.documents.csv = f.files.documents.csv
      .replaceAll("AR01", "00001")
      .replace("OLD-INV-01", "=SUM(A1)");
    f.files.allocations.csv = f.files.allocations.csv.replaceAll(
      "AR01",
      "00001",
    );
    const g = parseFinancialCutover(f);
    expect(g.documents[0].sourceId).toBe("00001");
    expect(g.documents[0].reference).toBe("=SUM(A1)");
  });
  it("rejects source dates after cutover and invalid calendar dates", () => {
    const f = cutoverFixture();
    f.files.settlements.csv = f.files.settlements.csv.replace(
      "2026-11-02",
      "2026-12-11",
    );
    expect(() => parseFinancialCutover(f)).toThrow(/after/);
    expect(() =>
      parseFinancialCutover({ ...cutoverFixture(), cutoverDate: "2026-02-30" }),
    ).toThrow();
  });
  it("rejects duplicate identities, unsupported refunds and missing exact headers", () => {
    const f = cutoverFixture();
    f.files.settlements.csv = f.files.settlements.csv.replace(
      "cash_payment",
      "refund",
    );
    expect(() => parseFinancialCutover(f)).toThrow(/Unsupported/);
    const d = cutoverFixture();
    d.files.documents.csv += "AR01,ar,C01,,DUP,2026-01-01,,1,1,true\n";
    expect(() => parseFinancialCutover(d)).toThrow(/Duplicate/);
    const h = cutoverFixture();
    h.files.documents.csv = h.files.documents.csv.replace(
      "gross_amount",
      "amount",
    );
    expect(() => parseFinancialCutover(h)).toThrow(/template/);
  });
});
