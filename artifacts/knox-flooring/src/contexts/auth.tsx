import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { setCsrfToken } from "@workspace/api-client-react";

export type AppRole = "owner" | "sales" | "operations" | "installer";
type User = { id: string; email: string; name: string; role: AppRole; actualRole?: AppRole; previewRole?: AppRole | null; workspaceScope?: string };
type AuthContextValue = { user: User | null; loading: boolean; refreshSession(): Promise<void>; login(email: string, password: string): Promise<void>; enterDemo(): Promise<void>; logout(): Promise<void>; switchPersona(role: Exclude<AppRole, "owner"> | null): Promise<void>; forgot(email: string): Promise<string>; reset(token: string, password: string): Promise<void>; acceptInvitation(token: string, password: string): Promise<void>; changePassword(currentPassword: string, newPassword: string): Promise<void> };
const AuthContext = createContext<AuthContextValue | null>(null);

async function request(path: string, init?: RequestInit) {
  const response = await fetch(`/api${path}`, { credentials: "include", ...init, headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) } });
  const body = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.error ?? "Request failed"); return body;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const identity = useRef<string | null>(null);
  const [user, setUser] = useState<User | null>(null); const [loading, setLoading] = useState(true); const [csrf, setCsrf] = useState<string | null>(null);
  const accept = (body: any) => {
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
  };
  useEffect(() => { request("/auth/session").then(accept).catch(() => accept({ user: null })).finally(() => setLoading(false)); }, []);
  const value = useMemo<AuthContextValue>(() => ({ user, loading,
    refreshSession: async () => { accept(await request("/auth/session")); },
    login: async (email, password) => { const body = await request("/auth/login", { method: "POST", body: JSON.stringify({ email, password }) }); accept(body); },
    enterDemo: async () => { const body = await request("/auth/demo", { method: "POST" }); accept(body); },
    logout: async () => { await request("/auth/logout", { method: "POST", headers: csrf ? { "x-csrf-token": csrf } : {} }); accept({ user: null }); },
    switchPersona: async (role) => { const body = await request("/auth/persona", { method: "POST", headers: csrf ? { "x-csrf-token": csrf } : {}, body: JSON.stringify({ role }) }); accept(body); },
    forgot: async (email) => (await request("/auth/password/forgot", { method: "POST", body: JSON.stringify({ email }) })).message,
    reset: async (token, password) => { await request("/auth/password/reset", { method: "POST", body: JSON.stringify({ token, password }) }); },
    acceptInvitation: async (token, password) => { await request("/auth/staff/accept", { method: "POST", body: JSON.stringify({ token, password }) }); },
    changePassword: async (currentPassword, newPassword) => { await request("/auth/password/change", { method: "POST", headers: csrf ? { "x-csrf-token": csrf } : {}, body: JSON.stringify({ currentPassword, newPassword }) }); },
  }), [user, loading, csrf]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
export function useAuth() { const value = useContext(AuthContext); if (!value) throw new Error("AuthProvider missing"); return value; }
