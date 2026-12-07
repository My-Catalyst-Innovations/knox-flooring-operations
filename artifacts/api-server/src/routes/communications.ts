import { Router, type IRouter, type Request } from "express";
import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import {
  db,
  communicationsTable,
  demoOutboxTable,
  leadsTable,
  jobsTable,
  proposalsTable,
  type CommunicationChannel,
  type CommunicationInsert,
  type CommunicationRow,
} from "@workspace/db";
import {
  ListCommunicationsQueryParams,
  ListCommunicationsResponse,
  ListCommunicationsResponseItem,
  SendEmailBody,
  SendSmsBody,
} from "@workspace/api-zod";
import { stripNulls } from "../lib/strip-nulls";
import {
  canSendCommunication,
  CommsError,
  emailAddress,
  emailDeliveryCapability,
  sendEmail,
  sendSms,
  signalWirePendingKey,
  smsConfig,
  smsDeliveryCapability,
  smsNumber,
} from "../lib/comms";
import {
  isPendingSignalWireMessage,
  reconcileCommunicationOutcome,
  type CommunicationOutcome,
} from "../lib/communication-outcome";
import { emailRecipientSuppressed } from "../lib/email-webhooks";
import { authorizeSmsDispatch, currentSmsSenderBinding, recheckSmsDispatch } from "../lib/sms-preferences";
import { customerKey } from "../lib/customer-key";
import { domainRoute, parse } from "../lib/domain-http";
import { DomainError } from "../lib/operations-rules";
import {
  outlookEmailCapability,
  sendOutlookEmail,
} from "../lib/outlook-calendar";
import { OutlookError } from "../lib/outlook-graph";
import { requireRole } from "../middlewares/auth";

const router: IRouter = Router();

function presentCommunication(row: CommunicationRow) {
  if (isPendingSignalWireMessage(row.providerMessageId))
    row = { ...row, providerMessageId: null };
  if (
    row.status === "queued" &&
    !row.providerMessageId &&
    Date.now() - Date.parse(row.createdAt) > 60_000
  ) {
    return stripNulls({
      ...row,
      status: "unknown",
      errorMessage:
        "The provider did not confirm the submission. Check the provider before sending again.",
    });
  }
  return stripNulls(row);
}

router.get("/communications/sms/status", (req, res) => {
  const capability = smsDeliveryCapability();
  const readOnly = process.env.READ_ONLY_RECOVERY === "true";
  res.set("Cache-Control", "no-store").json({
    ...capability,
    ...(req.auth?.previewRole?{mode:"capture",readiness:"role_preview",detail:"Role preview captures texts and cannot submit to a provider."}:{}),
    serverSendAvailable: capability.serverSendAvailable && !readOnly && !req.auth?.previewRole,
    captureAvailable: !readOnly && !!req.auth && ["owner", "sales"].includes(req.auth.role),
    ...(readOnly ? { readiness: "recovery_read_only", detail: "Company texting is unavailable in read-only recovery." } : {}),
  });
});

router.get(
  "/communications/email/status",
  domainRoute(async (_req, res) => {
    const capability = emailDeliveryCapability();
    const outlook = await outlookEmailCapability();
    const readOnly = process.env.READ_ONLY_RECOVERY === "true";
    res.set("Cache-Control", "no-store").json({
      mode: capability.mode,
      resend: { configured: capability.configured && !readOnly },
      outlook: { ...outlook, connected: outlook.connected && !readOnly },
    });
  }),
);

router.get(
  "/communications",
  domainRoute(async (req, res) => {
    const query = parse(ListCommunicationsQueryParams, req.query);
    const filters = [];
    if (query.leadId)
      filters.push(eq(communicationsTable.leadId, query.leadId));
    if (query.customerKey)
      filters.push(eq(communicationsTable.customerKey, query.customerKey));
    const rows = await db
      .select()
      .from(communicationsTable)
      .where(filters.length ? and(...filters) : undefined)
      .orderBy(desc(communicationsTable.createdAt));
    res.json(ListCommunicationsResponse.parse(rows.map(presentCommunication)));
  }),
);

