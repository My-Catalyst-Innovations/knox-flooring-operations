import { useEffect, useId, useRef, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Copy, MessageSquare, Share2 } from "lucide-react";
import { customFetch } from "@workspace/api-client-react";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/contexts/auth";
import { communicationStatus } from "@/lib/communication-status";
import { useOperation } from "@/lib/operations";
import type { Communication } from "@/lib/types";
import {
  SmsPreferencePanel,
  smsRecipient,
  type SmsPreference,
} from "./sms-preference-panel";

interface SmsComposeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Prefilled recipient phone number from the lead/customer. */
  toNumber: string;
  customerName?: string;
  defaultBody?: string;
  portalCapture?: { jobId: string; url: string };
  onSend?: (input: {
    to: string;
    body: string;
    customerName?: string;
    idempotencyKey: string;
  }) => Promise<Communication>;
}

const MAX_SMS = 1600;
const serverRoles = ["owner", "sales"];
const preferenceRoles = ["owner", "sales", "operations"];
const noRoles: string[] = [];

async function recoverCaptureKey(identity: string, recipient: string, body: string, fallback: string) {
  try {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([identity, recipient, body])));
    const fingerprint = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    const name = `works:portal-draft:${fingerprint}`;
    const previous = sessionStorage.getItem(name);
    if (previous && /^[a-f0-9-]{36}$/.test(previous)) return previous;
    // Retain only the opaque request identifier and digest, never the
    // portal bearer link, message text, customer name or phone number.
    sessionStorage.setItem(name, fallback);
  } catch { /* Keep the in-dialog request if private storage is unavailable. */ }
  return fallback;
}

interface SmsProviderStatus {
  serverSendAvailable: boolean;
  mode: "capture" | "allowlist" | "live";
  readiness?: string;
  detail?: string;
}

