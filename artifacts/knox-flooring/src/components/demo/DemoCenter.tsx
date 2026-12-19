import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLocation } from "wouter";
import {
  ArrowLeft,
  BookOpen,
  ChevronRight,
  Clock3,
  Headphones,
  HelpCircle,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  SkipForward,
  Sparkles,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { customFetch } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import { Badge } from "@/components/ui/badge";
import { useAuth } from "@/contexts/auth";
import type { MissionDefinition, PageGuide, TrainingRun, TrainingStatus, TrainingStep } from "./training-types";

const api = <T,>(path: string, options?: RequestInit) => customFetch<T>(`/api${path}`, { ...options, responseType: "json" });
const businessDialogSelector = '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]';

function errorText(error: unknown) {
  if (error instanceof Error) return error.message;
  return "Something interrupted the training. Please try again.";
}

function narrationErrorMessage(code: unknown) {
  switch (code) {
    case "voice_access_denied": return "Voice narration access needs attention. Captions remain available. Ask your administrator to check the voice provider access.";
    case "voice_scope_denied": return "The configured voice service key needs narration permission. Captions remain available. Ask your administrator to check provider access.";
    case "voice_busy": return "The voice service cannot accept this request right now. Captions remain available; try Replay later.";
    case "voice_request_rejected": return "The voice service could not use the configured voice settings. Captions remain available; ask your administrator to check voice setup.";
    case "voice_timeout": return "The voice service took too long to respond. Captions remain available; try Replay again.";
    case "voice_connection_failed": return "The voice service could not be reached. Captions remain available; try Replay again.";
    case "voice_audio_invalid": return "The voice service did not return usable audio. Captions remain available; try Replay again.";
    case "voice_cache_unavailable": return "Narration storage is temporarily unavailable. Captions remain available; try Replay again.";
    case "voice_audit_unavailable": return "The narration request could not be recorded. Captions remain available; try Replay again.";
    default: return "Narration is temporarily unavailable. Continue with the visible captions or try Replay.";
  }
}

function latestRun(runs: TrainingRun[], missionKey: string) {
  return runs.find((run) => run.missionKey === missionKey);
}

function progressFor(run: TrainingRun | undefined, steps: number) {
  if (!run) return 0;
  if (run.status === "completed") return 100;
  return Math.round((run.currentStep / Math.max(steps, 1)) * 100);
}

function pageMatches(pathname: string, route: string) {
  return route === "/" ? pathname === "/" : pathname === route || pathname.startsWith(`${route}/`);
}

export function DemoCenter() {
  const [location, navigate] = useLocation();
  const { user, switchPersona } = useAuth();
  const [status, setStatus] = useState<TrainingStatus | null>(null);
  const [centerOpen, setCenterOpen] = useState(false);
  const [welcomeOpen, setWelcomeOpen] = useState(false);
  const [activeRun, setActiveRun] = useState<TrainingRun | null>(null);
  const [activeGuide, setActiveGuide] = useState<PageGuide | null>(null);
  const [targetRect, setTargetRect] = useState<DOMRect | null>(null);
  const [targetMissing, setTargetMissing] = useState(false);
  const [businessDialogOpen, setBusinessDialogOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [voiceEnabled, setVoiceEnabled] = useState(false);
  const [audioState, setAudioState] = useState<"idle" | "loading" | "playing" | "blocked" | "unavailable">("idle");
  const [activeNarrationProvider, setActiveNarrationProvider] = useState<string | null>(null);
  const [activeNarrationVoice, setActiveNarrationVoice] = useState<string | null>(null);
  const [activeNarrationModel, setActiveNarrationModel] = useState<string | null>(null);
  const [narrationFallbackReason, setNarrationFallbackReason] = useState<string | null>(null);
  const [narrationError, setNarrationError] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  const audioRequestRef = useRef<AbortController | null>(null);
  const audioRequestVersionRef = useRef(0);
  const lastFocusRef = useRef<HTMLElement | null>(null);
  const trainingPanelRef = useRef<HTMLElement | null>(null);
  const currentRoleRef = useRef(user?.role);
  currentRoleRef.current = user?.role;
  const isActualOwner = user?.actualRole === "owner" || (!user?.actualRole && user?.role === "owner");

  const refresh = useCallback(async () => {
    const next = await api<TrainingStatus>("/demo/status");
    setStatus(next);
    setVoiceEnabled(next.preferences.voiceEnabled);
    const resumable = next.runs.find((run) => run.status === "active" && next.missions.some((item) => item.key === run.missionKey && item.role === currentRoleRef.current));
    setActiveRun(next.practice.enabled ? resumable ?? null : null);
    if (!next.preferences.welcomeDismissed && !resumable) setWelcomeOpen(true);
    return next;
  }, []);

  useEffect(() => {
    void refresh().catch(() => undefined);
    const showCenter = () => { lastFocusRef.current = document.activeElement as HTMLElement; setCenterOpen(true); };
    window.addEventListener("knox:demo-center", showCenter);
    return () => window.removeEventListener("knox:demo-center", showCenter);
  }, [refresh]);

  const mission = useMemo(
    () => status?.missions.find((item) => item.key === activeRun?.missionKey) ?? null,
    [status, activeRun],
  );
  const missionStep = mission && activeRun && mission.role === user?.role ? mission.steps[activeRun.currentStep] : null;
  const guideStep = activeGuide ? {
    id: `guide-${activeGuide.key}`,
    route: activeGuide.route,
    target: activeGuide.target,
    placement: "center" as const,
    kind: "info" as const,
    title: `${activeGuide.name} Page Guide`,
    explanation: activeGuide.summary,
    instruction: "Use this guide whenever you want a quick reminder. Close it when you are ready to work freely.",
    narration: activeGuide.narration,
    seconds: 24,
  } : null;
  const activeStep: TrainingStep | null = missionStep ?? guideStep;

  const currentGuide = useMemo(() => {
    if (!status) return null;
    return [...status.pageGuides].sort((a, b) => b.route.length - a.route.length).find((guide) => pageMatches(location, guide.route)) ?? null;
  }, [status, location]);

  const stopAudio = useCallback(() => {
    audioRequestVersionRef.current += 1;
    audioRequestRef.current?.abort();
    audioRequestRef.current = null;
    if (audioRef.current) {
      audioRef.current.onended = null;
      audioRef.current.onerror = null;
      audioRef.current.pause();
    }
    audioRef.current = null;
    if (audioUrlRef.current) URL.revokeObjectURL(audioUrlRef.current);
    audioUrlRef.current = null;
    setActiveNarrationProvider(null);
    setActiveNarrationVoice(null);
    setActiveNarrationModel(null);
    setNarrationFallbackReason(null);
    setNarrationError(null);
    setAudioState("idle");
  }, []);

  const playbackFailure = useCallback((error: unknown) => {
    const blocked = typeof error === "object" && error !== null && "name" in error && error.name === "NotAllowedError";
    if (blocked) { setAudioState(current => current === "loading" ? "blocked" : current); return; }
    setNarrationFallbackReason(null);
    setNarrationError("This narration audio could not be played. Captions remain available; try Replay again.");
    setAudioState("unavailable");
  }, []);

  const playAudio = useCallback(async (step: TrainingStep) => {
    stopAudio();
    const request = new AbortController();
    audioRequestRef.current = request;
    const requestVersion = audioRequestVersionRef.current;
    const isCurrent = () => !request.signal.aborted && requestVersion === audioRequestVersionRef.current;
    setAudioState("loading");
    let audioReceived = false;
    try {
      const response = await fetch(`/api/demo/audio/${encodeURIComponent(step.id)}`, { credentials: "include", cache: "no-store", signal: request.signal });
      if (!isCurrent()) return;
      if (!response.ok) {
        const details = await response.json().catch(() => null) as { code?: unknown } | null;
        if (!isCurrent()) return;
        setNarrationError(narrationErrorMessage(details?.code));
        setAudioState("unavailable");
        return;
      }
      const blob = await response.blob();
      if (!isCurrent()) return;
      if (!blob.size || !/^audio\/[a-z0-9.+-]+$/i.test(blob.type.split(";")[0].trim())) {
        setNarrationError(narrationErrorMessage("voice_audio_invalid"));
        setAudioState("unavailable");
        return;
      }
      audioReceived = true;
      setActiveNarrationProvider(response.headers.get("X-Narration-Provider"));
      setActiveNarrationVoice(response.headers.get("X-Narration-Voice"));
      setActiveNarrationModel(response.headers.get("X-Narration-Model"));
      setNarrationFallbackReason(response.headers.get("X-Narration-Fallback-Reason"));
      const objectUrl = URL.createObjectURL(blob);
      audioUrlRef.current = objectUrl;
      const audio = new Audio(objectUrl);
      audioRef.current = audio;
      audio.onended = () => { if (isCurrent()) setAudioState("idle"); };
      audio.onerror = () => { if (isCurrent()) playbackFailure(null); };
      try {
        await audio.play();
        if (isCurrent()) setAudioState(current => current === "loading" ? "playing" : current);
      } catch (error) {
        if (isCurrent()) playbackFailure(error);
      }
    } catch {
      if (isCurrent()) {
        if (audioReceived) playbackFailure(null);
        else { setNarrationError(narrationErrorMessage("voice_connection_failed")); setAudioState("unavailable"); }
      }
    }
  }, [stopAudio, playbackFailure]);

  const replayAudio = useCallback(async (step: TrainingStep) => {
    const audio = audioRef.current;
    const request = audioRequestRef.current;
    if (audioState !== "blocked" || !audio || !request || request.signal.aborted) {
      void playAudio(step);
      return;
    }
    // A real Replay click supplies the user activation that autoplay lacked.
    // Start the retained current Audio immediately, without a new fetch/await.
    const version = audioRequestVersionRef.current;
    const isCurrent = () => !request.signal.aborted && audioRequestVersionRef.current === version && audioRef.current === audio;
    setAudioState("loading");
    setNarrationError(null);
    try {
      await audio.play();
      if (isCurrent()) setAudioState(current => current === "loading" ? "playing" : current);
    } catch (error) {
      if (isCurrent()) playbackFailure(error);
    }
  }, [audioState, playAudio, playbackFailure]);

  useEffect(() => {
    if (!activeStep) { stopAudio(); return; }
    setError("");
    if (!pageMatches(location, activeStep.route)) navigate(activeStep.route);
    if (voiceEnabled) void playAudio(activeStep);
    else stopAudio();
    return stopAudio;
  }, [activeStep?.id]); // Route and audio changes are intentionally tied to the registered step.

  useEffect(() => {
    const inspectDialogs = () => setBusinessDialogOpen(Boolean(document.querySelector(businessDialogSelector)));
    inspectDialogs();
    const observer = new MutationObserver(inspectDialogs);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-state', 'role'] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (trainingPanelRef.current) trainingPanelRef.current.scrollTop = 0;
  }, [activeStep?.id, businessDialogOpen]);

  useEffect(() => {
    if (!voiceEnabled || !mission || !activeRun || mission.role !== user?.role) return;
    const next = mission.steps[activeRun.currentStep + 1];
    if (!next) return;
    const request = new AbortController();
    void fetch(`/api/demo/audio/${encodeURIComponent(next.id)}`, { credentials: "include", cache: "no-store", signal: request.signal }).catch(() => undefined);
    return () => request.abort();
  }, [voiceEnabled, mission?.key, activeRun?.currentStep, user?.role]);

  useEffect(() => {
    if (!activeStep) { setTargetRect(null); setTargetMissing(false); return; }
    let target: HTMLElement | null = null;
    let disposed = false;
    let missingTimer = 0;
    let retryTimer = 0;
    const update = () => {
      if (disposed || typeof document === "undefined") return;
      target = document.querySelector<HTMLElement>(`[data-training-id="${CSS.escape(activeStep.target)}"]`);
      if (target && target.getClientRects().length) {
        setTargetRect(target.getBoundingClientRect());
        setTargetMissing(false);
        window.clearTimeout(missingTimer);
      } else {
        setTargetRect(null);
      }
    };
    const discover = () => {
      if (disposed) return;
      update();
      if (target) {
        const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        const compactViewport = window.innerWidth < 640;
        target.scrollIntoView({ block: compactViewport ? "start" : "center", inline: "center", behavior: reducedMotion ? "auto" : "smooth" });
        window.setTimeout(update, reducedMotion ? 0 : 350);
      } else retryTimer = window.setTimeout(discover, 250);
    };
    missingTimer = window.setTimeout(() => setTargetMissing(true), 8000);
    const observer = new MutationObserver(update);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true });
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    discover();
    return () => {
      disposed = true;
      observer.disconnect();
      window.clearTimeout(missingTimer);
      window.clearTimeout(retryTimer);
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [activeStep?.id, location]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // A newly mounted dialog can receive a key before its observer updates state.
      if (!activeStep || businessDialogOpen || event.defaultPrevented || document.querySelector(businessDialogSelector)) return;
      if (event.key === "Escape") { event.preventDefault(); void pauseMission(); }
      if (event.altKey && event.key === "ArrowLeft") { event.preventDefault(); void goBack(); }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [activeStep?.id, activeRun?.id, businessDialogOpen]);

  const savePreference = async (updates: { voiceEnabled?: boolean; welcomeDismissed?: boolean }) => {
    const preferences = await api<TrainingStatus["preferences"]>("/demo/preferences", { method: "PUT", body: JSON.stringify(updates) });
    setStatus((current) => current ? { ...current, preferences } : current);
    if (typeof updates.voiceEnabled === "boolean") setVoiceEnabled(updates.voiceEnabled);
  };

  const dismissWelcome = async (openTraining: boolean) => {
    setWelcomeOpen(false);
    if (openTraining) setCenterOpen(true);
    try { await savePreference({ welcomeDismissed: true }); } catch { /* The invitation remains non-blocking. */ }
  };

  const startMission = async (item: MissionDefinition, withVoice: boolean) => {
    if (!status?.practice.enabled) return;
    setBusy(true); setError("");
    try {
      if (isActualOwner && item.role !== user?.role) await switchPersona(item.role === "owner" ? null : item.role);
      const run = await api<TrainingRun>(`/demo/missions/${item.key}/start`, { method: "POST", body: JSON.stringify({ voiceEnabled: withVoice }) });
      setVoiceEnabled(withVoice);
      setActiveRun(run);
      setActiveGuide(null);
      setCenterOpen(false);
      setStatus((current) => current ? { ...current, runs: [run, ...current.runs.filter((candidate) => candidate.id !== run.id)], preferences: { ...current.preferences, voiceEnabled: withVoice, welcomeDismissed: true } } : current);
    } catch (nextError) { setError(errorText(nextError)); }
    finally { setBusy(false); }
  };

  const resumeMission = async (run: TrainingRun) => {
    const item = status?.missions.find((candidate) => candidate.key === run.missionKey);
    if (!item) return;
    setBusy(true); setError("");
    try {
      if (isActualOwner && item.role !== user?.role) await switchPersona(item.role === "owner" ? null : item.role);
      const resumed = await api<TrainingRun>(`/demo/missions/${run.missionKey}`, { method: "PUT", body: JSON.stringify({ runId: run.id, status: "active", currentStep: run.currentStep }) });
      setActiveRun(resumed); setVoiceEnabled(resumed.voiceEnabled); setCenterOpen(false);
    } catch (nextError) { setError(errorText(nextError)); }
    finally { setBusy(false); }
  };

  const restartMission = async (run = activeRun) => {
    if (!run) return;
    setBusy(true); setError("");
    try {
      const item = status?.missions.find((candidate) => candidate.key === run.missionKey);
      if (isActualOwner && item && item.role !== user?.role) await switchPersona(item.role === "owner" ? null : item.role);
      const restarted = await api<TrainingRun>(`/demo/missions/${run.missionKey}/restart`, { method: "POST", body: JSON.stringify({ runId: run.id }) });
      setActiveRun(restarted); setActiveGuide(null); setCenterOpen(false);
    } catch (nextError) { setError(errorText(nextError)); }
    finally { setBusy(false); }
  };

  const pauseMission = async () => {
    if (activeGuide) { setActiveGuide(null); stopAudio(); lastFocusRef.current?.focus(); return; }
    if (!activeRun) return;
    setBusy(true);
    try {
      const paused = await api<TrainingRun>(`/demo/missions/${activeRun.missionKey}/exit`, { method: "POST", body: JSON.stringify({ runId: activeRun.id }) });
      setActiveRun(null); setStatus((current) => current ? { ...current, runs: [paused, ...current.runs.filter((run) => run.id !== paused.id)] } : current); stopAudio();
      if (isActualOwner && user?.previewRole) await switchPersona(null);
    } catch (nextError) { setError(errorText(nextError)); }
    finally { setBusy(false); }
  };

  const exitMission = async () => {
    if (activeGuide) { setActiveGuide(null); stopAudio(); return; }
    if (!activeRun) return;
    setBusy(true);
    try {
      const exited = await api<TrainingRun>(`/demo/missions/${activeRun.missionKey}/exit`, { method: "POST", body: JSON.stringify({ runId: activeRun.id, discard: true }) });
      setActiveRun(null); setStatus((current) => current ? { ...current, runs: [exited, ...current.runs.filter((run) => run.id !== exited.id)] } : current); stopAudio();
      if (isActualOwner && user?.previewRole) await switchPersona(null);
      setCenterOpen(true);
    } catch (nextError) { setError(errorText(nextError)); }
    finally { setBusy(false); }
  };

  const verifyStep = async (skipped = false) => {
    if (activeGuide) { setActiveGuide(null); stopAudio(); lastFocusRef.current?.focus(); return; }
    if (!activeRun || !missionStep) return;
    setBusy(true); setError("");
    try {
      const updated = await api<TrainingRun & { complete?: boolean }>(`/demo/missions/${activeRun.missionKey}/verify`, { method: "POST", body: JSON.stringify({ runId: activeRun.id, stepId: missionStep.id, skipped }) });
      setStatus((current) => current ? { ...current, runs: [updated, ...current.runs.filter((run) => run.id !== updated.id)] } : current);
      if (updated.complete) { setActiveRun(null); stopAudio(); if (isActualOwner && user?.previewRole) await switchPersona(null); setCenterOpen(true); }
      else setActiveRun(updated);
    } catch (nextError) { setError(errorText(nextError)); }
    finally { setBusy(false); }
  };

  const goBack = async () => {
    if (!activeRun || !mission || activeRun.currentStep === 0) return;
    setBusy(true);
    try {
      const updated = await api<TrainingRun>(`/demo/missions/${activeRun.missionKey}`, { method: "PUT", body: JSON.stringify({ runId: activeRun.id, status: "active", currentStep: activeRun.currentStep - 1 }) });
      setActiveRun(updated);
    } catch (nextError) { setError(errorText(nextError)); }
    finally { setBusy(false); }
  };

  const toggleVoice = async () => {
    const next = !voiceEnabled;
    setVoiceEnabled(next);
    if (next && activeStep) void playAudio(activeStep); else stopAudio();
    try { await savePreference({ voiceEnabled: next }); } catch { /* Voice still changes for this session. */ }
  };

  const openPageGuide = () => {
    if (!currentGuide) return;
    lastFocusRef.current = document.activeElement as HTMLElement;
    setActiveGuide(currentGuide);
  };

  const retryTarget = () => {
    setTargetMissing(false);
    const element = activeStep ? document.querySelector<HTMLElement>(`[data-training-id="${CSS.escape(activeStep.target)}"]`) : null;
    if (element) { element.scrollIntoView({ block: "center" }); setTargetRect(element.getBoundingClientRect()); }
    else window.setTimeout(() => setTargetMissing(true), 600);
  };

  const resetTraining = async () => {
    if (!window.confirm("Reset your mission history and show the first-time training invitation again?")) return;
    setBusy(true); setError("");
    try {
      await api("/demo/training/reset", { method: "POST" });
      stopAudio(); setActiveRun(null); setActiveGuide(null); setCenterOpen(false);
      const next = await refresh();
      setStatus(next); setWelcomeOpen(true);
    } catch (nextError) { setError(errorText(nextError)); }
    finally { setBusy(false); }
  };

  const panelOnLeft = Boolean(targetRect && typeof window !== "undefined" && targetRect.left + (targetRect.width / 2) > window.innerWidth / 2);
  const unresolvedTargetMissing = targetMissing && activeStep?.kind !== "action";
  const configuredNarrationProvider = status?.narration.provider;
  const narrationProvider = activeNarrationProvider ?? (configuredNarrationProvider === "OpenAI fallback" ? "OpenAI" : configuredNarrationProvider);
  const narrationVoice = activeNarrationVoice ?? status?.narration.voice;
  const narrationModel = activeNarrationModel ?? status?.narration.model;
  const narrationLabel = narrationProvider === "ElevenLabs"
    ? `ElevenLabs · ${narrationVoice || "warm teaching voice"}`
    : narrationProvider === "OpenAI"
      ? `${narrationModel === "gpt-realtime-2.1-mini" ? "OpenAI Realtime backup narrator" : "OpenAI backup narrator"}${narrationVoice ? ` · ${narrationVoice}` : ""}`
      : narrationProvider === "Unavailable"
        ? "Captions only"
        : "AI-generated narration";

  const overlay = activeStep && !businessDialogOpen ? createPortal(<>
    {targetRect && <div
      aria-hidden="true"
      className="pointer-events-none fixed z-[60] rounded-xl ring-4 ring-sky-400 ring-offset-4 ring-offset-transparent transition-all duration-200"
      style={{ left: targetRect.left - 6, top: targetRect.top - 6, width: targetRect.width + 12, height: targetRect.height + 12, boxShadow: "0 0 0 9999px rgba(7, 20, 47, .72)" }}
    />}
    {!targetRect && !unresolvedTargetMissing && <div className="pointer-events-none fixed inset-0 z-[60] bg-[#07142F]/70" aria-hidden="true" />}
    <aside
      ref={trainingPanelRef}
      className={`fixed bottom-3 z-[70] max-h-[45vh] w-[min(430px,calc(100vw-1.5rem))] overflow-y-auto rounded-lg border border-border bg-card shadow-2xl sm:max-h-[calc(100vh-1.5rem)] ${panelOnLeft ? "left-3" : "right-3"}`}
      role="dialog"
      aria-modal="true"
      aria-labelledby="training-step-title"
      aria-describedby="training-step-caption"
    >
      <div className="border-b bg-muted/40 p-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.14em] text-primary">
              <Sparkles className="h-3.5 w-3.5" />{mission ? mission.name : `${activeGuide?.name} guide`}
            </div>
            <h2 id="training-step-title" className="mt-1.5 text-lg font-semibold text-foreground">{unresolvedTargetMissing ? "This control is not available" : activeStep.title}</h2>
          </div>
          <Button variant="ghost" size="icon" onClick={() => void exitMission()} aria-label="Exit training"><X className="h-4 w-4" /></Button>
        </div>
        {mission && activeRun && <><Progress value={((activeRun.currentStep + 1) / mission.steps.length) * 100} className="mt-3 h-2" /><p className="mt-1.5 text-xs text-muted-foreground">Step {activeRun.currentStep + 1} of {mission.steps.length} · about {activeStep.seconds} seconds</p></>}
      </div>
      <div className="space-y-4 p-4">
        {unresolvedTargetMissing ? <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950 dark:bg-amber-950/30 dark:text-amber-100">
          The page may have changed, the control may be hidden for this role, or the page is still loading. Training will never trap you here.
        </div> : <>
          <p id="training-step-caption" className="text-sm leading-6 text-foreground">{activeStep.explanation}</p>
          <div className="rounded-xl border border-sky-200 bg-sky-50 p-3 dark:border-sky-900 dark:bg-sky-950/30">
            <p className="text-xs font-semibold uppercase tracking-wide text-sky-700 dark:text-sky-300">What to do</p>
            <p className="mt-1 text-sm leading-5 text-sky-950 dark:text-sky-100">{activeStep.instruction}</p>
          </div>
          {activeStep.kind === "action" && <div className="space-y-1 rounded-lg bg-muted px-3 py-2 text-xs text-muted-foreground">
            {activeRun?.practiceCustomerName && <p>Practice customer <strong className="select-all text-foreground">{activeRun.practiceCustomerName}</strong></p>}
            <p>Verification checks the saved practice record.</p>
          </div>}
        </>}
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => void toggleVoice()} aria-label={voiceEnabled ? "Mute narration" : "Turn on narration"}>
            {voiceEnabled ? <Volume2 className="mr-1.5 h-4 w-4" /> : <VolumeX className="mr-1.5 h-4 w-4" />}{voiceEnabled ? "Voice on" : "Voice off"}
          </Button>
          {voiceEnabled && <Button variant="ghost" size="sm" onClick={() => void replayAudio(activeStep)} disabled={audioState === "loading"}>
            {audioState === "loading" ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <Play className="mr-1.5 h-4 w-4" />}Replay
          </Button>}
          <span className="text-[11px] text-muted-foreground">{narrationLabel} · captions always shown</span>
        </div>
        {audioState === "blocked" && <p className="text-xs text-amber-700 dark:text-amber-300">Your browser blocked autoplay. Select Replay to hear this step.</p>}
        {audioState === "unavailable" && <p role="status" className="text-xs text-amber-700 dark:text-amber-300">{narrationError ?? narrationErrorMessage(undefined)}</p>}
        {voiceEnabled && narrationFallbackReason && narrationProvider === "OpenAI" && audioState === "playing" && <p role="status" className="text-xs text-amber-700 dark:text-amber-300">{narrationFallbackReason}</p>}
        {error && <p role="alert" className="rounded-lg bg-destructive/10 p-2 text-sm text-destructive">{error}</p>}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
          <div className="flex gap-1">
            {mission && <Button variant="ghost" size="sm" onClick={() => void goBack()} disabled={busy || !activeRun?.currentStep}><ArrowLeft className="mr-1 h-3.5 w-3.5" />Back</Button>}
            {mission && <Button variant="ghost" size="sm" onClick={() => void pauseMission()} disabled={busy}><Pause className="mr-1 h-3.5 w-3.5" />Pause</Button>}
            {mission && <Button variant="ghost" size="sm" onClick={() => void restartMission()} disabled={busy}><RotateCcw className="mr-1 h-3.5 w-3.5" />Restart</Button>}
          </div>
          <div className="flex gap-1">
            {unresolvedTargetMissing && <Button variant="outline" size="sm" onClick={retryTarget}>Retry</Button>}
            {mission && <Button variant="ghost" size="sm" onClick={() => void verifyStep(true)} disabled={busy}><SkipForward className="mr-1 h-3.5 w-3.5" />Skip</Button>}
            <Button size="sm" onClick={() => void verifyStep(unresolvedTargetMissing)} disabled={busy}>
              {busy && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}{activeGuide ? "Close guide" : unresolvedTargetMissing ? "Skip safely" : activeRun && mission && activeRun.currentStep === mission.steps.length - 1 ? activeStep.kind === "action" ? "Verify & complete" : "Complete mission" : activeStep.kind === "action" ? "Verify & continue" : "Next"}<ChevronRight className="ml-1 h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
        <p className="text-[11px] text-muted-foreground">Keyboard: Esc pauses · Alt + Left goes back</p>
      </div>
    </aside>
  </>, document.body) : null;

  return <>
    <Dialog open={welcomeOpen} onOpenChange={(next) => { if (!next) void dismissWelcome(false); }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <div className="flex h-12 w-12 items-center justify-center rounded-lg bg-primary text-white"><BookOpen className="h-6 w-6" /></div>
          <DialogTitle className="text-2xl">Learn Catalyst Works</DialogTitle>
          <DialogDescription className="text-base leading-6">{status?.practice.enabled ? "Practice missions explain each step and verify saved practice records. Choose narration or read the captions." : "Review workflow lessons and open a Page Guide for help with the current screen."}</DialogDescription>
        </DialogHeader>
        <div className="rounded-xl border bg-muted/40 p-3 text-sm text-muted-foreground"><Headphones className="mr-2 inline h-4 w-4 text-primary" />Voice is optional, interruptible, and always paired with visible captions.</div>
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end"><Button variant="ghost" onClick={() => void dismissWelcome(false)}>Not now</Button><Button onClick={() => void dismissWelcome(true)}>Explore Training</Button></div>
      </DialogContent>
    </Dialog>

    <Dialog open={centerOpen} onOpenChange={(next) => { setCenterOpen(next); if (!next) lastFocusRef.current?.focus(); }}>
      <DialogContent className="max-h-[88vh] max-w-4xl overflow-y-auto">
        <DialogHeader>
          <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-primary/10 text-primary"><BookOpen className="h-5 w-5" /></div>
          <DialogTitle className="text-2xl">Training Center</DialogTitle>
          <DialogDescription>{status?.practice.enabled ? "Choose a guided mission or continue where you stopped in this fictional workspace." : "Review the steps for each role or use the Page Guide on the page you have open."}</DialogDescription>
        </DialogHeader>
        {status?.practice.url && <Button asChild variant="outline" className="w-fit"><a href={status.practice.url} target="_blank" rel="noopener noreferrer">Open fictional practice workspace</a></Button>}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-muted/30 p-3">
          <div><p className="text-sm font-medium">Narration preference</p><p className="text-xs text-muted-foreground">{narrationLabel}. Warm, optional guidance with captions always visible.</p></div>
          <Button variant="outline" size="sm" onClick={() => void toggleVoice()}>{voiceEnabled ? <Volume2 className="mr-2 h-4 w-4" /> : <VolumeX className="mr-2 h-4 w-4" />}{voiceEnabled ? "Voice on" : "Voice off"}</Button>
        </div>
        {error && <p role="alert" className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive">{error}</p>}
        <div className="grid gap-4 md:grid-cols-2">
          {status?.lessons.map((item) => <details key={item.key} className="rounded-xl border bg-card p-4">
            <summary className="cursor-pointer font-semibold">{item.name}</summary>
            <p className="mt-2 text-sm text-muted-foreground">{item.summary}</p>
            <ol className="mt-3 space-y-3">
              {item.steps.map((step) => <li key={step.id} className="text-sm"><strong>{step.title}</strong><p className="text-muted-foreground">{step.explanation}</p></li>)}
            </ol>
          </details>)}
          {status?.missions.map((item, index) => {
            const run = latestRun(status.runs, item.key);
            const progress = progressFor(run, item.steps.length);
            return <article key={item.key} className={`rounded-2xl border p-4 ${index === 0 ? "md:col-span-2 border-primary/25 bg-primary/5" : "bg-card"}`}>
              <div className="flex items-center justify-between gap-3"><Badge variant={index === 0 ? "default" : "secondary"}>{item.role}</Badge><span className="flex items-center gap-1 text-xs text-muted-foreground"><Clock3 className="h-3.5 w-3.5" />{item.minutes} min</span></div>
              <h3 className="mt-3 text-base font-semibold">{item.name}</h3><p className="mt-1 text-sm leading-5 text-muted-foreground">{item.summary}</p>
              {run && <div className="mt-3"><div className="mb-1 flex justify-between text-xs text-muted-foreground"><span>{run.status === "completed" ? (run.checkpoints.some((checkpoint) => checkpoint.endsWith(":skipped")) ? "Finished with skipped steps — restart to practice" : "Completed and verified") : run.status === "paused" ? `Paused at step ${run.currentStep + 1}` : `${progress}% complete`}</span><span>{item.steps.length} steps</span></div><Progress value={progress} className="h-1.5" /></div>}
              <div className="mt-4 flex flex-wrap gap-2">
                {run && (run.status === "paused" || (run.status === "active" && (activeRun?.id !== run.id || item.role !== user?.role))) && <Button size="sm" onClick={() => void resumeMission(run)} disabled={busy}><Play className="mr-1.5 h-4 w-4" />Resume</Button>}
                {run && (run.status === "completed" || run.status === "dismissed") && <Button size="sm" onClick={() => void restartMission(run)} disabled={busy}><RotateCcw className="mr-1.5 h-4 w-4" />Start again</Button>}
                {(!run || (run.status === "active" && activeRun?.id === run.id && item.role === user?.role)) && <>
                  <Button size="sm" onClick={() => void startMission(item, true)} disabled={busy}><Volume2 className="mr-1.5 h-4 w-4" />Start with Voice</Button>
                  <Button variant="outline" size="sm" onClick={() => void startMission(item, false)} disabled={busy}><VolumeX className="mr-1.5 h-4 w-4" />Start Silently</Button>
                </>}
              </div>
            </article>;
          })}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
          <p className="max-w-2xl text-xs leading-5 text-muted-foreground">{status?.practice.enabled ? "Use fictional records only. This workspace captures messages locally and has accounting and calendar integrations disabled." : "Interactive exercises run in a separate practice workspace."}</p>
          {status?.practice.enabled && isActualOwner && !user?.previewRole && <Button variant="ghost" size="sm" onClick={() => void resetTraining()} disabled={busy}><RotateCcw className="mr-1.5 h-4 w-4" />Reset my training</Button>}
        </div>
      </DialogContent>
    </Dialog>

    {!activeStep && currentGuide && <div className="fixed bottom-4 left-4 z-30 lg:left-[17rem]">
      <Button type="button" variant="outline" className="rounded-full bg-background/95 shadow-lg backdrop-blur" onClick={openPageGuide} aria-label={`Open ${currentGuide.name} page guide`}>
        <HelpCircle className="mr-2 h-4 w-4 text-primary" />Page Guide
      </Button>
    </div>}
    {overlay}
  </>;
}
