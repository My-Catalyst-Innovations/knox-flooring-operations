import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
import { customFetch, sessionFetch } from "@workspace/api-client-react";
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

function latestRun(runs: TrainingRun[], missionKey: string) {
  return runs.find((run) => run.missionKey === missionKey);
}

function progressFor(run: TrainingRun | undefined, steps: number) {
  if (!run) return 0;
  if (run.status === "completed") return 100;
  return Math.round((run.currentStep / Math.max(steps, 1)) * 100);
}

function completedTrainingLabel(mission: MissionDefinition, run: TrainingRun) {
  if (run.checkpoints.some(checkpoint => checkpoint.endsWith(":skipped"))) return "Finished with skipped steps — restart to practice";
  const actions = mission.steps.filter(step => step.kind === "action");
  if (!actions.length) return "Walkthrough finished";
  // Informational checkpoints use the same API, but only an action's persisted
  // checkpoint represents validation of a saved practice record.
  const verified = actions.filter(step => run.checkpoints.includes(step.id)).length;
  if (!verified) return "Walkthrough finished · Saved practice actions still need verification";
  if (verified < actions.length) return `Walkthrough finished · ${verified} of ${actions.length} saved actions verified`;
  return `Walkthrough finished · ${verified} saved ${verified === 1 ? "action" : "actions"} verified`;
}

