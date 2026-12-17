import { useEffect, useRef, useState } from "react";
import { Camera } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { IScannerControls } from "@zxing/browser";

export type CameraLabelMatch = { title: string; description?: string };

type CameraScanButtonProps = {
  onScan: (code: string) => void;
  disabled?: boolean;
  maxLength?: number;
  format?: "any" | "code128";
  buttonLabel?: string;
  dialogTitle?: string;
  confirmationLabel?: string;
  validateCode?: (code: string, signal: AbortSignal) => CameraLabelMatch | Promise<CameraLabelMatch>;
  onConfirmedCloseAutoFocus?: (event: Event) => void;
};

type BarcodePoint = { getX(): number; getY(): number };

const guideInset = { horizontal: 8, vertical: 27 };

function isInsideGuide(video: HTMLVideoElement, points: readonly BarcodePoint[] | undefined) {
  if (!points?.length || !video.videoWidth || !video.videoHeight) return true;

  return points.every(point => {
    const x = 100 * point.getX() / video.videoWidth;
    const y = 100 * point.getY() / video.videoHeight;
    return x >= guideInset.horizontal && x <= 100 - guideInset.horizontal &&
      y >= guideInset.vertical && y <= 100 - guideInset.vertical;
  });
}

export function CameraScanButton({
  onScan,
  disabled = false,
  maxLength = 512,
  format = "any",
  buttonLabel = "Scan with camera",
  dialogTitle = "Scan a label",
  confirmationLabel = "Use barcode",
  validateCode,
  onConfirmedCloseAutoFocus,
}: CameraScanButtonProps) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const [starting, setStarting] = useState(false);
  const [checking, setChecking] = useState(false);
  const [progress, setProgress] = useState("");
  const [slow, setSlow] = useState(false);
  const [insideGuide, setInsideGuide] = useState(false);
  const [match, setMatch] = useState<(CameraLabelMatch & { code: string }) | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [preview, setPreview] = useState<HTMLVideoElement | null>(null);
  const [cameraAspectRatio, setCameraAspectRatio] = useState<number | null>(null);
  const received = useRef(onScan);
  const validate = useRef(validateCode);
  const confirmedClose = useRef(false);
  received.current = onScan;
  validate.current = validateCode;

  useEffect(() => {
    if (!open || disabled || !preview) return;
    const video = preview;
    const measurePreview = () => {
      if (video.videoWidth && video.videoHeight) setCameraAspectRatio(video.videoWidth / video.videoHeight);
    };
    video.addEventListener("loadedmetadata", measurePreview);
    video.addEventListener("resize", measurePreview);
    measurePreview();
    let active = true;
    let controls: IScannerControls | undefined;
    let lookup: AbortController | undefined;
    let lookupTimer: ReturnType<typeof setTimeout> | undefined;
    let pending = false;
    let candidate = { code: "", count: 0 };
    let rejected = "";
    const helpTimer = setTimeout(() => { if (active) setSlow(true); }, 8000);
    const stop = () => {
      clearTimeout(helpTimer);
      clearTimeout(lookupTimer);
      lookup?.abort();
      controls?.stop();
      const stream = video.srcObject as MediaStream | null;
      stream?.getTracks?.().forEach(track => track.stop());
      video.srcObject = null;
    };
    setError(""); setStarting(true); setChecking(false); setSlow(false);
    setInsideGuide(false);
    setProgress("Keep the full barcode and its white edges inside the guide.");
    async function start() {
      if (!navigator.mediaDevices?.getUserMedia) {
        stop(); setError("Camera scanning is unavailable in this browser. Close this window and type the label instead.");
        setStarting(false); return;
      }
      try {
        const [{ BrowserMultiFormatReader }, { BarcodeFormat, DecodeHintType }] = await Promise.all([
          import("@zxing/browser"), import("@zxing/library"),
        ]);
        if (!active) return;
        const hints = new Map();
        hints.set(DecodeHintType.TRY_HARDER, true);
        if (format === "code128") hints.set(DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.CODE_128]);
        const reader = new BrowserMultiFormatReader(hints, { delayBetweenScanAttempts: 100, delayBetweenScanSuccess: 200 });
        controls = await reader.decodeFromConstraints({ audio: false, video: {
          facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 },
        } }, video, (result, _failure, scanner) => {
          if (!active || pending || !result) return;
          const code = result.getText().trim();
          if (!code || code.length > maxLength || /[\p{Cc}]/u.test(code) ||
            (format === "code128" && result.getBarcodeFormat() !== BarcodeFormat.CODE_128)) {
            candidate = { code: "", count: 0 };
            setInsideGuide(false);
            setError("This is not a supported label for this screen. Keep the full printed barcode in view or type its label instead.");
            return;
          }
          const points = result.getResultPoints?.();
          if (!isInsideGuide(video, points)) {
            candidate = { code: "", count: 0 };
            setInsideGuide(false);
            setProgress("Barcode spotted outside the guide. Center it and keep both white edges in view.");
            return;
          }
          if (code === rejected) return;
          setInsideGuide(Boolean(points?.length && video.videoWidth && video.videoHeight));
          candidate = code === candidate.code ? { code, count: candidate.count + 1 } : { code, count: 1 };
          setError("");
          setProgress(`Barcode spotted. Hold steady (${Math.min(candidate.count, 3)} of 3 readings).`);
          if (candidate.count < 3) return;
          pending = true;
          setChecking(true);
          setProgress(validate.current ? "Checking the label against this company's records…" : "Reading barcode…");
          lookup = new AbortController();
          const signal = lookup.signal;
          const deadline = new Promise<never>((_, reject) => {
            lookupTimer = setTimeout(() => { reject(new Error("The label check took too long. Try again or type the label.")); lookup?.abort(); }, 8000);
          });
          void (async () => {
            try {
              const found: CameraLabelMatch = validate.current
                ? await Promise.race([Promise.resolve(validate.current(code, signal)), deadline])
                : { title: "Barcode read" };
              if (!active || signal.aborted) return;
              if (!found || typeof found.title !== "string" || !found.title.trim()) throw new Error("The label could not be matched. Try again or type the label.");
              active = false;
              scanner.stop(); stop();
              setMatch({ ...found, code });
              setStarting(false); setChecking(false);
            } catch (failure) {
              if (!active) return;
              rejected = code; candidate = { code: "", count: 0 };
              setInsideGuide(false);
              setError(failure instanceof Error ? failure.message : "The label could not be checked. Try again or type the label.");
              setProgress("No label selected. Try another angle or choose Try again.");
            } finally {
              clearTimeout(lookupTimer);
              pending = false;
              if (active) setChecking(false);
            }
          })();
        });
        if (!active) stop(); else setStarting(false);
      } catch (failure) {
        if (!active) return;
        stop(); setStarting(false);
        setError(failure instanceof DOMException && failure.name === "NotAllowedError"
          ? "Camera access was not allowed. Close this window and type the label instead."
          : "The camera could not be opened. Check camera access, or close this window and type the label.");
      }
    }
    void start();
    return () => {
      active = false;
      video.removeEventListener("loadedmetadata", measurePreview);
      video.removeEventListener("resize", measurePreview);
      stop();
    };
  }, [open, disabled, preview, attempt, format, maxLength]);

  function begin() {
    confirmedClose.current = false;
    setMatch(null);
    setCameraAspectRatio(null);
    setOpen(true);
    setAttempt(value => value + 1);
  }

  function retry() {
    setMatch(null);
    setCameraAspectRatio(null);
    setAttempt(value => value + 1);
  }

  function confirm() {
    if (!match || disabled) return;
    received.current(match.code);
    confirmedClose.current = true;
    setOpen(false);
  }
  const previewAspectRatio = cameraAspectRatio ?? 16 / 9;
  return <>
    <Button type="button" variant="outline" disabled={disabled} onClick={begin}><Camera className="mr-2 h-4 w-4" />{buttonLabel}</Button>
    <Dialog open={open} onOpenChange={setOpen}><DialogContent onCloseAutoFocus={event => {
      if (!confirmedClose.current) return;
      confirmedClose.current = false;
      onConfirmedCloseAutoFocus?.(event);
    }}>
      <DialogHeader><DialogTitle>{dialogTitle}</DialogTitle><DialogDescription>The camera reads automatically; there is no shutter button. Center the barcode, include both white edges, and hold still. Review the result before confirming.</DialogDescription></DialogHeader>
      <div
        hidden={Boolean(match)}
        className="relative mx-auto w-full overflow-hidden rounded-md bg-slate-950"
        style={{ aspectRatio: previewAspectRatio, maxWidth: `min(${55 * previewAspectRatio}dvh, ${28 * previewAspectRatio}rem)` }}
      >
        <video ref={setPreview} autoPlay playsInline muted aria-label="Barcode camera preview" className="absolute inset-0 h-full w-full object-contain" />
        {cameraAspectRatio !== null && !match && <div
          aria-hidden="true"
          style={{ insetInline: `${guideInset.horizontal}%`, insetBlock: `${guideInset.vertical}%` }}
          className={"pointer-events-none absolute rounded border-2 shadow-[0_0_0_999px_rgba(0,0,0,0.2)] " +
            (insideGuide ? "border-emerald-400" : "border-white")}
        />}
      </div>
      {starting && <p role="status" className="text-sm">Opening camera…</p>}
      {!starting && !match && <p role="status" aria-live="polite" className="text-sm">{checking ? "Checking label…" : progress}</p>}
      {slow && !match && !checking && <p className="text-sm">No match yet? Move the camera farther back until the full barcode fits, avoid glare, and hold steady. You can close this window and type the printed label.</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {match && <div role="status" className="space-y-1 rounded-md border border-emerald-600 p-3">
        <p className="font-medium">Ready to use: {match.title}</p>
        {match.description && <p className="text-sm">{match.description}</p>}
        <code className="block break-all text-sm">{match.code}</code>
        <p className="text-sm">Confirm this matches the printed label. Scanning does not change stock.</p>
      </div>}
      <p className="text-sm text-muted-foreground">Camera images stay on this device.</p>
      <div className="flex flex-wrap gap-2">
        {match && <Button type="button" disabled={disabled} onClick={confirm}>{confirmationLabel}</Button>}
        {(match || error || slow) && <Button type="button" variant="outline" disabled={disabled} onClick={retry}>Try again</Button>}
        <Button type="button" variant="outline" onClick={() => setOpen(false)}>Cancel scan</Button>
      </div>
    </DialogContent></Dialog>
  </>;
}
