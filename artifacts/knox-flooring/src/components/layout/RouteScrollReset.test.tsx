import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Link, Route, Router, Switch } from "wouter";
import { RouteScrollReset } from "./RouteScrollReset";

const scrollTo = vi.fn(),
  scrollIntoView = vi.fn();
const previousScrollTo = window.scrollTo;
const previousScrollIntoView = HTMLElement.prototype.scrollIntoView;
beforeEach(() => {
  window.history.replaceState({}, "", "/leads");
  window.scrollTo = scrollTo;
  HTMLElement.prototype.scrollIntoView = scrollIntoView;
  scrollTo.mockClear();
  scrollIntoView.mockClear();
});
afterEach(() => {
  cleanup();
  window.scrollTo = previousScrollTo;
  HTMLElement.prototype.scrollIntoView = previousScrollIntoView;
  vi.restoreAllMocks();
});
function app() {
  return render(
    <Router>
      <RouteScrollReset />
      <main id="main-content">
        <Switch>
          <Route path="/leads">
            <h1>Leads</h1>
            <Link href="/leads/lead-one">Open lead</Link>
            <Link href="/jobs/job-one#materials">Job materials</Link>
          </Route>
          <Route path="/leads/:id">
            <h1>Lead detail</h1>
            <Link href="/jobs/job-one">Open job</Link>
          </Route>
          <Route path="/jobs/:id">
            <h1>Job detail</h1>
            <section id="materials">Materials</section>
          </Route>
        </Switch>
      </main>
    </Router>,
  );
}

it("starts at the top when opening a record from a scrolled list and when moving to another record", () => {
  app();
  scrollTo.mockClear();
  const content = document.getElementById("main-content")!;
  content.scrollTop = 1200;
  content.scrollLeft = 40;
  fireEvent.click(screen.getByRole("link", { name: "Open lead" }));
  expect(screen.getByRole("heading", { name: "Lead detail" })).toBeVisible();
  expect(scrollTo).toHaveBeenLastCalledWith({
    top: 0,
    left: 0,
    behavior: "instant",
  });
  expect(content.scrollTop).toBe(0);
  expect(content.scrollLeft).toBe(0);
  scrollTo.mockClear();
  fireEvent.click(screen.getByRole("link", { name: "Open job" }));
  expect(scrollTo).toHaveBeenCalledOnce();
});

it("does not jump while changing a same-page filter or ordinary component state", () => {
  app();
  scrollTo.mockClear();
  act(() => window.history.replaceState({}, "", "/leads?search=avery"));
  expect(scrollTo).not.toHaveBeenCalled();
  act(() => window.history.pushState({}, "", "/leads?search=morgan"));
  expect(scrollTo).not.toHaveBeenCalled();
});

it("honors a linked destination section rather than forcing its top", () => {
  app();
  scrollTo.mockClear();
  fireEvent.click(screen.getByRole("link", { name: "Job materials" }));
  expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({
    block: "start",
    behavior: "instant",
  });
  expect(scrollTo).not.toHaveBeenCalled();
});

it("honors same-page hash navigation without resetting the route", () => {
  window.history.replaceState({}, "", "/jobs/job-one");
  app();
  scrollTo.mockClear();
  act(() => window.history.pushState({}, "", "/jobs/job-one#materials"));
  expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({
    block: "start",
    behavior: "instant",
  });
  expect(scrollTo).not.toHaveBeenCalled();
});

it("starts at the top then reaches an anchor that arrives with asynchronous page content", async () => {
  window.history.replaceState({}, "", "/leads#late-section");
  app();
  expect(scrollTo).toHaveBeenCalledWith({
    top: 0,
    left: 0,
    behavior: "instant",
  });
  const section = document.createElement("section");
  section.id = "late-section";
  await act(async () => {
    document.body.append(section);
  });
  expect(scrollIntoView).toHaveBeenCalledWith({
    block: "start",
    behavior: "instant",
  });
  section.remove();
});

it("handles an invalid hash safely and cancels late-anchor observation after navigation", async () => {
  window.history.replaceState({}, "", "/leads#%E0%A4%A");
  app();
  expect(scrollTo).toHaveBeenCalledWith({
    top: 0,
    left: 0,
    behavior: "instant",
  });
  act(() => window.history.pushState({}, "", "/jobs/job-one"));
  scrollIntoView.mockClear();
  const section = document.createElement("section");
  section.id = "%E0%A4%A";
  await act(async () => {
    document.body.append(section);
  });
  expect(scrollIntoView).not.toHaveBeenCalled();
  section.remove();
});

it("restores the browser's prior history restoration mode when unmounted", () => {
  const original = Object.getOwnPropertyDescriptor(
    window.history,
    "scrollRestoration",
  );
  Object.defineProperty(window.history, "scrollRestoration", {
    value: "auto",
    writable: true,
    configurable: true,
  });
  const view = app();
  expect(window.history.scrollRestoration).toBe("manual");
  view.unmount();
  expect(window.history.scrollRestoration).toBe("auto");
  if (original)
    Object.defineProperty(window.history, "scrollRestoration", original);
  else Reflect.deleteProperty(window.history, "scrollRestoration");
});