function messageFields(req: Request, channel: CommunicationChannel, captureOnly = false) {
  const input =
    channel === "email"
      ? parse(SendEmailBody, req.body)
      : parse(SendSmsBody, req.body);
  const recipient =
    channel === "email" ? emailAddress(input.to) : smsNumber(input.to);
  if (!recipient)
    throw new DomainError(
      400,
      channel === "email"
        ? "Enter a valid email address for one recipient."
        : "Enter a valid phone number with a country code, or a ten-digit US number.",
    );
  const subject =
    "subject" in input && typeof input.subject === "string"
      ? input.subject.trim()
      : "";
  const rawSubject =
    "subject" in input && typeof input.subject === "string"
      ? input.subject
      : "";
  if (
    channel === "email" &&
    (!subject || subject.length > 512 || /[\r\n]/.test(rawSubject))
  )
    throw new DomainError(
      400,
      "Enter a one-line email subject of no more than 512 characters.",
    );
  if (
    !input.body.trim() ||
    input.body.length > (channel === "email" ? 12_000 : 1600)
  )
    throw new DomainError(
      400,
      "Enter a message within the channel’s length limit.",
    );
  const { leadId, customerName, customerKey: explicitCustomerKey } = input;
  const capture = captureOnly || (channel==="sms"&&!!req.auth?.previewRole) || !canSendCommunication(channel, recipient);
  const requestKey = input.idempotencyKey;
  if (requestKey !== undefined && !/^[a-zA-Z0-9._:-]{8,128}$/.test(requestKey))
    throw new DomainError(400, "Invalid send request identifier.");
  if ((!capture || captureOnly) && !requestKey)
    throw new DomainError(
      400,
      "A send request identifier is required. Reload the app and try again.",
    );
  const id = requestKey
    ? createHash("sha256")
        .update(JSON.stringify([req.auth!.userId, captureOnly ? `${channel}:capture` : channel, requestKey]))
        .digest("hex")
    : randomUUID();
  const emailProvider: CommunicationInsert["emailProvider"] =
    channel === "email"
      ? "provider" in input && input.provider === "outlook"
        ? "outlook"
        : "resend"
      : null;
  return {
    id,
    capture,
    fields: {
      leadId: leadId || null,
      customerKey:
        explicitCustomerKey ||
        (customerName ? customerKey(customerName) : null),
      customerName: customerName ?? "",
      channel,
      direction: "outbound" as const,
      toAddress: recipient,
      subject,
      body: input.body,
      emailProvider,
    },
  };
}

function matchesFields(
  row: CommunicationRow,
  fields: Pick<
    CommunicationInsert,
    | "leadId"
    | "customerKey"
    | "customerName"
    | "channel"
    | "direction"
    | "toAddress"
    | "subject"
    | "body"
    | "emailProvider"
  >,
) {
  return (
    row.leadId === fields.leadId &&
    row.customerKey === fields.customerKey &&
    row.customerName === fields.customerName &&
    row.channel === fields.channel &&
    row.direction === fields.direction &&
    row.toAddress === fields.toAddress &&
    row.subject === fields.subject &&
    row.body === fields.body &&
    (row.emailProvider ?? (row.channel === "email" ? "resend" : null)) ===
      (fields.emailProvider ?? null)
  );
}

async function assertCaptureContext(fields: ReturnType<typeof messageFields>["fields"]) {
  if (fields.leadId) {
    const [lead] = await db.select({ id: leadsTable.id }).from(leadsTable).where(eq(leadsTable.id, fields.leadId)).limit(1);
    if (!lead) throw new DomainError(404, "The linked lead is not available in this workspace.");
  }
  const key = fields.customerKey ?? "";
  if (key.startsWith("job:")) {
    const [job] = await db.select({ id: jobsTable.id }).from(jobsTable).where(eq(jobsTable.id, key.slice(4))).limit(1);
    if (!job) throw new DomainError(404, "The linked job is not available in this workspace.");
  } else if (key.startsWith("quote:")) {
    const [quote] = await db.select({ id: proposalsTable.id }).from(proposalsTable).where(eq(proposalsTable.id, key.slice(6))).limit(1);
    if (!quote) throw new DomainError(404, "The linked quote is not available in this workspace.");
  }
}

