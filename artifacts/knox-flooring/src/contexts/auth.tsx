import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { beginSessionTransition, sessionFetch, setCsrfToken, subscribeSessionExpired } from "@workspace/api-client-react";

export type AppRole = "owner" | "sales" | "operations" | "installer";
type User = { id: string; email: string; name: string; role: AppRole; actualRole?: AppRole; previewRole?: AppRole | null; workspaceScope?: string };
type AuthContextValue = { user: User | null; loading: boolean; refreshSession(): Promise<void>; login(email: string, password: string): Promise<void>; enterDemo(): Promise<void>; logout(): Promise<void>; switchPersona(role: Exclude<AppRole, "owner"> | null): Promise<void>; forgot(email: string): Promise<string>; reset(token: string, password: string): Promise<void>; acceptInvitation(token: string, password: string): Promise<void>; changePassword(currentPassword: string, newPassword: string): Promise<void> };
const AuthContext = createContext<AuthContextValue | null>(null);
export const SESSION_CHECK_STORAGE_KEY = "catalyst.workspace-session-check.v1";

class AuthRequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

function notifyOtherTabs() {
  // Same-origin tabs share the session cookie. This is a recheck hint, never a
  // command to revoke a session, and carries no account/workspace identifiers.
  try { localStorage.setItem(SESSION_CHECK_STORAGE_KEY, crypto.randomUUID()); } catch { /* Browser storage may be disabled. Focus/Back and401 still revalidate. */ }
}

