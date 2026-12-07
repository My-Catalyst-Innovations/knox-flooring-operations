import { act, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthProvider, useAuth } from "./auth";

afterEach(() => vi.unstubAllGlobals());

describe("authentication query cache isolation", () => {
  it("clears owner cache before a preview/account/workspace change or logout, retaining same-identity refresh", async () => {
    let session = { workspaceScope: "company-a", user: { id: "owner", name: "Owner", email: "owner@example.test", role: "owner" }, csrfToken: "fictional-csrf" };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(session), { status: 200, headers: { "Content-Type": "application/json" } })));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let auth!: ReturnType<typeof useAuth>;
    const observations: { role: string | undefined; cached: unknown }[] = [];
    function Probe() {
      auth = useAuth();
      observations.push({ role: auth.user?.role, cached: client.getQueryData(["private-financials"]) });
      return <p>{auth.loading ? "Loading" : auth.user?.role ?? "Signed out"}</p>;
    }
    render(<QueryClientProvider client={client}><AuthProvider><Probe /></AuthProvider></QueryClientProvider>);
    await screen.findByText("owner");
    client.setQueryData(["private-financials"], { confidential: "owner-only" });
    await act(async () => auth.refreshSession());
    expect(client.getQueryData(["private-financials"])).toBeDefined();
    session = { ...session, user: { ...session.user, role: "sales" } };
    await act(async () => auth.switchPersona("sales"));
    expect(client.getQueryData(["private-financials"])).toBeUndefined();
    expect(observations.filter((row) => row.role === "sales").every((row) => row.cached === undefined)).toBe(true);
    client.setQueryData(["private-financials"], { confidential: "first-company" });
    session = { ...session, workspaceScope: "company-b" };
    await act(async () => auth.refreshSession());
    expect(client.getQueryData(["private-financials"])).toBeUndefined();
    client.setQueryData(["private-financials"], { confidential: "previous-user" });
    session = { ...session, user: { ...session.user, id: "another-user" } };
    await act(async () => auth.login("another@example.test", "fictional-password"));
    expect(client.getQueryData(["private-financials"])).toBeUndefined();
    client.setQueryData(["private-financials"], { confidential: "session-data" });
    await act(async () => auth.logout());
    await waitFor(() => expect(screen.getByText("Signed out")).toBeVisible());
    expect(client.getQueryCache().getAll()).toHaveLength(0);
  });
});
