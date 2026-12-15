import { readCsv } from "./csv";

export const financialCutoverColumns = {
  documents: [
    "source_document_id",
    "direction",
    "source_party_id",
    "source_job_id",
    "reference",
    "document_date",
    "due_date",
    "gross_amount",
    "source_open_amount",
    "allocations_complete",
  ],
  settlements: [
    "source_settlement_id",
    "direction",
    "kind",
    "source_party_id",
    "source_date",
    "total_amount",
  ],
  allocations: [
    "source_allocation_id",
    "source_settlement_id",
    "source_document_id",
    "amount",
  ],
} as const;
export const financialCutoverMaxBytes = 1048576;
export type FinancialCutoverDirection = "ar" | "ap";
export type FinancialCutoverFileKind = keyof typeof financialCutoverColumns;
export type FinancialCutoverFiles = Record<
  FinancialCutoverFileKind,
  { fileName: string; csv: string }
>;
export interface FinancialCutoverDocument {
  sourceId: string;
  direction: FinancialCutoverDirection;
  sourcePartyId: string;
  sourceJobId: string | null;
  reference: string;
  documentDate: string | null;
  dueDate: string | null;
  grossCents: number;
  openCents: number;
  depositCents: number;
  cashCents: number;
  creditCents: number;
}
export interface FinancialCutoverSettlement {
  sourceId: string;
  direction: FinancialCutoverDirection;
  kind: "deposit" | "cash_payment" | "credit";
  sourcePartyId: string;
  sourceDate: string | null;
  totalCents: number;
  allocatedCents: number;
}
export interface FinancialCutoverAllocation {
  sourceId: string;
  settlementSourceId: string;
  documentSourceId: string;
  amountCents: number;
}
export interface FinancialCutoverTotals {
  arGrossCents: number;
  arDepositCents: number;
  arCashCents: number;
  arCreditCents: number;
  arOpenCents: number;
  apGrossCents: number;
  apDepositCents: number;
  apCashCents: number;
  apCreditCents: number;
  apOpenCents: number;
}
export interface FinancialCutoverGraph {
  documents: FinancialCutoverDocument[];
  settlements: FinancialCutoverSettlement[];
  allocations: FinancialCutoverAllocation[];
  totals: FinancialCutoverTotals;
  warnings: string[];
}
export interface FinancialCutoverMapping {
  direction: FinancialCutoverDirection;
  sourcePartyId: string;
  partyId: string;
  partyRevision: number;
  jobs: { sourceJobId: string; jobId: string; jobRevision: number }[];
}
export interface FinancialCutoverDocumentLink {
  sourceDocumentId: string;
  connectionId: string;
  realmId: string;
  environment: "sandbox" | "production";
  entityId: string;
}
export interface FinancialCutoverReconciliation {
  id: string;
  requestKey: string;
  expectedArOpenCents: number;
  expectedApOpenCents: number;
  evidenceReference: string;
  note: string;
  recordedBy: string;
  recordedAt: string;
  matches: boolean;
  providerVerified: false;
  creditsAndRefundsCompletenessConfirmed: boolean;
}
export interface FinancialCutoverAcceptance {
  id: string;
  reconciliationId: string;
  note: string;
  acceptedBy: string;
  acceptedAt: string;
  independentBookkeeperSignoff: false;
}
export interface FinancialCutoverBatch {
  id: string;
  sourceSystem: string;
  batchKey: string;
  cutoverDate: string;
  currency: "USD";
  status: "preview" | "reviewed" | "approved" | "committed";
  revision: number;
  previewFingerprint: string;
  reviewFingerprint: string | null;
  sourceHashes: Record<FinancialCutoverFileKind, string>;
  graph: FinancialCutoverGraph;
  mappedTargets: unknown[];
  mappings: FinancialCutoverMapping[];
  documentLinks: FinancialCutoverDocumentLink[];
  reviewNote: string | null;
  approval: {
    id: string;
    fingerprint: string;
    approvedBy: string;
    approvedAt: string;
  } | null;
  result: {
    documentIds: string[];
    settlementIds: string[];
    allocationIds: string[];
    committedAt: string;
    historicalOnly: true;
    postingAuthority: "quickbooks";
  } | null;
  reconciliations: FinancialCutoverReconciliation[];
  acceptance: FinancialCutoverAcceptance | null;
  readOnlyHistorical: true;
  postingAuthority: "quickbooks";
}
export interface FinancialCutoverChoices {
  customers: { id: string; name: string; revision: number }[];
  suppliers: { id: string; name: string; revision: number }[];
  jobs: {
    id: string;
    name: string;
    customerId: string | null;
    revision: number;
  }[];
  truncated: { customers: boolean; suppliers: boolean; jobs: boolean };
  company: {
    connectionId: string;
    realmId: string;
    environment: "sandbox" | "production";
    companyName: string;
  } | null;
}
export function financialCutoverCents(value: string): number {
  if (!/^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,2})?$/.test(value))
    throw new Error(
      "Money must be an unambiguous nonnegative USD amount with at most two decimals.",
    );
  const [whole, decimal = ""] = value.split(".");
  const cents = BigInt(whole) * 100n + BigInt(decimal.padEnd(2, "0"));
  if (cents > BigInt(Number.MAX_SAFE_INTEGER))
    throw new Error("Money exceeds the supported safe cent limit.");
  return Number(cents);
}
function sum(left: number, right: number) {
  const result = left + right;
  if (!Number.isSafeInteger(result))
    throw new Error("Financial controls exceed the safe cent limit.");
  return result;
}
export function financialCutoverDate(value: string): string {
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    new Date(value + "T00:00:00Z").toISOString().slice(0, 10) !== value
  )
    throw new Error("Use a valid YYYY-MM-DD source date.");
  return value;
}
function sourceId(value: string) {
  if (
    !value ||
    value.length > 160 ||
    value !== value.trim() ||
    /[\p{Cc}]/u.test(value)
  )
    throw new Error(
      "Source identities must be nonblank, at most160 characters, with no control characters or outer spaces.",
    );
  return value;
}
export function parseFinancialCutover(input: {
  files: FinancialCutoverFiles;
  cutoverDate: string;
  controls: { arOpenCents: number; apOpenCents: number };
  creditsAndRefundsCompleteness: "unknown" | "confirmed";
}): FinancialCutoverGraph {
  const date = financialCutoverDate(input.cutoverDate);
  const byteLength = (text: string) => {
    let length = 0;
    for (const character of text) {
      const point = character.codePointAt(0)!;
      length += point < 128 ? 1 : point < 2048 ? 2 : point < 65536 ? 3 : 4;
    }
    return length;
  };
  if (
    Object.values(input.files).reduce((n, f) => n + byteLength(f.csv), 0) >
    financialCutoverMaxBytes
  )
    throw new Error("The combined original files exceed1MiB.");
  const rows = (kind: FinancialCutoverFileKind, max: number) => {
    const csv = input.files[kind].csv;
    if (csv.includes("\0"))
      throw new Error(`${kind}: NUL bytes are not supported.`);
    const parsed = readCsv(csv, ",", { trimFields: false }),
      headers = financialCutoverColumns[kind];
    if (
      !parsed.length ||
      JSON.stringify(parsed[0].fields) !== JSON.stringify(headers)
    )
      throw new Error(`${kind}: Use the exact supplied template headers.`);
    if (parsed.length - 1 > max)
      throw new Error(`${kind}: Too many source rows.`);
    const seen = new Set<string>();
    return parsed.slice(1).map((row) => {
      if (row.fields.length !== headers.length)
        throw new Error(`${kind} line${row.line}: Wrong column count.`);
      const source = Object.fromEntries(
        headers.map((key, index) => [key, row.fields[index]]),
      );
      const id = sourceId(row.fields[0]);
      if (seen.has(id))
        throw new Error(`${kind}: Duplicate source identity ${id}.`);
      seen.add(id);
      return source;
    });
  };
  const direction = (value: string): FinancialCutoverDirection => {
    if (value !== "ar" && value !== "ap")
      throw new Error("Direction must be ar or ap.");
    return value;
  };
  const optionalDate = (value: string) => {
    if (!value) return null;
    const result = financialCutoverDate(value);
    if (result > date)
      throw new Error("Source dates must not be after the cutover date.");
    return result;
  };
  const documents: FinancialCutoverDocument[] = rows("documents", 200).map(
    (row) => {
      if (row.allocations_complete !== "true")
        throw new Error(
          "Each document needs a complete allocation history; missing history is unknown, not unpaid.",
        );
      if (
        !row.reference ||
        row.reference.length > 200 ||
        /[\p{Cc}]/u.test(row.reference)
      )
        throw new Error("Each document requires a readable source reference.");
      return {
        sourceId: row.source_document_id,
        direction: direction(row.direction),
        sourcePartyId: sourceId(row.source_party_id),
        sourceJobId: row.source_job_id ? sourceId(row.source_job_id) : null,
        reference: row.reference,
        documentDate: optionalDate(row.document_date),
        dueDate: row.due_date ? financialCutoverDate(row.due_date) : null,
        grossCents: financialCutoverCents(row.gross_amount),
        openCents: financialCutoverCents(row.source_open_amount),
        depositCents: 0,
        cashCents: 0,
        creditCents: 0,
      };
    },
  );
  if (!documents.length)
    throw new Error("Supply at least one historical document.");
  const settlements: FinancialCutoverSettlement[] = rows(
    "settlements",
    400,
  ).map((row) => {
    if (!["deposit", "cash_payment", "credit"].includes(row.kind))
      throw new Error(
        "Unsupported settlement kind. Refunds and other adjustments need explicit accounting review; do not record them as cash.",
      );
    const totalCents = financialCutoverCents(row.total_amount);
    if (totalCents <= 0)
      throw new Error("Settlement amounts must be positive.");
    return {
      sourceId: row.source_settlement_id,
      direction: direction(row.direction),
      kind: row.kind as FinancialCutoverSettlement["kind"],
      sourcePartyId: sourceId(row.source_party_id),
      sourceDate: optionalDate(row.source_date),
      totalCents,
      allocatedCents: 0,
    };
  });
  const allocations: FinancialCutoverAllocation[] = rows(
    "allocations",
    800,
  ).map((row) => {
    const amountCents = financialCutoverCents(row.amount);
    if (amountCents <= 0)
      throw new Error("Allocation amounts must be positive.");
    const document = documents.find(
        (d) => d.sourceId === row.source_document_id,
      ),
      settlement = settlements.find(
        (s) => s.sourceId === row.source_settlement_id,
      );
    if (!document || !settlement)
      throw new Error(
        "Every allocation must identify an existing same-packet document and settlement.",
      );
    if (
      document.direction !== settlement.direction ||
      document.sourcePartyId !== settlement.sourcePartyId
    )
      throw new Error(
        "An allocation cannot cross parties or receivable/payable directions.",
      );
    settlement.allocatedCents = sum(settlement.allocatedCents, amountCents);
    if (settlement.allocatedCents > settlement.totalCents)
      throw new Error(
        "A settlement is allocated more than once or exceeds its source amount.",
      );
    const key =
      settlement.kind === "deposit"
        ? "depositCents"
        : settlement.kind === "credit"
          ? "creditCents"
          : "cashCents";
    document[key] = sum(document[key], amountCents);
    return {
      sourceId: row.source_allocation_id,
      settlementSourceId: row.source_settlement_id,
      documentSourceId: row.source_document_id,
      amountCents,
    };
  });
  for (const document of documents) {
    const applied = sum(
      sum(document.depositCents, document.cashCents),
      document.creditCents,
    );
    if (
      applied > document.grossCents ||
      document.grossCents - applied !== document.openCents
    )
      throw new Error(
        `Document ${document.sourceId}: Source open amount does not equal gross minus separately allocated deposits, cash and credits.`,
      );
  }
  for (const settlement of settlements)
    if (settlement.allocatedCents !== settlement.totalCents)
      throw new Error(
        `Settlement ${settlement.sourceId}: Unallocated amounts require a separate supported accounting workflow.`,
      );
  const totals: FinancialCutoverTotals = {
    arGrossCents: 0,
    arDepositCents: 0,
    arCashCents: 0,
    arCreditCents: 0,
    arOpenCents: 0,
    apGrossCents: 0,
    apDepositCents: 0,
    apCashCents: 0,
    apCreditCents: 0,
    apOpenCents: 0,
  };
  for (const document of documents)
    for (const [suffix, field] of [
      ["GrossCents", "grossCents"],
      ["DepositCents", "depositCents"],
      ["CashCents", "cashCents"],
      ["CreditCents", "creditCents"],
      ["OpenCents", "openCents"],
    ] as const) {
      const key =
        `${document.direction}${suffix}` as keyof FinancialCutoverTotals;
      totals[key] = sum(totals[key], document[field]);
    }
  if (
    !Number.isSafeInteger(input.controls.arOpenCents) ||
    !Number.isSafeInteger(input.controls.apOpenCents) ||
    input.controls.arOpenCents !== totals.arOpenCents ||
    input.controls.apOpenCents !== totals.apOpenCents
  )
    throw new Error(
      "The source control totals do not match the calculated receivable/payable balances to the cent.",
    );
  return {
    documents,
    settlements,
    allocations,
    totals,
    warnings:
      input.creditsAndRefundsCompleteness === "unknown"
        ? [
            "Credits and refunds completeness is unknown. This snapshot is not final accounting acceptance.",
          ]
        : [],
  };
}
