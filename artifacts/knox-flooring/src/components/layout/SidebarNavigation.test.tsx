import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Router } from "wouter";
import { Header } from "./Header";
import { Sidebar } from "./Sidebar";

vi.mock("@/hooks/use-store", () => ({ useStore: () => ({ settings: { companyName: "Synthetic navigation", ownerName: "Test Owner", ownerRole: "owner" } }) }));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: { id: "synthetic-owner", name: "Test Owner", role: "owner", actualRole: "owner" }, logout: vi.fn(), switchPersona: vi.fn() }) }));
vi.mock("./NotificationCenter", () => ({ NotificationCenter: () => null }));
vi.mock("./CommandPalette", () => ({ CommandPalette: () => null }));

// Keep actual Sheet, Sidebar, DropdownMenu and Radix effects. Simulate their CSS
// exit lifecycle so the parent's delayed teardown can expose the cleanup race.
const originalComputedStyle = window.getComputedStyle;
function animateExit() {
  vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
    const computed = originalComputedStyle(element, pseudo);
    if (element instanceof HTMLElement && ["dialog", "menu"].includes(element.getAttribute("role") ?? "")) {
      return new Proxy(computed, { get(target, key) {
        if (key === "animationName") return element.dataset.state === "closed" ? "navigation-exit" : "navigation-enter";
        if (key === "display") return "block";
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      } });
    }
    return computed;
  });
}
async function endExit(role: "dialog" | "menu") {
  const surface = document.querySelector<HTMLElement>(`[role="${role}"][data-state="closed"]`);
  expect(surface, `closed ${role} retained for its exit animation`).not.toBeNull();
  const end = new Event("animationend", { bubbles: true });
  Object.defineProperty(end, "animationName", { value: "navigation-exit" });
  await act(async () => { surface!.dispatchEvent(end); });
  await waitFor(() => expect(document.querySelector(`[role="${role}"]`)).toBeNull());
}
async function mobileNavigation() {
  const usePage = vi.fn();
  render(<Router><Header /><button onClick={usePage}>Use current page</button></Router>);
  const trigger = screen.getByRole("button", { name: "Open navigation" });
  trigger.focus();
  fireEvent.click(trigger);
  await screen.findByRole("dialog", { name: "Main navigation" });
  expect(document.body.style.pointerEvents).toBe("none");
  return { trigger, usePage };
}
async function openToolsWithPointer() {
  fireEvent.pointerDown(screen.getByRole("button", { name: "Workspace tools" }), { button: 0, ctrlKey: false });
  return screen.findByRole("menuitem", { name: "Historical balances" });
}

beforeEach(() => { window.history.replaceState({}, "", "/"); animateExit(); });
afterEach(() => { cleanup(); document.body.style.pointerEvents = ""; vi.restoreAllMocks(); });

it("direct mobile sheet close releases its pointer lock and restores trigger focus", async () => {
  const { trigger } = await mobileNavigation();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  await endExit("dialog");
  expect(document.body.style.pointerEvents).toBe("");
  await waitFor(() => expect(trigger).toHaveFocus());
});

it.each(["", "auto"])("mobile utility navigation restores original pointer style %j and leaves the page usable twice", async (pointerStyle) => {
  document.body.style.pointerEvents = pointerStyle;
  const { trigger, usePage } = await mobileNavigation();
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) {
      fireEvent.click(trigger);
      await screen.findByRole("dialog", { name: "Main navigation" });
    }
    fireEvent.click(await openToolsWithPointer());
    await waitFor(() => expect(window.location.pathname).toBe("/financial-cutover-imports"));
    await endExit("dialog");
    expect(document.body.style.pointerEvents).toBe(pointerStyle);
    expect(document.querySelector('[data-state="open"]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Use current page" }));
    expect(usePage).toHaveBeenCalledTimes(attempt + 1);
  }
});

it("keyboard utility selection navigates and restores focus after the mobile sheet closes", async () => {
  const { trigger } = await mobileNavigation();
  const tools = screen.getByRole("button", { name: "Workspace tools" });
  tools.focus();
  fireEvent.keyDown(tools, { key: "ArrowDown" });
  const item = await screen.findByRole("menuitem", { name: "Historical balances" });
  await waitFor(() => expect(item).toHaveFocus());
  fireEvent.keyDown(item, { key: "Enter" });
  await waitFor(() => expect(window.location.pathname).toBe("/financial-cutover-imports"));
  await endExit("dialog");
  expect(document.body.style.pointerEvents).toBe("");
  await waitFor(() => expect(trigger).toHaveFocus());
});

it("Escape closes only the nested mobile menu before closing the still-modal sheet", async () => {
  const { trigger } = await mobileNavigation();
  const tools = screen.getByRole("button", { name: "Workspace tools" });
  tools.focus();
  fireEvent.keyDown(tools, { key: "ArrowDown" });
  const item = await screen.findByRole("menuitem", { name: "Historical balances" });
  await waitFor(() => expect(item).toHaveFocus());
  fireEvent.keyDown(item, { key: "Escape" });
  await endExit("menu");
  expect(screen.getByRole("dialog", { name: "Main navigation" })).toBeInTheDocument();
  expect(document.body.style.pointerEvents).toBe("none");
  await waitFor(() => expect(tools).toHaveFocus());
  fireEvent.keyDown(tools, { key: "Escape" });
  await endExit("dialog");
  expect(document.body.style.pointerEvents).toBe("");
  await waitFor(() => expect(trigger).toHaveFocus());
});

it("desktop workspace tools retain their modal pointer lock and keyboard focus behavior", async () => {
  render(<Router><Sidebar /><button>Desktop page</button></Router>);
  const tools = screen.getByRole("button", { name: "Workspace tools" });
  tools.focus();
  fireEvent.keyDown(tools, { key: "ArrowDown" });
  const item = await screen.findByRole("menuitem", { name: "Historical balances" });
  await waitFor(() => expect(item).toHaveFocus());
  expect(document.body.style.pointerEvents).toBe("none");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  fireEvent.keyDown(item, { key: "Escape" });
  await endExit("menu");
  expect(document.body.style.pointerEvents).toBe("");
  await waitFor(() => expect(tools).toHaveFocus());
});
