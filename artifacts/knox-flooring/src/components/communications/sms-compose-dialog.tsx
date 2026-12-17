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
import { useAuth } from "@/contexts/auth";
import { useOperation } from "@/lib/operations";
import type { Communication } from "@/lib/types";
import { smsRecipient, type SmsPreference } from "./sms-preference-panel";

interface SmsComposeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The saved contact remains an opt-out boundary when To is edited. */
  toNumber: string;
  customerName?: string;
  defaultBody?: string;
  captureDraft?: boolean;
  /** Retained for existing callers; this native-only composer never submits it. */
  onSend?: (input: {
    to: string;
    body: string;
    customerName?: string;
    idempotencyKey: string;
  }) => Promise<Communication>;
}

const MAX_SMS = 1600;
const preferenceRoles = ["owner", "sales", "operations"];
const noRoles: string[] = [];

function currentPreference(
  query: { data?: SmsPreference; isError?: boolean; isFetching?: boolean },
  recipient: string | null,
) {
  return recipient &&
    !query.isError &&
    !query.isFetching &&
    query.data?.to === recipient &&
    typeof query.data.permission?.canDeviceShare === "boolean" &&
    typeof query.data.permission?.reason === "string"
    ? query.data
    : undefined;
}

/** RFC5724 body encoding; native apps may still require the visible paste fallback. */
export function messagesHref(recipient: string, body: string) {
  const normalized = smsRecipient(recipient);
  if (!normalized) return null;
  // Avoid a malformed URI if a pasted/truncated string contains an unpaired surrogate.
  const text = body.replace(/[\uD800-\uDFFF]/gu, "\uFFFD");
  return `sms:${normalized}?body=${encodeURIComponent(text)}`;
}