export function SmsComposeDialog({
  open,
  onOpenChange,
  toNumber,
  customerName,
  defaultBody = "",
  portalCapture,
  onSend,
}: SmsComposeDialogProps) {
  const { toast } = useToast();
  const { user } = useAuth();
  const [to, setTo] = useState(toNumber);
  const [body, setBody] = useState(defaultBody);
  const [sending, setSending] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [notice, setNotice] = useState("");
  type CaptureStatus = "idle" | "saving" | "uncertain" | "confirmed";
  const [captureStatus, setCaptureStatus] = useState<CaptureStatus>("idle");
  const captureAttempt = useRef<{ identity: string; to: string; body: string; key: string; status: CaptureStatus; notice?: string } | null>(null);
  const captureIdentity = portalCapture ? JSON.stringify([portalCapture.jobId, portalCapture.url, toNumber, customerName, user?.id, user?.role, user?.previewRole]) : "";
  const captureIdentityRef = useRef(captureIdentity);
  captureIdentityRef.current = captureIdentity;
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const pending = useRef(false);
  const messageInput = useRef<HTMLTextAreaElement>(null);
  const attempt = useRef<{ fingerprint: string; key: string }>(null);
  const fieldId = useId();
  const { data: provider } = useOperation<SmsProviderStatus>(
    "/communications/sms/status",
    open && onSend && !portalCapture ? serverRoles : noRoles,
  );
  const companyTestOnly = provider?.mode === "allowlist";
  const recipient = smsRecipient(to);
  const preferenceQuery = useOperation<SmsPreference>(
    `/sms-preferences/recipient?to=${encodeURIComponent(recipient ?? "")}`,
    open && recipient ? preferenceRoles : noRoles,
  );
  const preference =
    !preferenceQuery.isError &&
    !preferenceQuery.isFetching &&
    preferenceQuery.data?.to === recipient
      ? preferenceQuery.data
      : undefined;
  const canSendFromCompany = Boolean(
    onSend && !portalCapture &&
    user &&
    serverRoles.includes(user.role) &&
    !user.previewRole &&
    provider?.serverSendAvailable &&
    preference?.permission.canSendLive &&
    (provider.mode === "live" || companyTestOnly),
  );
  const canPrepareOnDevice = Boolean(
    recipient && preference?.permission.canDeviceShare,
  );
  const canShare =
    typeof navigator !== "undefined" && typeof navigator.share === "function";
  const hasMessage = Boolean(body.trim());
  const savedRecipient = smsRecipient(toNumber);
  const portalRecipientMatches = !toNumber.trim() || !!savedRecipient && savedRecipient === recipient;
  const portalLinkPresent = !!portalCapture && body.split(/\s+/).includes(portalCapture.url);
  const canCapturePortal = Boolean(portalCapture && user && serverRoles.includes(user.role) && !user.previewRole && recipient && hasMessage && portalLinkPresent && portalRecipientMatches);
  const captureBusy = captureStatus === "saving";
  const captureHeld = captureStatus === "uncertain";

  useEffect(() => {
    if (captureAttempt.current && captureAttempt.current.identity !== captureIdentity) {
      captureAttempt.current = null;
      setCaptureStatus("idle");
    }
    if (open) {
      const retained = portalCapture ? captureAttempt.current : null;
      setTo(retained?.to ?? toNumber);
      setBody(retained?.body ?? defaultBody);
      setNotice(retained?.notice ?? "");
      if (retained) setCaptureStatus(retained.status);
    }
    // Reset the form to the prefilled values each time the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, captureIdentity]);

  const resetConfirmedCapture = () => {
    if (captureStatus !== "confirmed") return;
    captureAttempt.current = null;
    setCaptureStatus("idle");
  };

  const savePortalDraft = async () => {
    if (!portalCapture || !recipient || !canCapturePortal || !open || sending || sharing || captureAttempt.current?.status === "saving" || captureStatus === "confirmed") return;
    const previous = captureAttempt.current;
    const retained = previous?.identity === captureIdentity && previous.to === recipient && previous.body === body;
    const attempt: NonNullable<typeof captureAttempt.current> = retained ? previous : { identity: captureIdentity, to: recipient, body, key: crypto.randomUUID(), status: "idle" };
    attempt.status = "saving";
    captureAttempt.current = attempt;
    setCaptureStatus("saving");
    setNotice("");
    try {
      if (!retained) attempt.key = await recoverCaptureKey(attempt.identity, attempt.to, attempt.body, attempt.key);
      if (!mounted.current || captureIdentityRef.current !== attempt.identity || captureAttempt.current !== attempt) return;
      const saved = await customFetch<Communication>("/api/communications/sms/capture-portal", {
        method: "POST", responseType: "json", body: JSON.stringify({ jobId: portalCapture.jobId, to: attempt.to, body: attempt.body, idempotencyKey: attempt.key }),
      });
      if (saved.status !== "captured" || saved.channel !== "sms" || saved.direction !== "outbound" || saved.customerKey !== `job:${portalCapture.jobId}` || saved.toAddress !== attempt.to || saved.body !== attempt.body || saved.fromAddress !== "Demo Outbox" || !saved.id || saved.providerMessageId !== `demo:${saved.id}`)
        throw new Error("The saved portal draft receipt did not match the reviewed message.");
      attempt.status = "confirmed";
      attempt.notice = "Draft saved in Demo Outbox. No text was sent.";
      if (mounted.current && captureIdentityRef.current === attempt.identity && captureAttempt.current === attempt) {
        setCaptureStatus("confirmed");
        setNotice(attempt.notice);
      }
    } catch (error) {
      attempt.status = "uncertain";
      const status = typeof error === "object" && error !== null && "status" in error ? error.status : undefined;
      attempt.notice = typeof status === "number" && [400, 403, 404, 409].includes(status)
        ? "The portal draft was held. Refresh the job or review Demo Outbox before starting another draft. Retry to check the same draft."
        : "The draft save could not be confirmed. Retry to check the same draft.";
      if (mounted.current && captureIdentityRef.current === attempt.identity && captureAttempt.current === attempt) {
        setCaptureStatus("uncertain");
        setNotice(attempt.notice);
      }
    }
  };

  const shareMessage = async () => {
    if (sharing || !hasMessage || !canPrepareOnDevice || captureAttempt.current?.status === "saving") return;
    setNotice("");
    setSharing(true);
    try {
      await navigator.share({ text: body });
      setNotice(
        "Finish in the app you chose. Check the recipient there before sending.",
      );
    } catch (error) {
      const cancelled =
        typeof error === "object" &&
        error !== null &&
        "name" in error &&
        error.name === "AbortError";
      if (!cancelled) {
        setNotice(
          "Sharing is unavailable. Copy the message and paste it into your messaging app.",
        );
      }
    } finally {
      setSharing(false);
    }
  };

  const copyMessage = async () => {
    if (!canPrepareOnDevice || captureAttempt.current?.status === "saving") return;
    try {
      await navigator.clipboard.writeText(body);
      setNotice(
        "Message copied. Paste it into your messaging app when you’re ready.",
      );
    } catch {
      messageInput.current?.focus();
      messageInput.current?.select();
      setNotice(
        "Automatic copying is unavailable. Copy the selected text and paste it into your messaging app.",
      );
    }
  };

  const handleSend = async () => {
    if (
      !onSend ||
      !canSendFromCompany ||
      pending.current ||
      !recipient ||
      !hasMessage
    )
      return;
    pending.current = true;
    setSending(true);
    try {
      const input = { to: recipient, body, customerName };
      const fingerprint = JSON.stringify(input);
      if (attempt.current?.fingerprint !== fingerprint)
        attempt.current = { fingerprint, key: crypto.randomUUID() };
      const result = await onSend({
        ...input,
        idempotencyKey: attempt.current.key,
      });
      const failed = result.status === "failed";
      const unconfirmed =
        result.status === "unknown" ||
        (result.status === "queued" && !result.providerMessageId);
      toast({
        title: communicationStatus(result),
        description: result.errorMessage ?? undefined,
        ...(failed || unconfirmed ? { variant: "destructive" as const } : {}),
      });
      if (!unconfirmed) attempt.current = null;
      if (!failed && !unconfirmed) onOpenChange(false);
    } catch (err) {
      toast({
        title: "Text submission not confirmed",
        description: err instanceof Error ? err.message : undefined,
        variant: "destructive",
      });
    } finally {
      pending.current = false;
      setSending(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!pending.current && !sharing && !captureBusy) onOpenChange(next);
      }}
    >
      <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <MessageSquare className="w-5 h-5" /> Compose text
          </DialogTitle>
          <DialogDescription>
            {portalCapture ? "Prepare this customer's portal link. Saving to Demo Outbox records the draft without sending a text." : customerName
              ? `Prepare a message for ${customerName}, then finish sending on your device.`
              : "Prepare a message, then finish sending on your device."}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor={`${fieldId}-to`}>To</Label>
            <Input
              id={`${fieldId}-to`}
              type="tel"
              autoComplete="off"
              disabled={sending || sharing || captureBusy || captureHeld}
              value={to}
              onChange={(e) => {
                setTo(e.target.value);
                setNotice("");
                resetConfirmedCapture();
              }}
              placeholder="+1 865 555 0123"
            />
            {to.trim() && !recipient && (
              <p className="text-xs text-muted-foreground">
                Enter a ten-digit US number or a number with its country code.
              </p>
            )}
            {portalCapture && recipient && !portalRecipientMatches && <p className="text-xs text-muted-foreground">Use the saved job phone number to save this portal draft.</p>}
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${fieldId}-body`}>Message</Label>
            <Textarea
              ref={messageInput}
              id={`${fieldId}-body`}
              disabled={sending || sharing || captureBusy || captureHeld}
              value={body}
              onChange={(e) => {
                setBody(e.target.value.slice(0, MAX_SMS));
                setNotice("");
                resetConfirmedCapture();
              }}
              rows={5}
              placeholder="Write your text…"
            />
            <p className="text-xs text-muted-foreground text-right">
              {body.length}/{MAX_SMS}
            </p>
            {portalCapture && !portalLinkPresent && <p className="text-xs text-muted-foreground">Keep this job's portal link in the message to save a draft.</p>}
          </div>
          <div className="flex flex-wrap gap-2">
            {canShare && (
              <Button
                type="button"
                onClick={shareMessage}
                disabled={
                  !hasMessage || !canPrepareOnDevice || sending || sharing || captureBusy
                }
              >
                <Share2 className="mr-2 h-4 w-4" />{" "}
                {sharing ? "Sharing…" : "Share from device"}
              </Button>
            )}
            {recipient && canPrepareOnDevice && !sending && !sharing && !captureBusy && (
              <Button variant={canShare ? "outline" : "default"} asChild>
                <a
                  href={`sms:${recipient}`}
                  onClick={() =>
                    setNotice(
                      "Finish in your messaging app. You can copy the message here to paste it there.",
                    )
                  }
                >
                  <MessageSquare className="mr-2 h-4 w-4" /> Open Messages
                </a>
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              onClick={copyMessage}
              disabled={
                !hasMessage || !canPrepareOnDevice || sending || sharing || captureBusy
              }
            >
              <Copy className="mr-2 h-4 w-4" /> Copy message
            </Button>
            {portalCapture && <Button type="button" variant="outline" onClick={() => void savePortalDraft()} disabled={!canCapturePortal || sending || sharing || captureBusy || captureStatus === "confirmed"}>
              {captureBusy ? "Saving draft…" : captureStatus === "confirmed" ? "Draft saved" : "Save draft to Demo Outbox"}
            </Button>}
          </div>
          {notice && (
            <p role="status" className="text-sm text-muted-foreground">
              {notice}
            </p>
          )}
          {recipient && !preference && (
            <p className="text-sm text-muted-foreground">
              Check this recipient’s text preference before sharing or sending.{" "}
              <button
                type="button"
                className="underline"
                onClick={() => preferenceQuery.refetch()}
              >
                Refresh preference
              </button>
            </p>
          )}
          {preference && (
            <p className="text-sm text-muted-foreground">
              {preference.permission.reason}
            </p>
          )}
          {user?.previewRole && (
            <p className="text-sm text-muted-foreground">
              {portalCapture ? "Exit role preview before saving a portal text draft." : "Company texts are not sent while role preview is active."}
            </p>
          )}
          {recipient && (
            <SmsPreferencePanel
              key={recipient}
              to={recipient}
              preference={preference}
              onRefresh={() => preferenceQuery.refetch()}
            />
          )}
          {onSend && provider?.detail && !provider.serverSendAvailable && (
            <p className="text-sm text-muted-foreground">{provider.detail}</p>
          )}
        </div>
        <DialogFooter className="gap-2 sm:items-center">
          {canSendFromCompany && (
            <div className="flex flex-1 flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                onClick={handleSend}
                disabled={!recipient || !hasMessage || sending || sharing}
              >
                {sending
                  ? "Submitting…"
                  : companyTestOnly
                    ? "Submit company test"
                    : "Send from company number"}
              </Button>
              {companyTestOnly && (
                <p className="text-xs text-muted-foreground">
                  Only approved test numbers receive texts.
                </p>
              )}
            </div>
          )}
          <Button
            type="button"
            variant="ghost"
            onClick={() => onOpenChange(false)}
            disabled={sending || sharing || captureBusy}
          >
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