function pageMatches(pathname: string, route: string) {
  const path = pathname.split(/[?#]/, 1)[0];
  if (route === "/") return path === "/";
  const segments = path.split("/").filter(Boolean);
  const pattern = route.split("/").filter(Boolean);
  return segments.length >= pattern.length && pattern.every((segment, index) => segment.startsWith(":") || segment === segments[index]);
}

function visibleTrainingTarget(targetId: string) {
  // Responsive layouts may render a hidden desktop link and a visible page
  // anchor for the same lesson. DOM presence alone does not make a target usable.
  return Array.from(document.querySelectorAll<HTMLElement>(`[data-training-id="${CSS.escape(targetId)}"]`)).find((element) => {
    const rect = element.getBoundingClientRect();
    const style = window.getComputedStyle(element);
    return element.getClientRects().length > 0 && rect.width > 0 && rect.height > 0
      && style.visibility !== "hidden" && style.visibility !== "collapse" && style.display !== "none";
  }) ?? null;
}

function canRestoreTrainingFocus(element: HTMLElement | null): element is HTMLElement {
  if (!element?.isConnected || element === document.body || element.matches(":disabled") || !element.getClientRects().length) return false;
  const style = window.getComputedStyle(element);
  return style.display !== "none" && style.visibility !== "hidden" && style.visibility !== "collapse";
}

function persistentTrainingLauncher() {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-training-launcher]")).find(canRestoreTrainingFocus) ?? null;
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
  const [targetRetry, setTargetRetry] = useState(0);
  const [businessDialogOpen, setBusinessDialogOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [voiceEnabled, setVoiceEnabled] = useState(false);
  const [audioState, setAudioState] = useState<"idle" | "loading" | "playing" | "blocked" | "unavailable">("idle");
  const [activeNarrationProvider, setActiveNarrationProvider] = useState<string | null>(null);
  const [activeNarrationVoice, setActiveNarrationVoice] = useState<string | null>(null);
  const [narrationFallbackReason, setNarrationFallbackReason] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  const audioRequestRef = useRef<AbortController | null>(null);
  const audioRequestVersionRef = useRef(0);
  const lastFocusRef = useRef<HTMLElement | null>(null);
  const pageGuideTriggerRef = useRef<HTMLButtonElement | null>(null);
  const guideReturnRef = useRef<{ key: string; route: string; left: number; top: number } | null>(null);
  const trainingPanelRef = useRef<HTMLElement | null>(null);
  const currentRoleRef = useRef(user?.role);
  currentRoleRef.current = user?.role;
  const isActualOwner = user?.actualRole === "owner" || (!user?.actualRole && user?.role === "owner");

  const refresh = useCallback(async () => {
    const next = await api<TrainingStatus>(currentRoleRef.current === "installer" ? "/demo/training/status" : "/demo/status");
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
    return [...status.pageGuides].sort((a, b) => b.route.length - a.route.length).find((guide) => user?.role && guide.role.includes(user.role) && pageMatches(location, guide.route)) ?? null;
  }, [status, location, user?.role]);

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
    setNarrationFallbackReason(null);
    setAudioState("idle");
  }, []);

  // Restore the remounted launcher and undo the spotlight's scroll before painting.
  // A navigation or a role change must not restore the old page's position.
  useLayoutEffect(() => {
    const previous = guideReturnRef.current;
    if (activeGuide || !previous) return;
    guideReturnRef.current = null;
    if (activeRun) return;
    pageGuideTriggerRef.current?.focus({ preventScroll: true });
    const samePage = previous.route === location && previous.key === currentGuide?.key;
    if (samePage && (window.scrollX !== previous.left || window.scrollY !== previous.top)) {
      window.scrollTo({ left: previous.left, top: previous.top, behavior: "instant" });
    }
  }, [activeGuide, activeRun, currentGuide?.key, location]);

  useEffect(() => {
    if (activeGuide && (currentGuide?.key !== activeGuide.key || !pageMatches(location, activeGuide.route))) {
      setActiveGuide(null);
      stopAudio();
    }
  }, [location, currentGuide?.key, activeGuide, stopAudio]);

  const playAudio = useCallback(async (step: TrainingStep) => {
    stopAudio();
    const request = new AbortController();
    audioRequestRef.current = request;
    const requestVersion = audioRequestVersionRef.current;
    const isCurrent = () => !request.signal.aborted && requestVersion === audioRequestVersionRef.current;
    setAudioState("loading");
    try {
      const response = await sessionFetch(`/api/demo/audio/${encodeURIComponent(step.id)}`, { credentials: "include", cache: "no-store", signal: request.signal });
      if (!isCurrent()) return;
      if (!response.ok) throw new Error("Narration unavailable");
      const blob = await response.blob();
      if (!isCurrent()) return;
      setActiveNarrationProvider(response.headers.get("X-Narration-Provider"));
      setActiveNarrationVoice(response.headers.get("X-Narration-Voice"));
      setNarrationFallbackReason(response.headers.get("X-Narration-Fallback-Reason"));
      const objectUrl = URL.createObjectURL(blob);
      audioUrlRef.current = objectUrl;
      const audio = new Audio(objectUrl);
      audioRef.current = audio;
      audio.onended = () => { if (isCurrent()) setAudioState("idle"); };
      audio.onerror = () => { if (isCurrent()) setAudioState("unavailable"); };
      try {
        await audio.play();
        if (isCurrent()) setAudioState("playing");
      } catch {
        if (isCurrent()) setAudioState("blocked");
      }
    } catch {
      if (isCurrent()) setAudioState("unavailable");
    }
  }, [stopAudio]);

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
    if (trainingPanelRef.current && !businessDialogOpen) {
      trainingPanelRef.current.scrollTop = 0;
      trainingPanelRef.current.focus({ preventScroll: true });
    }
  }, [activeStep?.id, businessDialogOpen]);

  useEffect(() => {
    if (!voiceEnabled || !mission || !activeRun || mission.role !== user?.role) return;
    const next = mission.steps[activeRun.currentStep + 1];
    if (!next) return;
    const request = new AbortController();
    void sessionFetch(`/api/demo/audio/${encodeURIComponent(next.id)}`, { credentials: "include", cache: "no-store", signal: request.signal }).catch(() => undefined);
    return () => request.abort();
  }, [voiceEnabled, mission?.key, activeRun?.currentStep, user?.role]);

  useEffect(() => {
    if (!activeStep) { setTargetRect(null); setTargetMissing(false); return; }
    let target: HTMLElement | null = null;
    let disposed = false;
    let missing = false;
    let missingTimer: number | undefined;
    let retryTimer: number | undefined;
    let scrollTimer: number | undefined;
    setTargetRect(null);
    setTargetMissing(false);
    const update = () => {
      if (disposed || typeof document === "undefined") return;
      const visibleTarget = visibleTrainingTarget(activeStep.target);
      if (visibleTarget) {
        const changedTarget = target !== visibleTarget;
        target = visibleTarget;
        const next = target.getBoundingClientRect();
        setTargetRect((previous) => previous && previous.left === next.left && previous.top === next.top && previous.width === next.width && previous.height === next.height ? previous : next);
        setTargetMissing(false);
        missing = false;
        window.clearTimeout(missingTimer);
        missingTimer = undefined;
        window.clearTimeout(retryTimer);
        retryTimer = undefined;
        if (changedTarget) {
          const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
          target.scrollIntoView({ block: window.innerWidth < 640 ? "start" : "center", inline: "center", behavior: reducedMotion ? "auto" : "smooth" });
          window.clearTimeout(scrollTimer);
          scrollTimer = window.setTimeout(update, reducedMotion ? 0 : 350);
        }
      } else {
        target = null;
        setTargetRect(null);
        // Start a fresh recovery window when a previously visible target is
        // removed or hidden, not only when the lesson first mounts.
        if (!missing && missingTimer === undefined) missingTimer = window.setTimeout(() => {
          missingTimer = undefined;
          missing = true;
          setTargetMissing(true);
        }, 8000);
        if (retryTimer === undefined) retryTimer = window.setTimeout(() => {
          retryTimer = undefined;
          update();
        }, 250);
      }
    };
    const observer = new MutationObserver(update);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true });
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    update();
    return () => {
      disposed = true;
      observer.disconnect();
      window.clearTimeout(missingTimer);
      window.clearTimeout(retryTimer);
      window.clearTimeout(scrollTimer);
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [activeStep?.id, location, targetRetry]);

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

  const adoptRun = (run: TrainingRun) => {
    setActiveRun(run);
    setVoiceEnabled(run.voiceEnabled);
    if (!run.voiceEnabled) stopAudio();
  };

  const startMission = async (item: MissionDefinition, withVoice: boolean) => {
    if (!status?.practice.enabled) return;
    setBusy(true); setError("");
    try {
      if (isActualOwner && item.role !== user?.role) await switchPersona(item.role === "owner" ? null : item.role);
      const run = await api<TrainingRun>(`/demo/missions/${item.key}/start`, { method: "POST", body: JSON.stringify({ voiceEnabled: withVoice }) });
      adoptRun(run);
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
      adoptRun(resumed); setCenterOpen(false);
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
      adoptRun(restarted); setActiveGuide(null); setCenterOpen(false);
    } catch (nextError) { setError(errorText(nextError)); }
    finally { setBusy(false); }
  };

  const pauseMission = async () => {
    if (activeGuide) { setActiveGuide(null); stopAudio(); return; }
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
    if (activeGuide) { setActiveGuide(null); stopAudio(); return; }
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
      adoptRun(updated);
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
    guideReturnRef.current = { key: currentGuide.key, route: location, left: window.scrollX, top: window.scrollY };
    setActiveGuide(currentGuide);
  };

  const retryTarget = () => {
    // Reuse discovery, including visibility checks and the missing timeout.
    setTargetRetry((attempt) => attempt + 1);
  };

  const resetTraining = async () => {
    if (!window.confirm("Reset only your mission progress and training preferences? Voice will be off and the training invitation will return. Other users and all saved practice and business records will stay unchanged.")) return;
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
  const unresolvedTargetMissing = targetMissing && activeStep?.kind !== "action" && !activeGuide;
  const configuredNarrationProvider = status?.narration.provider;
  const narrationProvider = activeNarrationProvider ?? (configuredNarrationProvider === "OpenAI fallback" ? "OpenAI" : configuredNarrationProvider);
  const narrationVoice = activeNarrationVoice ?? status?.narration.voice;
  const narrationLabel = narrationProvider === "ElevenLabs"
    ? `ElevenLabs · ${narrationVoice || "warm teaching voice"}`
    : narrationProvider === "OpenAI"
      ? "OpenAI backup narrator"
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
      aria-modal="false"
      tabIndex={-1}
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
        {!activeGuide && targetMissing && <div role="status" className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950 dark:bg-amber-950/30 dark:text-amber-100">
          The page may have changed, the control may be hidden for this role, or the page is still loading. Training will never trap you here.
        </div>}
        <>
          <p id="training-step-caption" className="text-sm leading-6 text-foreground">{activeStep.explanation}</p>
          <div className="rounded-xl border border-sky-200 bg-sky-50 p-3 dark:border-sky-900 dark:bg-sky-950/30">
            <p className="text-xs font-semibold uppercase tracking-wide text-sky-700 dark:text-sky-300">What to do</p>
            <p className="mt-1 text-sm leading-5 text-sky-950 dark:text-sky-100">{activeStep.instruction}</p>
          </div>
          {activeStep.kind === "action" && <div className="space-y-1 rounded-lg bg-muted px-3 py-2 text-xs text-muted-foreground">
            {activeRun?.practiceCustomerName && <p>Practice customer <strong className="select-all text-foreground">{activeRun.practiceCustomerName}</strong></p>}
            <p>Verification checks the saved practice record.</p>
          </div>}
        </>
        {activeGuide && targetMissing && <p role="status" className="text-xs text-amber-700 dark:text-amber-300">The page highlight is unavailable. You can still read this guide, retry the highlight, or close it to continue.</p>}
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => void toggleVoice()} aria-label={voiceEnabled ? "Mute narration" : "Turn on narration"}>
            {voiceEnabled ? <Volume2 className="mr-1.5 h-4 w-4" /> : <VolumeX className="mr-1.5 h-4 w-4" />}{voiceEnabled ? "Voice on" : "Voice off"}
          </Button>
          {voiceEnabled && <Button variant="ghost" size="sm" onClick={() => void playAudio(activeStep)} disabled={audioState === "loading"}>
            {audioState === "loading" ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <Play className="mr-1.5 h-4 w-4" />}Replay
          </Button>}
          <span className="text-[11px] text-muted-foreground">{narrationLabel} · captions always shown</span>
        </div>
        {audioState === "blocked" && <p className="text-xs text-amber-700 dark:text-amber-300">Your browser blocked autoplay. Select Replay to hear this step.</p>}
        {audioState === "unavailable" && <p className="text-xs text-amber-700 dark:text-amber-300">Narration is temporarily unavailable. Continue with the visible captions or try Replay.</p>}
        {voiceEnabled && narrationFallbackReason && narrationProvider === "OpenAI" && <p role="status" className="text-xs text-amber-700 dark:text-amber-300">{narrationFallbackReason}</p>}
        {error && <p role="alert" className="rounded-lg bg-destructive/10 p-2 text-sm text-destructive">{error}</p>}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
          <div className="flex gap-1">
            {mission && <Button variant="ghost" size="sm" onClick={() => void goBack()} disabled={busy || !activeRun?.currentStep}><ArrowLeft className="mr-1 h-3.5 w-3.5" />Back</Button>}
            {mission && <Button variant="ghost" size="sm" onClick={() => void pauseMission()} disabled={busy}><Pause className="mr-1 h-3.5 w-3.5" />Pause</Button>}
            {mission && <Button variant="ghost" size="sm" onClick={() => void restartMission()} disabled={busy}><RotateCcw className="mr-1 h-3.5 w-3.5" />Restart</Button>}
          </div>
          <div className="flex gap-1">
            {targetMissing && <Button variant="outline" size="sm" onClick={retryTarget}>Retry</Button>}
            {mission && <Button variant="ghost" size="sm" onClick={() => void verifyStep(true)} disabled={busy}><SkipForward className="mr-1 h-3.5 w-3.5" />Skip</Button>}
            <Button size="sm" onClick={() => void verifyStep(unresolvedTargetMissing)} disabled={busy}>
              {busy && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}{activeGuide ? "Close guide" : unresolvedTargetMissing ? "Skip safely" : activeRun && mission && activeRun.currentStep === mission.steps.length - 1 ? activeStep.kind === "action" ? "Verify & complete" : "Complete mission" : activeStep.kind === "action" ? "Verify & continue" : "Next"}<ChevronRight className="ml-1 h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
        <p className="text-[11px] text-muted-foreground">{activeGuide ? "Keyboard: Esc closes the guide and returns to Page Guide" : "Keyboard: Esc pauses · Alt + Left goes back"}</p>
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

    <Dialog open={centerOpen} onOpenChange={setCenterOpen}>
      <DialogContent className="max-h-[88vh] max-w-4xl overflow-y-auto" onCloseAutoFocus={(event) => {
        // The first-use Explore button unmounts with its invitation. Restore to
        // the current visible launcher when that opener no longer exists.
        const target = canRestoreTrainingFocus(lastFocusRef.current) ? lastFocusRef.current : persistentTrainingLauncher();
        if (target) { event.preventDefault(); target.focus(); }
      }}>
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
              {run && <div className="mt-3"><div className="mb-1 flex justify-between gap-3 text-xs text-muted-foreground"><span>{run.status === "completed" ? completedTrainingLabel(item, run) : run.status === "paused" ? `Paused at step ${run.currentStep + 1}` : `${progress}% complete`}</span><span className="shrink-0">{item.steps.length} steps</span></div><Progress value={progress} className="h-1.5" /></div>}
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
      <Button ref={pageGuideTriggerRef} type="button" variant="outline" className="rounded-full bg-background/95 shadow-lg backdrop-blur" onClick={openPageGuide} aria-label={`Open ${currentGuide.name} page guide`}>
        <HelpCircle className="mr-2 h-4 w-4 text-primary" />Page Guide
      </Button>
    </div>}
    {overlay}
  </>;
}
