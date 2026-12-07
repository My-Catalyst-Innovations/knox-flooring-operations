import { useCallback, useEffect, useMemo, useState } from "react";
import { useStore } from "@/hooks/use-store";
import { useAuth } from "@/contexts/auth";
import {
  buildNotifications,
  type AppNotification,
} from "@/lib/notifications";

function loadIds(key: string | null): Set<string> {
  if (!key || typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((id): id is string => typeof id === "string")) : new Set();
  } catch {
    return new Set();
  }
}

function saveIds(key: string | null, ids: Set<string>) {
  if (!key || typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, JSON.stringify(Array.from(ids)));
  } catch {
    /* storage unavailable — read-state simply won't persist */
  }
}

function useSavedNotificationIds(key: string | null) {
  const [state, setState] = useState(() => ({ key, ids: loadIds(key) }));
  // Read the new account's state immediately: an effect alone would briefly
  // render the previous account's dismissals after an in-place session change.
  const ids = useMemo(() => state.key === key ? state.ids : loadIds(key), [key, state]);
  useEffect(() => {
    const reload = () => setState({ key, ids: loadIds(key) });
    const onStorage = (event: StorageEvent) => { if (event.key === key || event.key === null) reload(); };
    reload();
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [key]);
  const add = useCallback((additions: string[]) => {
    if (!key) return;
    setState((previous) => {
      const next = new Set([...loadIds(key), ...(previous.key === key ? previous.ids : []), ...additions]);
      saveIds(key, next);
      return { key, ids: next };
    });
  }, [key]);
  return [ids, add] as const;
}

export interface VisibleNotification extends AppNotification {
  read: boolean;
}

export function useNotifications() {
  const { leads, invoices, jobs, materials } = useStore();
  const { user } = useAuth();
  const scope = user ? JSON.stringify([user.workspaceScope || window.location.origin, user.id, user.role]) : null;
  // Never migrate the old global keys: their owner is unknowable.
  const [readIds, addReadIds] = useSavedNotificationIds(scope ? `knox.notifications.read.v2:${scope}` : null);
  const [clearedIds, addClearedIds] = useSavedNotificationIds(scope ? `knox.notifications.cleared.v2:${scope}` : null);

  const all = useMemo(
    () => user ? buildNotifications({ leads, invoices, jobs, materials }) : [],
    [leads, invoices, jobs, materials, user],
  );

  // Note: read/cleared ids are persisted as-is and never auto-pruned. Pruning
  // against the live notification set is unsafe because the store data loads
  // asynchronously — during the initial empty render it would wipe valid
  // read-state. Notification ids are stable per event, so persisting them
  // directly keeps already-seen items read across reloads.
  const notifications = useMemo<VisibleNotification[]>(
    () =>
      all
        .filter((n) => !clearedIds.has(n.id))
        .map((n) => ({ ...n, read: readIds.has(n.id) })),
    [all, clearedIds, readIds],
  );

  const unreadCount = useMemo(
    () => notifications.filter((n) => !n.read).length,
    [notifications],
  );

  const markRead = useCallback((id: string) => addReadIds([id]), [addReadIds]);
  const markAllRead = useCallback(() => addReadIds(all.map((n) => n.id)), [all, addReadIds]);
  const clear = useCallback((id: string) => addClearedIds([id]), [addClearedIds]);
  const clearAll = useCallback(() => addClearedIds(all.map((n) => n.id)), [all, addClearedIds]);

  return {
    notifications,
    unreadCount,
    markRead,
    markAllRead,
    clear,
    clearAll,
  };
}
