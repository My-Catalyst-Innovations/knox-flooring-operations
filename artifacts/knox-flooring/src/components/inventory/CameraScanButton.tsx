import { useEffect, useRef, useState } from "react";
import { Camera } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { IScannerControls } from "@zxing/browser";

export function CameraScanButton({ onScan, disabled = false, maxLength = 512 }: {
  onScan: (code: string) => void; disabled?: boolean; maxLength?: number;
}) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const [starting, setStarting] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [paused, setPaused] = useState(false);
  const [preview, setPreview] = useState<HTMLVideoElement | null>(null);
  const received = useRef(onScan);
  received.current = onScan;
  useEffect(() => {
    if (!open) return;
    const pause = () => { setPaused(true); setOpen(false); };
    const visibility = () => { if (document.visibilityState === "hidden") pause(); };
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", pause);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", pause);
    };
  }, [open]);
  useEffect(() => {
    if (!open || disabled || !preview) return;
    let active = true;
    let controls: IScannerControls | undefined;
    const stop = () => {
      controls?.stop();
      const stream = preview?.srcObject as MediaStream | null;
      stream?.getTracks?.().forEach(track => track.stop());
      if (preview) preview.srcObject = null;
    };
    setError(""); setStarting(true);
    async function start() {
      if (window.isSecureContext === false) {
        setError("Camera access needs a secure connection. Open the HTTPS address for your workspace, or select the product manually.");
        setStarting(false); return;
      }
      if (!preview || !navigator.mediaDevices?.getUserMedia) {
        setError("Camera scanning is unavailable in this browser. Enter the code or select the product manually.");
        setStarting(false); return;
      }
      try {
        const { BrowserMultiFormatReader } = await import("@zxing/browser");
        if (!active) return;
        const reader = new BrowserMultiFormatReader();
        controls = await reader.decodeFromConstraints({ audio: false, video: { facingMode: { ideal: "environment" } } }, preview, (result, _failure, scanner) => {
          if (!active || !result) return;
          const code = result.getText().trim();
          if (!code || code.length > maxLength || /[\p{Cc}]/u.test(code)) {
            setError("This label could not be read as a supported product or location code. Try another label or enter it manually.");
            return;
          }
          active = false;
          scanner.stop(); stop();
          received.current(code);
          setOpen(false);
        });
        if (!active) stop(); else setStarting(false);
      } catch (failure) {
        if (!active) return;
        stop(); setStarting(false);
        setError(failure instanceof DOMException && failure.name === "NotAllowedError"
          ? "Camera access was not allowed. Allow camera access in your browser's website settings, then try again. You can also enter the code or select the product manually."
          : "The camera could not be opened. Check camera access, or enter the label manually.");
      }
    }
    void start();
    return () => { active = false; stop(); };
  }, [open, disabled, maxLength, preview, attempt]);
  return <>
    <Button type="button" variant="outline" className="min-h-11" disabled={disabled} onClick={() => { setPaused(false); setOpen(true); }}><Camera className="mr-2 h-4 w-4" />Scan with camera</Button>
    {paused && <p role="status" className="text-sm text-muted-foreground">Camera paused when you left this screen. Tap Scan with camera to continue.</p>}
    <Dialog open={open} onOpenChange={setOpen}><DialogContent className="max-h-[90svh] overflow-y-auto">
      <DialogHeader><DialogTitle>Scan a label</DialogTitle><DialogDescription>Point your camera at a barcode. Review the detected code before recording any stock changes.</DialogDescription></DialogHeader>
      <video ref={setPreview} autoPlay playsInline muted aria-label="Barcode camera preview" className="aspect-video w-full rounded-md bg-slate-950 object-contain" />
      {starting && <p role="status" className="text-sm">Opening camera…</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {error && <Button type="button" variant="outline" disabled={starting} onClick={() => setAttempt(value => value + 1)}>Try camera again</Button>}
      <p className="text-sm text-muted-foreground">Camera images stay on this device. No scanner or printer is required. Scan an existing label or a practice barcode displayed on another screen. You can also enter the code or select the product manually.</p>
      <Button type="button" variant="outline" onClick={() => setOpen(false)}>Cancel scan</Button>
    </DialogContent></Dialog>
  </>;
}
