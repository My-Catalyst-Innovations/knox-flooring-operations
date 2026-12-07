import { z } from "zod";

const payloadSchema = z.object({
  requestKey: z.string().uuid(), jobId: z.string().min(1), jobNumber: z.string(), customerName: z.string(),
  lineItems: z.array(z.object({ id: z.string(), description: z.string(), category: z.enum(["Labor", "Materials", "Add-on"]),
    quantity: z.number().finite().positive(), unitPrice: z.number().finite().nonnegative(), productId: z.string().optional(), sku: z.string().optional() }).strict()).min(1),
  depositAmount: z.number().finite().nonnegative(), status: z.enum(["Draft", "Sent", "Partial", "Paid", "Overdue", "Credited", "Refunded", "Voided"]),
  issueDate: z.string(), dueDate: z.string(), notes: z.string(), expectedCutoverRevision: z.number().int().nonnegative().optional(),
}).strict();
const savedSchema = z.object({ version: z.literal(1), payload: payloadSchema }).strict();
export type InvoiceCreatePayload = z.infer<typeof payloadSchema>;
type Identity = { id: string; role: string; actualRole?: string; previewRole?: string | null; workspaceScope?: string };

export function invoiceRecoveryScope(user: Identity | null, origin: string): string | null {
  if (!user?.id || !user.role || !origin) return null;
  // Training uses a distinct practice workspace, not a request-level mission header.
  return "catalyst.invoice-create.v1:" + JSON.stringify([origin, user.workspaceScope || origin, user.id, user.actualRole || user.role, user.role, user.previewRole || null]);
}

export function readInvoiceCreate(storage: Storage, scope: string): InvoiceCreatePayload | null {
  const raw = storage.getItem(scope);
  if (raw === null) return null;
  try {
    if (raw.length > 1_000_000) throw new Error("Oversized recovery data");
    return savedSchema.parse(JSON.parse(raw)).payload;
  } catch { throw new Error("Saved invoice recovery information could not be read. Review saved invoices before creating another; do not clear this tab's recovery information."); }
}

export function retainInvoiceCreate(storage: Storage, scope: string, payload: InvoiceCreatePayload) {
  const checked = payloadSchema.parse(payload);
  const previous = readInvoiceCreate(storage, scope);
  if (previous && JSON.stringify(previous) !== JSON.stringify(checked)) throw new Error("Recover the earlier invoice request before creating another invoice in this tab.");
  const serialized = JSON.stringify({ version: 1, payload: checked });
  storage.setItem(scope, serialized);
  if (storage.getItem(scope) !== serialized) throw new Error("Browser session storage could not retain the invoice request.");
}

export function clearInvoiceCreate(storage: Storage, scope: string, requestKey: string) {
  if (readInvoiceCreate(storage, scope)?.requestKey === requestKey) storage.removeItem(scope);
}
