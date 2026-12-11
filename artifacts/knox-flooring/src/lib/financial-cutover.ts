export const financialFileKinds = [
  "documents",
  "settlements",
  "allocations",
] as const;
export type FinancialFileKind = (typeof financialFileKinds)[number];
export const financialSourceMaxBytes = 1024 * 1024;
export type FinancialSourceFile = { fileName: string; csv: string };
export type FinancialSources = Record<FinancialFileKind, FinancialSourceFile>;

export function sourceControlCents(value: string): number | null {
  if (!/^\d{1,14}(?:\.\d{1,2})?$/.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  const cents = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
  return cents <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(cents) : null;
}

export function financialMoney(cents: number | null | undefined): string {
  if (typeof cents !== "number" || !Number.isSafeInteger(cents))
    return "Unknown";
  const value = BigInt(cents),
    absolute = value < 0n ? -value : value;
  return `${value < 0n ? "-" : ""}$${(absolute / 100n).toLocaleString("en-US")}.${(absolute % 100n).toString().padStart(2, "0")}`;
}

export async function readFinancialSource(
  file: File,
): Promise<FinancialSourceFile> {
  if (!file.size || file.size > financialSourceMaxBytes) {
    throw new Error(
      "Choose a nonempty UTF-8 CSV file. All three files together must be no larger than 1 MiB.",
    );
  }
  try {
    const csv = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(await file.arrayBuffer());
    if (csv.includes("\0")) throw new Error("null byte");
    return { fileName: file.name, csv };
  } catch {
    throw new Error(
      "Export this source as UTF-8 CSV and choose it again. The previous file has been cleared.",
    );
  }
}

export function financialSourceError(
  files: Partial<FinancialSources>,
): string | null {
  if (financialFileKinds.some((kind) => !files[kind]?.csv.trim())) {
    return "Choose all three source files. Use the supplied header-only file when there are no settlements or allocations.";
  }
  const bytes = financialFileKinds.reduce(
    (sum, kind) => sum + new TextEncoder().encode(files[kind]!.csv).length,
    0,
  );
  return bytes > financialSourceMaxBytes
    ? "The combined source files exceed 1 MiB. Split the source into a smaller complete batch."
    : null;
}

export function historicalSettlementLabel(openCents: number): string {
  return openCents === 0
    ? "Settled as of this source date"
    : "Open as of this source date";
}
