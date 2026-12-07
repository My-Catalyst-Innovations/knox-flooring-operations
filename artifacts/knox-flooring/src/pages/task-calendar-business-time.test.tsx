import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import TaskCalendar from "./task-calendar";
import type { Task } from "@/lib/types";
const mocks = vi.hoisted(() => ({ tasks: [] as Task[], addTask: vi.fn(), updateTask: vi.fn(), navigate: vi.fn() }));
vi.mock("wouter", () => ({ useLocation: () => ["/tasks", mocks.navigate], useSearch: () => window.location.search }));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: { role: "owner" } }) }));
vi.mock("@/hooks/use-store", () => ({ useStore: () => ({ salespeople: [], leads: [] }), useTasks: () => ({ ...mocks, deleteTask: vi.fn(), isLoading: false, error: null, refetch: vi.fn() }), useGoogleCalendar: () => ({ status: null, isLoading: false }) }));
vi.mock("@/hooks/use-toast", () => ({ toast: vi.fn() }));
beforeEach(() => { vi.clearAllMocks(); mocks.addTask.mockResolvedValue({ id: "new-task" }); mocks.updateTask.mockResolvedValue({}); mocks.tasks=[]; vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }); window.history.replaceState({}, "", "/tasks?date=2026-12-10"); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const task = (overrides: Partial<Task> = {}): Task => ({ id: "saved-task", title: "Business date test", description: "", allDay: true, startAt: "2026-12-10T05:00:00Z", endAt: "2026-12-10T05:00:00Z", status: "Open", createdAt: "", updatedAt: "", ...overrides });

it("opens and resaves an Eastern all-day task without shifting its date", async () => {
  mocks.tasks=[task()]; render(<TaskCalendar />);
  fireEvent.click(screen.getByRole("button", { name: /Business date test/ }));
  expect(screen.getByLabelText("Start")).toHaveValue("2026-12-10");
  expect(screen.getByLabelText("End")).toHaveValue("2026-12-10");
  fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
  await waitFor(() => expect(mocks.updateTask).toHaveBeenCalledWith("saved-task", expect.objectContaining({ startAt: "2026-12-10T05:00:00.000Z", endAt: "2026-12-10T05:00:00.000Z" })));
});

it("opens a timed task in Eastern time and preserves the actual instant", async () => {
  mocks.tasks=[task({ allDay: false, startAt: "2026-12-10T15:00:00Z", endAt: "2026-12-10T16:00:00Z" })]; render(<TaskCalendar />);
  fireEvent.click(screen.getByRole("button", { name: /Business date test/ }));
  expect(screen.getByLabelText("Start")).toHaveValue("2026-12-10T10:00");
  fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
  await waitFor(() => expect(mocks.updateTask).toHaveBeenCalledWith("saved-task", expect.objectContaining({ startAt: "2026-12-10T15:00:00.000Z" })));
});

it("blocks nonexistent and ambiguous Eastern times until a valid explicit occurrence is chosen", async () => {
  window.history.replaceState({}, "", "/tasks?create=1"); render(<TaskCalendar />);
  fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "Clock change visit" } });
  fireEvent.change(screen.getByLabelText("Start"), { target: { value: "2026-03-08T02:30" } });
  fireEvent.change(screen.getByLabelText("End"), { target: { value: "2026-03-08T03:30" } });
  fireEvent.click(screen.getByRole("button", { name: "Add Task" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("does not exist");
  expect(mocks.addTask).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText("Start"), { target: { value: "2026-11-01T01:30" } });
  fireEvent.change(screen.getByLabelText("End"), { target: { value: "2026-11-01T02:30" } });
  fireEvent.click(screen.getByRole("button", { name: "Add Task" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("occurs twice");
  expect(mocks.addTask).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText("Start repeated Eastern hour"), { target: { value: "later" } });
  fireEvent.click(screen.getByRole("button", { name: "Add Task" }));
  await waitFor(() => expect(mocks.addTask).toHaveBeenCalledWith(expect.objectContaining({ startAt: "2026-11-01T06:30:00.000Z", endAt: "2026-11-01T07:30:00.000Z" })));
});

it.each(["agenda", "month", "week", "day"])("shows cancelled installation status as text in %s", view => {
  window.history.replaceState({}, "", `/tasks?date=2026-12-10&view=${view}`);
  mocks.tasks=[task({ title: "Cancelled installation", status: "Cancelled", bookingId: "booking-1", allDay: false, startAt: "2026-12-10T15:00:00Z", endAt: "2026-12-10T16:00:00Z" })]; render(<TaskCalendar />);
  const entries=screen.getAllByRole("button", { name: /Cancelled installation/ });
  expect(entries.length).toBeGreaterThan(0);
  for (const entry of entries) expect(entry.textContent).toMatch(/Cancelled.*Cancelled|Cancelled · Installation/);
  fireEvent.click(entries[0]);
  expect(mocks.navigate).toHaveBeenCalledWith("/calendar?booking=booking-1");
  expect(mocks.updateTask).not.toHaveBeenCalled();
});
