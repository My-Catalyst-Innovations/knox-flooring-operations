// Workspace-session lifecycle only. Never broadcast credentials, identities, URLs,
// provider failures, or failed sign-in attempts through this channel.
let generation = 0;
const expiredListeners = new Set<() => void>();

export function advanceSessionGeneration() { generation += 1; }

export function subscribeSessionExpired(listener: () => void) {
  expiredListeners.add(listener);
  return () => { expiredListeners.delete(listener); };
}

function protectedWorkspaceRequest(input: RequestInfo | URL): boolean {
  if (typeof window === "undefined") return false;
  try {
    const value = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(value, window.location.href);
    if (url.origin !== window.location.origin || !url.pathname.startsWith("/api/")) return false;
    if (/^\/api\/(?:public|platform)(?:\/|$)/.test(url.pathname)) return false;
    return !/^\/api\/(?:healthz?|auth\/(?:login|demo|options|password\/(?:forgot|reset)|staff\/accept)|quickbooks\/(?:callback|webhook)|communications\/(?:email\/webhook|sms\/webhooks))(?:\/|$)/.test(url.pathname);
  } catch { return false; }
}

/** Preserve the original response and normal error handling for every consumer. */
export async function sessionFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const sentGeneration = generation;
  const response = await fetch(input, init);
  if (response.status === 401 && protectedWorkspaceRequest(input)) {
    const body = await response.clone().json().catch(() => null);
    // Integration routes can return401 when their provider needs reconnection.
    // Only the workspace auth middleware's exact rejection ends this session.
    if (sentGeneration === generation && body?.error === "Authentication required") {
      for (const listener of expiredListeners) listener();
    }
  }
  return response;
}
