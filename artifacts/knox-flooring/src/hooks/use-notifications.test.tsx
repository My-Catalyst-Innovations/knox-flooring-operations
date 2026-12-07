import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const fixture = vi.hoisted(() => ({
  user: { id: "owner", role: "owner", workspaceScope: "company-a" } as { id: string; role: string; workspaceScope: string } | null,
  store: {
    leads: [{ id: "lead-1", customerName: "Practice customer", stage: "New", followUpDate: "2026-12-07", flooringInterest: "LVP", city: "Knoxville" }],
    invoices: [{ id: "invoice/one", invoiceNumber: "INV-1", customerName: "Practice customer", status: "Overdue", total: 10, dueDate: "2026-12-01" }],
    jobs: [],
    materials: [{ id: "mat-1", jobId: "job/one", jobNumber: "J-1", status: "Delayed", supplier: "Practice supplier", customer: "Practice customer", flooringType: "LVP" }],
  },
}));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: fixture.user }) }));
vi.mock("@/hooks/use-store", () => ({ useStore: () => fixture.store }));
import { useNotifications } from "./use-notifications";

beforeEach(() => {
  localStorage.clear();
  fixture.user = { id: "owner", role: "owner", workspaceScope: "company-a" };
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-07T15:00:00Z"));
});
afterEach(() => vi.useRealTimers());

describe("notification identity and destinations (NAV-06)", () => {
  it("keeps owner read/dismiss state out of a Sales session without remounting", () => {
    const original = structuredClone(fixture.store);
    const { result, rerender } = renderHook(() => useNotifications());
    act(() => result.current.markRead("lead-followup:lead-1:2026-12-07"));
    act(() => result.current.clear("invoice-overdue:invoice/one"));
    expect(result.current.notifications).toHaveLength(2);
    expect(result.current.unreadCount).toBe(1);
    fixture.user = { id: "sales", role: "sales", workspaceScope: "company-a" };
    rerender();
    expect(result.current.notifications).toHaveLength(3);
    expect(result.current.unreadCount).toBe(3);
    fixture.user = { id: "owner", role: "owner", workspaceScope: "company-a" };
    rerender();
    expect(result.current.notifications).toHaveLength(2);
    expect(result.current.unreadCount).toBe(1);
    expect(fixture.store).toEqual(original);
  });

  it("separates the same user ID across workspaces and role previews", () => {
    const { result, rerender } = renderHook(() => useNotifications());
    act(() => result.current.clearAll());
    expect(result.current.notifications).toHaveLength(0);
    fixture.user = { id: "owner", role: "owner", workspaceScope: "company-b" };
    rerender();
    expect(result.current.notifications).toHaveLength(3);
    fixture.user = { id: "owner", role: "sales", workspaceScope: "company-a" };
    rerender();
    expect(result.current.notifications).toHaveLength(3);
    fixture.user = null;
    rerender();
    expect(result.current.notifications).toHaveLength(0);
  });

  it("persists scoped state across remount and honors same-user updates from another tab", () => {
    const first = renderHook(() => useNotifications());
    act(() => first.result.current.markAllRead());
    first.unmount();
    const second = renderHook(() => useNotifications());
    expect(second.result.current.unreadCount).toBe(0);
    const key = `knox.notifications.cleared.v2:${JSON.stringify(["company-a", "owner", "owner"])}`;
    act(() => {
      localStorage.setItem(key, JSON.stringify(["invoice-overdue:invoice/one"]));
      window.dispatchEvent(new StorageEvent("storage", { key }));
    });
    expect(second.result.current.notifications).toHaveLength(2);
  });

  it("does not inherit ambiguous old global dismissals", () => {
    localStorage.setItem("knox.notifications.cleared.v1", JSON.stringify(["invoice-overdue:invoice/one"]));
    localStorage.setItem("knox.notifications.read.v1", JSON.stringify(["lead-followup:lead-1:2026-12-07"]));
    const { result } = renderHook(() => useNotifications());
    expect(result.current.notifications).toHaveLength(3);
    expect(result.current.unreadCount).toBe(3);
  });

  it("links each accounting/material reminder to its exact record context", () => {
    const { result } = renderHook(() => useNotifications());
    expect(result.current.notifications.find((n) => n.type === "invoice-overdue")?.link).toBe("/invoices?invoice=invoice%2Fone");
    expect(result.current.notifications.find((n) => n.type === "material-delay")?.link).toBe("/materials?jobId=job%2Fone");
  });
});