async function request(path: string, init?: RequestInit) {
  const response = await sessionFetch(`/api${path}`, { credentials: "include", cache: "no-store", ...init, headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) } });
  const body = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) throw new AuthRequestError(body?.error ?? "Request failed", response.status); return body;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const identity = useRef<string | null>(null);
  const authVersion = useRef(0);
  const alive = useRef(true);
  const pendingIdentityChanges = useRef(0);
  const [checking, setChecking] = useState(false);
  const checkDialog = useRef<HTMLDialogElement>(null);
  const [user, setUser] = useState<User | null>(null); const [loading, setLoading] = useState(true); const [csrf, setCsrf] = useState<string | null>(null);
  useLayoutEffect(() => {
    const dialog = checkDialog.current;
    if (!checking || !dialog) return;
    // A normal overlay would leave body-mounted React portals (including search
    // results) outside the hidden subtree. Native modality also inerts those.
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    dialog.focus();
    // Portal libraries listen for Escape on document capture. Intercept it at
    // the window while the native guard owns focus so an unsaved dialog cannot
    // close underneath it. Tab has no destination in this temporary status.
    const guardKeys = (event: KeyboardEvent) => {
      if (event.key !== "Escape" && event.key !== "Tab") return;
      event.preventDefault(); event.stopPropagation(); dialog.focus();
    };
    window.addEventListener("keydown", guardKeys, true);
    return () => window.removeEventListener("keydown", guardKeys, true);
  }, [checking]);
  const accept = useCallback((body: any) => {
    const nextUser = body.user ? { ...body.user, workspaceScope: body.workspaceScope || window.location.origin } : null;
    const nextIdentity = nextUser ? JSON.stringify([nextUser.workspaceScope, nextUser.id, nextUser.role]) : null;
    if (nextIdentity !== identity.current || !nextUser) {
      // Cancel and remove the previous identity's cached responses before its
      // replacement renders. Disabled queries otherwise retain old owner data.
      void queryClient.cancelQueries();
      queryClient.clear();
      identity.current = nextIdentity;
    }
    setUser(nextUser); setCsrf(body.csrfToken ?? null); setCsrfToken(body.csrfToken ?? null);
  }, [queryClient]);

  const checkSession = useCallback(async (gate = false) => {
    if (pendingIdentityChanges.current > 0) return;
    const version = ++authVersion.current;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    // Hide/disable a stale tab while checking without unmounting its forms.
    // Normal focus revalidation must not discard an unsaved draft.
    const focused = gate && document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (gate && identity.current !== null) setChecking(true);
    else if (gate) setLoading(true);
    try {
      const body = await request("/auth/session", { signal: controller.signal });
      if (alive.current && version === authVersion.current) accept(body);
    } catch (error) {
      if (alive.current && version === authVersion.current && error instanceof AuthRequestError && error.status === 401) accept({ user: null });
      throw error;
    } finally {
      clearTimeout(timeout);
      if (alive.current && version === authVersion.current) {
        setLoading(false); setChecking(false);
        if (identity.current !== null && focused?.isConnected) requestAnimationFrame(() => { if (focused.isConnected) focused.focus({ preventScroll: true }); });
      }
    }
  }, [accept]);

  useEffect(() => {
    alive.current = true;
    const unsubscribe = subscribeSessionExpired(() => {
      if (!alive.current) return;
      const hadSession = identity.current !== null;
      ++authVersion.current;
      accept({ user: null });
      setLoading(false); setChecking(false);
      if (hadSession) notifyOtherTabs();
    });
    const recheck = () => { if (identity.current !== null && pendingIdentityChanges.current === 0) void checkSession(true).catch(() => undefined); };
    const visible = () => { if (document.visibilityState === "visible") recheck(); };
    const storage = (event: StorageEvent) => { if (event.key === SESSION_CHECK_STORAGE_KEY && event.newValue) recheck(); };
    window.addEventListener("focus", recheck);
    window.addEventListener("pageshow", recheck);
    window.addEventListener("popstate", recheck);
    window.addEventListener("storage", storage);
    document.addEventListener("visibilitychange", visible);
    void checkSession(true).catch(() => undefined);
    return () => {
      alive.current = false; ++authVersion.current; unsubscribe();
      window.removeEventListener("focus", recheck);
      window.removeEventListener("pageshow", recheck);
      window.removeEventListener("popstate", recheck);
      window.removeEventListener("storage", storage);
      document.removeEventListener("visibilitychange", visible);
      setCsrfToken(null);
    };
  }, [accept, checkSession]);

  const replaceSession = useCallback(async (path: string, init: RequestInit) => {
    const version = ++authVersion.current;
    beginSessionTransition(); pendingIdentityChanges.current++;
    try {
      const body = await request(path, init);
      if (alive.current && version === authVersion.current) accept(body);
    } finally {
      pendingIdentityChanges.current--;
      if (alive.current && version === authVersion.current) { setLoading(false); setChecking(false); }
    }
  }, [accept]);

  const value = useMemo<AuthContextValue>(() => ({ user, loading,
    refreshSession: () => checkSession(),
    login: (email, password) => replaceSession("/auth/login", { method: "POST", body: JSON.stringify({ email, password }) }),
    enterDemo: () => replaceSession("/auth/demo", { method: "POST" }),
    logout: async () => {
      const version = ++authVersion.current;
      beginSessionTransition(); pendingIdentityChanges.current++;
      try { await request("/auth/logout", { method: "POST", headers: csrf ? { "x-csrf-token": csrf } : {} }); }
      catch (error) { if (!(error instanceof AuthRequestError && error.status === 401)) throw error; }
      finally { pendingIdentityChanges.current--; }
      if (alive.current && version === authVersion.current) { accept({ user: null }); setLoading(false); setChecking(false); notifyOtherTabs(); }
    },
    switchPersona: (role) => replaceSession("/auth/persona", { method: "POST", headers: csrf ? { "x-csrf-token": csrf } : {}, body: JSON.stringify({ role }) }),
    forgot: async (email) => (await request("/auth/password/forgot", { method: "POST", body: JSON.stringify({ email }) })).message,
    reset: async (token, password) => { await request("/auth/password/reset", { method: "POST", body: JSON.stringify({ token, password }) }); },
    acceptInvitation: async (token, password) => { await request("/auth/staff/accept", { method: "POST", body: JSON.stringify({ token, password }) }); },
    changePassword: async (currentPassword, newPassword) => { await request("/auth/password/change", { method: "POST", headers: csrf ? { "x-csrf-token": csrf } : {}, body: JSON.stringify({ currentPassword, newPassword }) }); },
  }), [user, loading, csrf, accept, checkSession, replaceSession]);
  return <AuthContext.Provider value={value}><div hidden={checking} inert={checking || undefined}>{children}</div>{checking && <dialog ref={checkDialog} tabIndex={-1} aria-label="Checking your session" onCancel={event => event.preventDefault()} onFocus={event => event.stopPropagation()} onPointerDown={event => event.stopPropagation()} onKeyDown={event => {
    // Do not let the underlying Radix portal treat this temporary guard as an
    // outside interaction, or dismiss its still-unsaved form on Escape.
    if (event.key === "Tab" || event.key === "Escape") { event.preventDefault(); event.stopPropagation(); event.currentTarget.focus(); }
  }} className="fixed inset-0 m-0 h-screen max-h-none w-screen max-w-none border-0 bg-background p-0 text-foreground"><div role="status" className="flex min-h-screen items-center justify-center">Checking your session…</div></dialog>}</AuthContext.Provider>;
}
export function useAuth() { const value = useContext(AuthContext); if (!value) throw new Error("AuthProvider missing"); return value; }
