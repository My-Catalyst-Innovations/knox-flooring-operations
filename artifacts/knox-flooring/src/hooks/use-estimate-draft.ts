import { useCallback, useEffect, useRef, useState } from "react";
import { useAuth } from "@/contexts/auth";
import { operation, type EstimateDraft } from "@/lib/operations";
import type { EstimateInput } from "@workspace/domain";

type SaveState = "Saved" | "Saving" | "Unsaved changes" | "Offline changes" | "Save failed" | "Conflict";
export function useEstimateDraft(requestedId: string | null, initial: EstimateInput, ready: boolean, creationKey?: string | null, initialize?: (initial: EstimateInput) => Promise<EstimateInput>) {
  const { user } = useAuth();
  const [inputs, setInputs] = useState(initial);
  const [draft, setDraft] = useState<EstimateDraft | null>(null);
  const [status, setStatus] = useState<SaveState>("Saved");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [initializationError, setInitializationError] = useState("");
  const [copyNotice, setCopyNotice] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const opening = useRef(true);
  const [loadedBuffer, setLoadedBuffer] = useState<string | null>(null);
  const [discarding, setDiscarding] = useState(false);
  const discardPending = useRef(false);
  const discarded = useRef(false);
  const inputsRef = useRef(inputs);
  const recordRef = useRef<EstimateDraft | null>(null);
  const dirty = useRef(false);
  const conflict = useRef(false);
  const generation = useRef(0);
  const saveInFlight = useRef<Promise<EstimateDraft> | null>(null);
  const clientId = useRef<string>(crypto.randomUUID());
  const bufferKey = user ? `catalyst:estimate:${user.id}:${requestedId ?? (creationKey ? `new:${creationKey}` : "new")}` : null;
  const update = useCallback((next: EstimateInput | ((old: EstimateInput) => EstimateInput)) => {
    if (opening.current || discardPending.current || discarded.current) return;
    const value = typeof next === "function" ? next(inputsRef.current) : next;
    inputsRef.current = value; dirty.current = true;
    setInputs(value); if (!conflict.current) { setStatus("Unsaved changes"); setError(""); }
  }, []);

  useEffect(() => {
    if (!ready || !user) return;
    const run = ++generation.current;
    discardPending.current = false; discarded.current = false; setDiscarding(false);
    opening.current = true; setLoading(true); setError(""); setInitializationError(""); setCopyNotice(""); dirty.current = false; conflict.current = false;
    recordRef.current = null; setDraft(null);
    let preparingInitial = false;
    const load = async () => {
      let pending: { inputs: EstimateInput; revision?: number; id?: string } | null = null;
      try { pending = bufferKey ? JSON.parse(localStorage.getItem(bufferKey) || "null") : null; } catch { /* A corrupt buffer must not replace saved work. */ }
      if (pending && (!pending.inputs || !Array.isArray(pending.inputs.rooms) || !Array.isArray(pending.inputs.lines) || !Array.isArray(pending.inputs.allowances))) pending = null;
      const recoverId = requestedId ?? (pending?.revision ? pending.id : null);
      const saved = recoverId ? await operation<EstimateDraft>(`/estimate-drafts/${recoverId}`) : null;
      if (run !== generation.current) return;
      preparingInitial = !pending && !saved && Boolean(initialize);
      const value = pending?.inputs ?? saved?.inputs ?? (initialize ? await initialize(initial) : initial);
      if (run !== generation.current) return;
      recordRef.current = saved; setDraft(saved);
      clientId.current = saved?.id ?? pending?.id ?? crypto.randomUUID();
      inputsRef.current = value; setInputs(value);
      dirty.current = Boolean(pending);
      if (pending && saved && pending.revision !== saved.revision) {
        conflict.current = true;
        setStatus("Conflict"); setError("A newer saved version exists. Your recovered edits are shown. Reload it or save these edits as a separate draft.");
      } else setStatus(pending ? "Unsaved changes" : "Saved");
    };
    void load().catch(e => { if (run === generation.current) { conflict.current = true; const message = e instanceof Error ? e.message : "Unable to load estimate"; setError(message); if (preparingInitial) setInitializationError(message); setStatus("Conflict"); } }).finally(() => { if (run === generation.current) { opening.current = false; setLoadedBuffer(bufferKey); setLoading(false); } });
    return () => { generation.current++; };
    // Initial settings are intentionally captured only when opening a draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestedId, ready, user?.id, bufferKey, loadAttempt]);

  const persist = useCallback(async (): Promise<EstimateDraft> => {
    if (opening.current) throw new Error("Wait for the estimate and its source measurement to finish opening.");
    if (discardPending.current || discarded.current) throw new Error("This estimate is being discarded. Start a new estimate to save new work.");
    if (saveInFlight.current) { await saveInFlight.current; if (!discardPending.current && !discarded.current && !dirty.current && recordRef.current) return recordRef.current; }
    if (discardPending.current || discarded.current) throw new Error("This estimate is being discarded.");
    if (!user || !bufferKey) throw new Error("Sign in to save your estimate.");
    if (conflict.current) throw new Error("Resolve the draft conflict before saving.");
    if (!dirty.current && recordRef.current) return recordRef.current;
    const submitted = inputsRef.current;
    const run = generation.current;
    const record = recordRef.current;
    try { localStorage.setItem(bufferKey, JSON.stringify({ inputs: submitted, revision: record?.revision, id: clientId.current })); } catch { /* Server saving remains available when browser storage is full. */ }
    setStatus("Saving");
    const promise = operation<EstimateDraft>(record ? `/estimate-drafts/${record.id}` : "/estimate-drafts", record ? "PATCH" : "POST", { id: clientId.current, revision: record?.revision, inputs: submitted, title: submitted.customerName ? `${submitted.customerName} · ${submitted.flooringType}` : "Untitled estimate" });
    saveInFlight.current = promise;
    try {
      const result = await promise;
      if (run === generation.current) {
        recordRef.current = result; setDraft(result); setError("");
        const unchanged = inputsRef.current === submitted;
        dirty.current = !unchanged;
        setStatus(unchanged ? "Saved" : "Unsaved changes");
        try {
          if (unchanged) localStorage.removeItem(bufferKey);
          else localStorage.setItem(bufferKey, JSON.stringify({ inputs: inputsRef.current, revision: result.revision, id: result.id }));
        } catch { /* A successful server save remains successful when local storage is unavailable. */ }
      }
      return result;
    } catch (e) {
      if (run === generation.current) {
        const message = e instanceof Error ? e.message : "Saving failed. Your changes are preserved on this device.";
        setError(message);
        conflict.current = /conflict|revision|changed|409/i.test(message);
        setStatus(conflict.current ? "Conflict" : navigator.onLine ? "Save failed" : "Offline changes");
      }
      throw e;
    } finally { if (saveInFlight.current === promise) saveInFlight.current = null; }
  }, [user, bufferKey, status]);

  useEffect(() => {
    if (loading || discarding || discarded.current || !dirty.current || status === "Conflict" || draft?.state === "Converted") return;
    try { if (bufferKey) localStorage.setItem(bufferKey, JSON.stringify({ inputs, revision: recordRef.current?.revision, id: clientId.current })); } catch { /* Keep server autosave working. */ }
    const timer = setTimeout(() => { void persist().catch(() => {}); }, 900);
    return () => clearTimeout(timer);
  }, [inputs, loading, discarding, status === "Conflict", bufferKey, draft?.state]);
  useEffect(() => {
    const reconnect = () => { if (dirty.current && status !== "Conflict") void persist().catch(() => {}); };
    const beforeUnload = (event: BeforeUnloadEvent) => { if (dirty.current) { event.preventDefault(); event.returnValue = ""; } };
    window.addEventListener("online", reconnect); window.addEventListener("beforeunload", beforeUnload);
    return () => { window.removeEventListener("online", reconnect); window.removeEventListener("beforeunload", beforeUnload); };
  }, [persist, status]);
  const reloadSaved = async () => {
    if (discardPending.current || discarded.current) return;
    const result = await operation<EstimateDraft>(`/estimate-drafts/${recordRef.current?.id ?? clientId.current}`);
    recordRef.current = result; setDraft(result); inputsRef.current = result.inputs; setInputs(result.inputs); dirty.current = false;
    try { if (bufferKey) localStorage.removeItem(bufferKey); } catch { /* Server state is still current. */ } conflict.current = false; setStatus("Saved"); setError("");
  };
  const saveCopy = () => {
    if (discardPending.current || discarded.current) return;
    const { measurementSource, ...independentInputs } = inputsRef.current;
    if (measurementSource) setCopyNotice("This independent copy keeps your rooms, pricing and lead/customer/location. Its measurement source link has been removed; the original saved estimate remains unchanged.");
    recordRef.current = null; setDraft(null); clientId.current = crypto.randomUUID();
    dirty.current = true; conflict.current = false; setStatus("Unsaved changes"); setError(""); inputsRef.current = independentInputs; setInputs(inputsRef.current);
  };
  const discard = async () => {
    if (discardPending.current) return false;
    if (discarded.current) return true;
    if (!user || !bufferKey || loading) throw new Error("Wait for the draft to finish opening before discarding it.");
    if (recordRef.current?.state === "Converted") throw new Error("Converted estimates cannot be discarded.");
    const run = generation.current;
    discardPending.current = true; setDiscarding(true); setError("");
    try {
      // Let an already-started save settle; no timer/reconnect may start another.
      try { await saveInFlight.current; } catch { /* Unknown outcome must not invent a revision. */ }
      if (run !== generation.current) throw new Error("The open estimate changed. Review it before discarding.");
      const record = recordRef.current;
      await operation(`/estimate-drafts/${record?.id ?? clientId.current}`, "DELETE", { revision: record?.revision ?? null });
      discarded.current = true; dirty.current = false; conflict.current = false;
      recordRef.current = null; setDraft(null); setStatus("Saved"); setError("");
      try { localStorage.removeItem(bufferKey); if (record) localStorage.removeItem(`catalyst:estimate:${user.id}:${record.id}`); } catch { /* No server record remains. */ }
      return true;
    } catch (e) {
      conflict.current = true; setStatus("Conflict");
      setError(e instanceof Error ? e.message : "The discard could not be confirmed. Your draft is retained until this succeeds.");
      throw e;
    } finally { discardPending.current = false; setDiscarding(false); }
  };
  return { inputs, update, draft, status, error, initializationError, copyNotice, retryInitialization: () => setLoadAttempt(value => value + 1), loading: loading || loadedBuffer !== bufferKey, persist, reloadSaved, saveCopy, discard, discarding };
}