export function SmsComposeDialog({
  open,
  onOpenChange,
  toNumber,
  customerName,
  defaultBody = "",
  captureDraft = false,
}: SmsComposeDialogProps) {
  const { user } = useAuth();
  const [to, setTo] = useState(toNumber);
  const [body, setBody] = useState(defaultBody);
  const [sharing, setSharing] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const draftSave = useRef<{ draft: string; key: string; pending: boolean } | null>(null);
  const [notice, setNotice] = useState("");
  const pendingShare = useRef<symbol | null>(null);
  const handoffGeneration = useRef(0);
  const dialogIdentity = JSON.stringify([
    open, toNumber, customerName, defaultBody, captureDraft,
    user?.id, user?.role, user?.actualRole, user?.previewRole,
  ]);
  // Check during render too: a completion must not land between a contact or
  // access change rendering and its effect clearing the previous draft.
  const currentDraft = useRef("");
  currentDraft.current = JSON.stringify([dialogIdentity, to, body]);
  const messageInput = useRef<HTMLTextAreaElement>(null);
  const fieldId = useId();
  const recipient = smsRecipient(to);
  const savedRecipient = smsRecipient(toNumber);
  const office = Boolean(user && preferenceRoles.includes(user.role));
  const preferenceQuery = useOperation<SmsPreference>(
    `/sms-preferences/recipient?to=${encodeURIComponent(recipient ?? "")}`,
    open && recipient ? preferenceRoles : noRoles,
  );
  const savedPreferenceQuery = useOperation<SmsPreference>(
    `/sms-preferences/recipient?to=${encodeURIComponent(savedRecipient ?? "")}`,
    open && savedRecipient && savedRecipient !== recipient
      ? preferenceRoles
      : noRoles,
  );
  const preference = currentPreference(preferenceQuery, recipient);
  const savedPreference =
    savedRecipient === recipient
      ? preference
      : currentPreference(savedPreferenceQuery, savedRecipient);
  const invalidRecipient = Boolean(to.trim() && !recipient);
  const missingPreference = Boolean(
    (savedRecipient && !savedPreference) || (recipient && !preference),
  );
  const blockedPreference =
    savedPreference?.permission.canDeviceShare === false
      ? savedPreference
      : preference?.permission.canDeviceShare === false
        ? preference
        : undefined;
  const canPrepareOnDevice = Boolean(
    office &&
    !invalidRecipient &&
    !missingPreference &&
    !blockedPreference &&
    (!savedRecipient || savedPreference?.permission.canDeviceShare === true) &&
    (!recipient || preference?.permission.canDeviceShare === true),
  );
  const canShare =
    typeof navigator !== "undefined" && typeof navigator.share === "function";
  const hasMessage = Boolean(body.trim());
  const addressedHref = recipient ? messagesHref(recipient, body) : null;
  const permissionNotice = !office
    ? "Text sharing is available to office staff only."
    : invalidRecipient
      ? "Enter a ten-digit US number or a number with its country code, or clear To and choose a contact on your device."
      : missingPreference
        ? "Check the saved contact and recipient’s text preferences before sharing."
        : blockedPreference?.permission.reason;

  useEffect(() => {
    handoffGeneration.current++;
    pendingShare.current = null;
    draftSave.current = null;
    setSharing(false);
    setSavingDraft(false);
    setNotice("");
    if (open) {
      setTo(toNumber);
      setBody(defaultBody);
    }
    return () => {
      handoffGeneration.current++;
      pendingShare.current = null;
      draftSave.current = null;
    };
  }, [dialogIdentity]);

  const captureHandoff = () => {
    const generation = handoffGeneration.current;
    const draft = currentDraft.current;
    return () => open && generation === handoffGeneration.current && draft === currentDraft.current;
  };

  const shareMessage = async () => {
    if (!open || pendingShare.current || !hasMessage || !canPrepareOnDevice) return;
    const isCurrent = captureHandoff();
    const attempt = Symbol("native-share");
    pendingShare.current = attempt;
    setNotice("");
    setSharing(true);
    try {
      await navigator.share({ text: body });
      if (!isCurrent()) return;
      setNotice(
        "Finish in the app you chose. Check the recipient there before sending. Works does not record this as sent.",
      );
    } catch (error) {
      if (!isCurrent()) return;
      const cancelled =
        typeof error === "object" &&
        error !== null &&
        "name" in error &&
        error.name === "AbortError";
      if (!cancelled)
        setNotice(
          "Sharing is unavailable. Copy the message and paste it into your messaging app.",
        );
    } finally {
      if (pendingShare.current === attempt) {
        pendingShare.current = null;
        setSharing(false);
      }
    }
  };

  const copyMessage = async () => {
    if (!open || !hasMessage || !canPrepareOnDevice) return;
    const isCurrent = captureHandoff();
    try {
      await navigator.clipboard.writeText(body);
      if (!isCurrent()) return;
      setNotice(
        "Message copied. Open Messages, choose or check the recipient, and paste the text if needed.",
      );
    } catch {
      if (!isCurrent()) return;
      messageInput.current?.focus();
      messageInput.current?.select();
      setNotice(
        "Automatic copying is unavailable. Copy the selected text before opening your messaging app.",
      );
    }
  };

  const saveDraft = async () => {
    if (!open || !captureDraft || !recipient || !hasMessage || !canPrepareOnDevice || pendingShare.current || draftSave.current?.pending) return;
    const isCurrent = captureHandoff();
    const draft = JSON.stringify([recipient, body]);
    const key = draftSave.current?.draft === draft ? draftSave.current.key : crypto.randomUUID();
    const attempt = { draft, key, pending: true };
    draftSave.current = attempt;
    setSavingDraft(true);
    setNotice("");
    try {
      const saved = await customFetch<Pick<Communication, "status">>("/api/communications/sms/capture", {
        method: "POST",
        body: JSON.stringify({ to: recipient, body, customerName, idempotencyKey: key }),
        responseType: "json",
      });
      if (saved.status !== "captured") throw new Error("The draft was not confirmed.");
      if (isCurrent()) setNotice("Draft saved in Demo Outbox. No text was sent.");
    } catch {
      if (isCurrent()) setNotice("The draft save could not be confirmed. Retry to check the same draft.");
    } finally {
      if (draftSave.current === attempt) {
        attempt.pending = false;
        setSavingDraft(false);
      }
    }
  };

  const refreshPreferences = () => {
    if (recipient) void preferenceQuery.refetch();
    if (savedRecipient && savedRecipient !== recipient)
      void savedPreferenceQuery.refetch();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!pendingShare.current && !draftSave.current?.pending) onOpenChange(next);
      }}
    >
      <DialogContent
        className="max-h-[85dvh] overflow-y-auto sm:max-w-md"
        onOpenAutoFocus={(event) => {
          if (!toNumber.trim() || savedRecipient) {
            event.preventDefault();
            messageInput.current?.focus();
          }
        }}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <MessageSquare className="w-5 h-5" /> Compose text
          </DialogTitle>
          <DialogDescription>
            {customerName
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
              disabled={sharing || savingDraft}
              value={to}
              onChange={(e) => {
                setTo(e.target.value);
                setNotice("");
              }}
              placeholder="+1 865 555 0123"
              aria-describedby={`${fieldId}-recipient-help`}
            />
            <p
              id={`${fieldId}-recipient-help`}
              className="text-xs text-muted-foreground"
            >
              Optional for Share from device: choose a contact in the app you
              open. Open Messages uses the number here.
            </p>
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${fieldId}-body`}>Message</Label>
            <Textarea
              ref={messageInput}
              id={`${fieldId}-body`}
              disabled={sharing || savingDraft}
              value={body}
              onChange={(e) => {
                setBody(e.target.value.slice(0, MAX_SMS));
                setNotice("");
              }}
              rows={5}
              placeholder="Write your text…"
            />
            <p className="text-xs text-muted-foreground text-right">
              {body.length}/{MAX_SMS}
            </p>
          </div>
          <p className="text-xs text-muted-foreground">
            Open Messages includes the text when your device supports it. For a
            reliable fallback, copy the message here first, then open Messages
            and paste it. Check the recipient before sending.
          </p>
          <div className="flex flex-wrap gap-2">
            {canShare && (
              <Button
                type="button"
                onClick={shareMessage}
                disabled={!hasMessage || !canPrepareOnDevice || sharing || savingDraft}
              >
                <Share2 className="mr-2 h-4 w-4" />
                {sharing ? "Sharing…" : "Share from device"}
              </Button>
            )}
            {addressedHref && canPrepareOnDevice && hasMessage && !sharing && !savingDraft && (
              <Button variant={canShare ? "outline" : "default"} asChild>
                <a
                  href={addressedHref}
                  onClick={() =>
                    setNotice(
                      "Finish in Messages. Paste your copied text if the draft is blank. Works does not record this as sent.",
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
              disabled={!hasMessage || !canPrepareOnDevice || sharing || savingDraft}
            >
              <Copy className="mr-2 h-4 w-4" /> Copy message
            </Button>
            {captureDraft && <Button
              type="button"
              variant="outline"
              onClick={() => void saveDraft()}
              disabled={!recipient || !hasMessage || !canPrepareOnDevice || sharing || savingDraft}
            >{savingDraft ? "Saving draft…" : "Save draft to Demo Outbox"}</Button>}
          </div>
          {notice && (
            <p role="status" className="text-sm text-muted-foreground">
              {notice}
            </p>
          )}
          {permissionNotice && (
            <p role="status" className="text-sm text-muted-foreground">
              {permissionNotice}
              {missingPreference && (
                <>
                  {" "}
                  <button
                    type="button"
                    className="underline"
                    onClick={refreshPreferences}
                  >
                    Refresh preference
                  </button>
                </>
              )}
            </p>
          )}
          {blockedPreference && (
            <a
              href="/text-preferences"
              target="_blank"
              rel="noopener noreferrer"
              className="text-sm underline"
            >
              Review text preferences (new tab)
            </a>
          )}
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            onClick={() => onOpenChange(false)}
            disabled={sharing || savingDraft}
          >
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
