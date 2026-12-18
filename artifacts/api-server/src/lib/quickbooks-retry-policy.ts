import { invoiceCreateAttempt, invoiceCreateRecord, invoiceCreateStateRecord, invoiceRetryDispositionRecord } from "./quickbooks-invoice-create";
import { genericExportAttempt, genericExportRecord } from "./quickbooks-generic-export";

type RetryQueue = {
  status: string;
  nextAttemptAt: string | null;
  approvedAt: string | null;
  approvedBy: string | null;
  payload: Record<string, unknown>;
};

export function quickBooksRetryPolicy(row: RetryQueue, now = new Date()) {
  const held = (message: string) => ({ mode: "held" as const, available: false, message });
  if (!row.approvedAt || !row.approvedBy) return held("This export has no current Owner approval. Review its source before approving again.");
  const disposition = row.payload[invoiceRetryDispositionRecord];
  if (disposition === "hold") return held("Review the original QuickBooks record and reconcile the accounting source before any new approval.");
  if (row.status === "retry") {
    const due = row.nextAttemptAt === null ? NaN : Date.parse(row.nextAttemptAt);
    if (!Number.isFinite(due)) return held("The saved retry time could not be verified. Review this export before trying again.");
    return {
      mode: "scheduled" as const,
      available: due <= now.getTime(),
      message: "The worker retains this export and its retry schedule. Wait until the scheduled time before requesting another retry.",
    };
  }
  if (row.status !== "failed") return held("This export is not available for retry.");
  if (disposition === "reconcile") {
    const generic = genericExportAttempt.safeParse(row.payload[genericExportRecord]);
    const neverSent = row.payload[invoiceCreateStateRecord] === "prepared" &&
      invoiceCreateAttempt.safeParse(row.payload[invoiceCreateRecord]).success ||
      generic.success && generic.data.state === "prepared";
    return {
      mode: "reconcile" as const, available: true,
      message: neverSent
        ? "The previous attempt stopped before submission. Retry verifies the exact saved approved document before sending it once."
        : "Check the original QuickBooks submission. An unconfirmed create will not be submitted again.",
    };
  }
  if (disposition === "corrected_validation") return {
    mode: "corrected_validation" as const, available: true,
    message: "Correct the reported validation or mapping issue before requesting another review and retry.",
  };
  return held("No safe retry is established for this exception. Review the original QuickBooks record and its accounting source first.");
}
