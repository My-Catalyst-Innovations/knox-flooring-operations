import { and, eq, sql } from "drizzle-orm";
import { auditEventsTable, type db, type InvoiceRow } from "@workspace/db";
import { audit } from "./auth";
import { invoiceEditVersion } from "./invoice-edit-version";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
const notesEditAction = "invoice.notes_only_saved";

export async function invoiceFinancialEditTime(tx: Transaction, invoice: InvoiceRow) {
  const version = invoiceEditVersion(invoice);
  const [saved] = await tx.select({ details: auditEventsTable.details }).from(auditEventsTable)
    .where(and(eq(auditEventsTable.action, notesEditAction), eq(auditEventsTable.entityId, invoice.id),
      sql`${auditEventsTable.details}->>'editVersion' = ${version}`)).limit(1);
  const priorEditTime = saved?.details.financialEditAt;
  return typeof priorEditTime === "string" && Number.isFinite(Date.parse(priorEditTime))
    ? priorEditTime : invoice.updatedAt;
}

export async function recordInvoiceNotesEdit(tx: Transaction, previous: InvoiceRow, saved: InvoiceRow, actorId?: string) {
  const editVersion = invoiceEditVersion(saved);
  if (editVersion === invoiceEditVersion(previous)) return;
  await audit(notesEditAction, {
    userId: actorId,
    entityType: "invoice",
    entityId: saved.id,
    details: { editVersion, financialEditAt: await invoiceFinancialEditTime(tx, previous) },
  }, tx);
}
