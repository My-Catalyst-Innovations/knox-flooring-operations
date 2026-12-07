import { useRef, useState } from "react";

/** Keep the exact body and key until a possibly committed save is confirmed. */
export function useCreationAttempt<T extends object>() {
  const attempt = useRef<{ payload: T & { requestKey: string }; uncertain: boolean } | null>(null);
  const busy = useRef(false);
  const [locked, setLocked] = useState(false);
  const reset = () => { attempt.current = null; setLocked(false); };
  const execute = async (build: () => T, save: (payload: T & { requestKey: string }) => Promise<unknown>) => {
    if (busy.current) return false;
    busy.current = true;
    try {
      attempt.current ??= { payload: { ...structuredClone(build()), requestKey: crypto.randomUUID() }, uncertain: false };
      await save(attempt.current.payload);
      reset();
      return true;
    } catch (error) {
      const status = (error as { status?: number })?.status;
      // A first validation/auth rejection cannot have committed. Once an earlier
      // response was lost, later errors cannot establish that it never saved.
      if (!attempt.current?.uncertain && [400, 401, 403, 404, 422].includes(status ?? 0)) reset();
      else if (attempt.current) { attempt.current.uncertain = true; setLocked(true); }
      throw error;
    } finally { busy.current = false; }
  };
  const errorMessage = (error: unknown) => `${error instanceof Error ? error.message : "The save could not be confirmed."}${attempt.current?.uncertain ? " Retry this same save to confirm the result safely. The original details are retained to prevent a duplicate." : " Your details are still here; correct them and retry."}`;
  return { execute, locked, busy, reset, errorMessage, hasPending: () => Boolean(attempt.current) };
}