function submit(channel: CommunicationChannel, captureOnly = false) {
  return domainRoute(async (req, res) => {
    const { id, capture, fields } = messageFields(req, channel, captureOnly);
    if (captureOnly) await assertCaptureContext(fields);
    const texting = !capture && channel === "sms" ? smsConfig() : null;
    const signalWire = texting?.provider === "signalwire" ? texting : null;
    const now = new Date().toISOString();
    const claimed = await db.transaction(async (tx) => {
      const [first] = await tx
        .insert(communicationsTable)
        .values({
          id,
          ...fields,
          fromAddress: capture ? "Demo Outbox" : (signalWire?.from ?? ""),
          status: capture ? "captured" : "queued",
          providerMessageId: capture
            ? `demo:${id}`
            : signalWire
              ? signalWirePendingKey(signalWire.account)
              : null,
          createdAt: now,
        })
        .onConflictDoNothing({ target: communicationsTable.id })
        .returning();
      if (!first) return null;
      if (capture)
        await tx.insert(demoOutboxTable).values({
          id,
          channel,
          recipient: fields.toAddress,
          subject: fields.subject,
          body: fields.body,
          status: "captured",
          externalDelivery: false,
          createdBy: req.auth!.userId,
          createdAt: now,
        });
      if (!capture && channel === "sms") {
        const permission = await authorizeSmsDispatch(tx,fields.toAddress,currentSmsSenderBinding(texting));
        const [authorized] = await tx.update(communicationsTable).set(permission).where(eq(communicationsTable.id,id)).returning();
        return authorized;
      }
      return first;
    });
    if (!claimed) {
      const [previous] = await db
        .select()
        .from(communicationsTable)
        .where(eq(communicationsTable.id, id));
      if (!previous || !matchesFields(previous, fields))
        throw new DomainError(
          409,
          "This send request was already used for a different message.",
        );
      res.json(
        ListCommunicationsResponseItem.parse(presentCommunication(previous)),
      );
      return;
    }
    if (capture) {
      res
        .status(201)
        .json(ListCommunicationsResponseItem.parse(stripNulls(claimed)));
      return;
    }
    let outcome: CommunicationOutcome;
    try {
      if (channel === "sms") await recheckSmsDispatch(claimed);
      if (
        channel === "email" &&
        (await emailRecipientSuppressed(fields.toAddress))
      )
        throw new CommsError(
          "This address is suppressed after an email delivery failure or spam report. Verify a different address before sending.",
          409,
        );
      if (channel === "email" && fields.emailProvider === "outlook") {
        const response = await sendOutlookEmail({
          to: fields.toAddress,
          subject: fields.subject,
          body: fields.body,
        });
        // Graph's 202 acknowledges submission only. It has no provider message ID
        // or delivery receipt, so retain an accurate submitted state.
        outcome = { status: "sent", fromAddress: response.mailboxEmail ?? "" };
      } else {
        const response =
          channel === "email"
            ? await sendEmail({
                to: fields.toAddress,
                subject: fields.subject,
                body: fields.body,
                idempotencyKey: `outbound/${id}`,
                communicationId: id,
              })
            : await sendSms(
                {
                  to: fields.toAddress,
                  body: fields.body,
                  communicationId: id,
                },
                undefined,
                undefined,
                texting,
              );
        outcome = response;
      }
    } catch (error) {
      outcome =
        error instanceof OutlookError
          ? {
              status: error.submissionUnknown ? "unknown" : "failed",
              errorMessage: error.message,
            }
          : error instanceof DomainError
            ? { status: "failed", errorMessage: error.message }
            : error instanceof CommsError
              ? {
                  status: error.ambiguous ? "unknown" : "failed",
                  errorMessage: error.message,
                }
              : {
                  status: "unknown",
                  errorMessage:
                    "The provider did not confirm the submission. Check the provider before sending again.",
                };
    }
    const recorded = await db.transaction(async (tx) => {
      const [previous] = await tx
        .select()
        .from(communicationsTable)
        .where(eq(communicationsTable.id, id))
        .for("update");
      const merged = reconcileCommunicationOutcome(previous, outcome);
      if (!merged.status) return previous;
      const [saved] = await tx
        .update(communicationsTable)
        .set(merged)
        .where(eq(communicationsTable.id, id))
        .returning();
      return saved;
    });
    res
      .status(201)
      .json(
        ListCommunicationsResponseItem.parse(presentCommunication(recorded)),
      );
  });
}

router.post("/communications/email", submit("email"));
router.post("/communications/sms", submit("sms"));
// This explicit action never consults live-delivery policy or calls a provider.
// It remains capture-only even if configuration changes after the form opens.
router.post("/communications/sms/capture", requireRole("owner", "sales"), submit("sms", true));

export default router;
