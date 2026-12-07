import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect, useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { customFetch, sessionFetch, setCsrfToken, subscribeSessionExpired } from "@workspace/api-client-react";
import { AuthProvider, SESSION_CHECK_STORAGE_KEY, useAuth } from "./auth";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const expired = () => json({ error: "Authentication required" }, 401);
const session = (id = "owner") => ({ workspaceScope: "fictional-company", user: { id, email: `${id}@example.test`, name: id, role: "owner" }, csrfToken: `${id}-fictional-csrf` });
const subscriptions: (() => void)[] = [];
function listen(fn: () => void) { subscriptions.push(subscribeSessionExpired(fn)); }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }
afterEach(() => { cleanup(); subscriptions.splice(0).forEach(fn => fn()); setCsrfToken(null); vi.unstubAllGlobals(); localStorage.clear(); });

describe("workspace-only expired-session transport", () => {
  it("signals the exact protected auth rejection and preserves the original response/error", async () => {
    const listener = vi.fn(); listen(listener); setCsrfToken("current");
    vi.stubGlobal("fetch", vi.fn(async () => expired()));
    const response = await sessionFetch("/api/jobs");
    expect(await response.json()).toEqual({ error: "Authentication required" });
    expect(listener).toHaveBeenCalledTimes(1);
    await expect(customFetch("/api/leads")).rejects.toMatchObject({ status: 401 });
  });
  it.each([
    ["/api/auth/login", "Authentication required", 401],
    ["/api/auth/password/reset", "Authentication required", 401],
    ["/api/auth/staff/accept", "Authentication required", 401],
    ["/api/public/quote/private-link", "Authentication required", 401],
    ["/api/platform/account", "Authentication required", 401],
    ["https://provider.example.test/api/jobs", "Authentication required", 401],
    ["/api/microsoft-files/status", "Reconnect the Microsoft file account in Settings.", 401],
    ["/api/quickbooks/status", "QuickBooks authorization expired; reconnect required", 401],
    ["/api/jobs", "You do not have permission", 403],
  ])("does not end the workspace session for %s / %s", async (url, error, status) => {
    const listener = vi.fn(); listen(listener); vi.stubGlobal("fetch", vi.fn(async () => json({ error }, status as number)));
    await sessionFetch(url as string); expect(listener).not.toHaveBeenCalled();
  });
  it("ignores late401 from the previous login after a newer login changed CSRF", async () => {
    const pending = deferred<Response>(), listener = vi.fn(); listen(listener); setCsrfToken("old");
    vi.stubGlobal("fetch", vi.fn(() => pending.promise)); const request = sessionFetch("/api/jobs");
    setCsrfToken("new"); pending.resolve(expired()); await request;
    expect(listener).not.toHaveBeenCalled();
  });
  it("collapses simultaneous stale requests once the first rejection clears credentials", async () => {
    const pending = deferred<Response>(), listener = vi.fn(() => setCsrfToken(null)); listen(listener); setCsrfToken("active");
    vi.stubGlobal("fetch", vi.fn(() => pending.promise.then(response => response.clone())));
    const requests = [sessionFetch("/api/jobs"), sessionFetch("/api/leads")]; pending.resolve(expired()); await Promise.all(requests);
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let auth!: ReturnType<typeof useAuth>, mounts = 0;
  function Draft() {
    const [text, setText] = useState(""); useEffect(() => { mounts++; }, []);
    return <><input aria-label="Unsaved draft" value={text} onChange={event => setText(event.target.value)} /><p>Cached business payload</p></>;
  }
  function Probe() { auth = useAuth(); return <><p>{auth.loading ? "Loading" : auth.user?.id ?? "Signed out"}</p>{auth.user && <Draft />}</>; }
  render(<QueryClientProvider client={client}><AuthProvider><Probe /></AuthProvider></QueryClientProvider>);
  return { client, get auth() { return auth; }, get mounts() { return mounts; } };
}

describe("expired workspace UI and cache", () => {
  it("clears queries and hides notification/search data on a protected401", async () => {
    vi.stubGlobal("fetch", vi.fn(async input => String(input) === "/api/auth/session" ? json(session()) : expired()));
    const app = mount(); await screen.findByText("owner"); app.client.setQueryData(["private-leads"], ["previous lead"]);
    await act(async () => { await expect(customFetch("/api/jobs")).rejects.toMatchObject({ status: 401 }); });
    expect(screen.getByText("Signed out")).toBeVisible(); expect(screen.queryByText("Cached business payload")).not.toBeInTheDocument();
    expect(app.client.getQueryCache().getAll()).toHaveLength(0);
    const hint = localStorage.getItem(SESSION_CHECK_STORAGE_KEY)!;
    expect(hint).toMatch(/^[a-f0-9-]{36}$/); expect(hint).not.toContain("owner");
  });
  it.each(["focus", "pageshow", "popstate"])("revalidates %s while preserving valid-session draft state", async event => {
    const pending = deferred<Response>(); let reads = 0;
    vi.stubGlobal("fetch", vi.fn(() => ++reads === 1 ? Promise.resolve(json(session())) : pending.promise));
    const app = mount(); await screen.findByText("owner"); app.client.setQueryData(["private-leads"], ["still-authorized"]);
    fireEvent.change(screen.getByLabelText("Unsaved draft"), { target: { value: "Keep these measurements" } });
    act(() => window.dispatchEvent(new Event(event)));
    expect(screen.getByRole("status")).toHaveTextContent("Checking your session"); expect(screen.getByText("Cached business payload")).not.toBeVisible();
    await act(async () => pending.resolve(json(session())));
    await waitFor(() => expect(screen.queryByRole("status")).not.toBeInTheDocument());
    expect(screen.getByLabelText("Unsaved draft")).toHaveValue("Keep these measurements"); expect(app.mounts).toBe(1);
    expect(app.client.getQueryData(["private-leads"])).toEqual(["still-authorized"]);
  });
  it("clears a stale tab after Back even if its business queries were cached", async () => {
    let reads = 0; vi.stubGlobal("fetch", vi.fn(async () => ++reads === 1 ? json(session()) : expired()));
    const app = mount(); await screen.findByText("owner"); app.client.setQueryData(["private-leads"], ["cached"]);
    act(() => window.dispatchEvent(new PopStateEvent("popstate")));
    await screen.findByText("Signed out"); expect(screen.queryByText("Cached business payload")).not.toBeInTheDocument(); expect(app.client.getQueryCache().getAll()).toHaveLength(0);
  });
  it("cross-tab logout hints check the cookie and never call logout on an independent valid session", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL) => json(session())); vi.stubGlobal("fetch", fetcher);
    const app = mount(); await screen.findByText("owner"); app.client.setQueryData(["private-leads"], ["valid"]);
    act(() => window.dispatchEvent(new StorageEvent("storage", { key: SESSION_CHECK_STORAGE_KEY, newValue: "opaque-change-hint" })));
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2)); await waitFor(() => expect(screen.getByText("owner")).toBeVisible());
    expect(fetcher.mock.calls.every(([url]) => url === "/api/auth/session")).toBe(true);
    expect(app.client.getQueryData(["private-leads"])).toEqual(["valid"]);
  });
  it("clears another tab when its cookie was revoked, with no destructive logout call", async () => {
    let reads = 0; const fetcher = vi.fn(async (_input: RequestInfo | URL) => ++reads === 1 ? json(session()) : expired()); vi.stubGlobal("fetch", fetcher);
    const app = mount(); await screen.findByText("owner"); app.client.setQueryData(["private-leads"], ["cached"]);
    act(() => window.dispatchEvent(new StorageEvent("storage", { key: SESSION_CHECK_STORAGE_KEY, newValue: "change" })));
    await screen.findByText("Signed out"); expect(app.client.getQueryCache().getAll()).toHaveLength(0);
    expect(fetcher.mock.calls.every(([url]) => url === "/api/auth/session")).toBe(true);
  });
  it.each([200, 401])("does not let an old session check overwrite a new login (%s)", async status => {
    const initial = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn(input => String(input) === "/api/auth/session" ? initial.promise : Promise.resolve(json(session("new-owner")))));
    const app = mount(); await act(async () => app.auth.login("new@example.test", "fictional"));
    expect(screen.getByText("new-owner")).toBeVisible();
    await act(async () => initial.resolve(status === 401 ? expired() : json(session("old-owner"))));
    expect(screen.getByText("new-owner")).toBeVisible(); expect(screen.queryByText("Signed out")).not.toBeInTheDocument();
  });
  it("does not let an old logout completion clear or broadcast over a newer login", async () => {
    const logout = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn(input => String(input).endsWith("/logout") ? logout.promise : Promise.resolve(json(session(String(input).endsWith("/login") ? "new-owner" : "owner")))));
    const app = mount(); await screen.findByText("owner"); let pending!: Promise<void>;
    act(() => { pending = app.auth.logout(); }); await act(async () => app.auth.login("new@example.test", "fictional"));
    await act(async () => { logout.resolve(new Response(null, { status: 204 })); await pending; });
    expect(screen.getByText("new-owner")).toBeVisible(); expect(localStorage.getItem(SESSION_CHECK_STORAGE_KEY)).toBeNull();
  });
  it("an old401 arriving while a new login is still pending cannot cancel that login", async () => {
    const initial = deferred<Response>(), login = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn(input => String(input).endsWith("/login") ? login.promise : initial.promise));
    const app = mount(); let pending!: Promise<void>;
    act(() => { pending = app.auth.login("new@example.test", "fictional"); });
    await act(async () => initial.resolve(expired()));
    await act(async () => { login.resolve(json(session("new-owner"))); await pending; });
    expect(screen.getByText("new-owner")).toBeVisible();
  });
  it("focus revalidation cannot supersede a pending account transition", async () => {
    const login = deferred<Response>(); const fetcher = vi.fn(input => String(input).endsWith("/login") ? login.promise : Promise.resolve(json(session()))); vi.stubGlobal("fetch", fetcher);
    const app = mount(); await screen.findByText("owner"); let pending!: Promise<void>;
    act(() => { pending = app.auth.login("new@example.test", "fictional"); window.dispatchEvent(new Event("focus")); });
    await act(async () => app.auth.refreshSession());
    expect(fetcher).toHaveBeenCalledTimes(2);
    await act(async () => { login.resolve(json(session("new-owner"))); await pending; });
    expect(screen.getByText("new-owner")).toBeVisible();
  });
  it("a late successful business read cannot repopulate a cleared session cache", async () => {
    const business = deferred<string[]>(); vi.stubGlobal("fetch", vi.fn(async input => String(input).endsWith("/logout") ? new Response(null, { status: 204 }) : json(session())));
    const app = mount(); await screen.findByText("owner");
    const pending = app.client.fetchQuery({ queryKey: ["private-leads"], queryFn: () => business.promise }).catch(() => undefined);
    await act(async () => app.auth.logout());
    business.resolve(["stale lead"]); await pending;
    expect(app.client.getQueryCache().getAll()).toHaveLength(0); expect(screen.queryByText("Cached business payload")).not.toBeInTheDocument();
  });
  it("retains a valid session and unsaved form after a transient recheck failure", async () => {
    let reads = 0; vi.stubGlobal("fetch", vi.fn(async () => ++reads === 1 ? json(session()) : json({ error: "Temporary outage" }, 503)));
    const app = mount(); await screen.findByText("owner"); fireEvent.change(screen.getByLabelText("Unsaved draft"), { target: { value: "Retain" } });
    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(screen.queryByRole("status")).not.toBeInTheDocument());
    expect(screen.getByText("owner")).toBeVisible(); expect(screen.getByLabelText("Unsaved draft")).toHaveValue("Retain"); expect(app.mounts).toBe(1);
  });
  it("bounds a hung recheck and restores the existing form instead of trapping the user", async () => {
    let reads = 0;
    vi.stubGlobal("fetch", vi.fn((_input: RequestInfo | URL, init?: RequestInit) => ++reads === 1 ? Promise.resolve(json(session())) : new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true }))));
    const app = mount(); await screen.findByText("owner"); fireEvent.change(screen.getByLabelText("Unsaved draft"), { target: { value: "Keep this draft" } });
    vi.useFakeTimers();
    try {
      act(() => window.dispatchEvent(new Event("focus")));
      expect(screen.getByRole("dialog", { name: "Checking your session" })).toBeVisible();
      const cancel = new Event("cancel", { cancelable: true }); fireEvent(screen.getByRole("dialog"), cancel); expect(cancel.defaultPrevented).toBe(true);
      await act(async () => vi.advanceTimersByTimeAsync(10_020));
      expect(screen.queryByRole("status")).not.toBeInTheDocument(); expect(screen.getByText("owner")).toBeVisible();
      expect(screen.getByLabelText("Unsaved draft")).toHaveValue("Keep this draft"); expect(app.mounts).toBe(1);
    } finally { vi.useRealTimers(); }
  });
  it("captures guard keys before document-level portal handlers and releases them after verification", async () => {
    const pending = deferred<Response>(); let reads = 0;
    vi.stubGlobal("fetch", vi.fn(() => ++reads === 1 ? Promise.resolve(json(session())) : pending.promise));
    mount(); await screen.findByText("owner");
    const portalKey = vi.fn(); document.addEventListener("keydown", portalKey, true);
    try {
      act(() => window.dispatchEvent(new Event("focus")));
      const guard = screen.getByRole("dialog", { name: "Checking your session" });
      for (const key of ["Tab", "Escape"]) {
        const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
        fireEvent(guard, event); expect(event.defaultPrevented).toBe(true);
      }
      expect(portalKey).not.toHaveBeenCalled(); expect(guard).toHaveFocus();
      await act(async () => pending.resolve(json(session())));
      fireEvent.keyDown(screen.getByLabelText("Unsaved draft"), { key: "Escape" });
      expect(portalKey).toHaveBeenCalledTimes(1);
    } finally { document.removeEventListener("keydown", portalKey, true); }
  });
});
