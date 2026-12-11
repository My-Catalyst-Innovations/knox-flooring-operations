import { financialCutoverColumns as columns } from "@workspace/domain";
export function cutoverFixture() {
  const source = (kind: keyof typeof columns, rows: string[]) => ({
    fileName: `${kind}.csv`,
    csv: columns[kind].join(",") + "\r\n" + rows.join("\r\n") + "\r\n",
  });
  return {
    sourceSystem: "fictional-old-system",
    batchKey: "CUTOVER-001",
    cutoverDate: "2026-12-10",
    currency: "USD" as const,
    creditsAndRefundsCompleteness: "unknown" as const,
    controls: { arOpenCents: 50000, apOpenCents: 50000 },
    files: {
      documents: source("documents", [
        "AR01,ar,C01,JOB01,OLD-INV-01,2026-11-01,2026-12-20,1000.00,500.00,true",
        "AR02,ar,C02,,OLD-INV-02,2026-11-01,,400.00,0.00,true",
        "AP01,ap,V01,,OLD-BILL-01,2026-11-01,,600.00,500.00,true",
        "AP02,ap,V02,,OLD-BILL-02,2026-11-01,,100.00,0.00,true",
      ]),
      settlements: source("settlements", [
        "DEP01,ar,deposit,C01,2026-11-01,200.00",
        "PAY01,ar,cash_payment,C01,2026-11-02,300.00",
        "PAY02,ar,cash_payment,C02,2026-11-03,400.00",
        "APPAY01,ap,cash_payment,V01,2026-11-01,100.00",
        "APPAY02,ap,cash_payment,V02,2026-11-01,100.00",
      ]),
      allocations: source("allocations", [
        "DEP01-AR01,DEP01,AR01,200.00",
        "PAY01-AR01,PAY01,AR01,300.00",
        "PAY02-AR02,PAY02,AR02,400.00",
        "APPAY01-AP01,APPAY01,AP01,100.00",
        "APPAY02-AP02,APPAY02,AP02,100.00",
      ]),
    },
  };
}
