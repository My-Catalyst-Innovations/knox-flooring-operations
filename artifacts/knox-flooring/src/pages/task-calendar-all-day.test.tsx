import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import TaskCalendar from "./task-calendar";
import type { Task } from "@/lib/types";

const mocks = vi.hoisted(() => ({ tasks: [] as Task[], addTask: vi.fn(), updateTask: vi.fn(), navigate: vi.fn() }));
vi.mock("wouter", () => ({ useLocation: () => ["/tasks", mocks.navigate], useSearch: () => window.location.search }));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: { role: "owner" } }) }));
vi.mock("@/hooks/use-store", () => ({ useStore: () => ({ salespeople: [], leads: [] }), useTasks: () => ({ ...mocks, deleteTask: vi.fn(), isLoading: false, error: null, refetch: vi.fn() }), useGoogleCalendar: () => ({ status: null, isLoading: false }) }));
vi.mock("@/hooks/use-toast", () => ({ toast: vi.fn() }));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.tasks = [];
  mocks.updateTask.mockResolvedValue({});
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  window.history.replaceState({}, "", "/tasks?view=agenda&date=2026-12-10");
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

// The Google adapter persists inclusive date endpoints for imported all-day events.
const task = (overrides: Partial<Task> = {}): Task => ({
  id: "google-all-day", title: "Imported showroom visit", description: "", allDay: true,
  startAt: "2026-12-10T00:00:00.000Z", endAt: "2026-12-10T23:59:59.000Z",
  status: "Open", createdAt: "", updatedAt: "", ...overrides,
});

it("shows the imported all-day calendar date and preserves both dates when edited", async () => {
  mocks.tasks = [task()]; render(<TaskCalendar />);
  expect(screen.getByRole("heading", { name: "Thursday, Dec 10" })).toBeInTheDocument();
  expect(screen.queryByRole("heading", { name: "Wednesday, Dec 9" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /Imported showroom visit/ }));
  expect(screen.getByLabelText("Start")).toHaveValue("2026-12-10");
  expect(screen.getByLabelText("End")).toHaveValue("2026-12-10");
  fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
  await waitFor(() => expect(mocks.updateTask).toHaveBeenCalledWith("google-all-day", expect.objectContaining({
    allDay: true, startAt: "2026-12-10T05:00:00.000Z", endAt: "2026-12-10T05:00:00.000Z",
  })));
});

it("does not show an imported all-day event on the preceding day", () => {
  window.history.replaceState({}, "", "/tasks?view=day&date=2026-12-09");
  mocks.tasks = [task()]; render(<TaskCalendar />);
  expect(screen.queryByRole("button", { name: /Imported showroom visit/ })).not.toBeInTheDocument();
});

it("includes an overnight task already in progress at the start of the agenda", () => {
  mocks.tasks = [task({ id: "overnight", title: "Overnight floor preparation", allDay: false,
    startAt: "2026-12-10T04:00:00Z", endAt: "2026-12-10T06:00:00Z" })];
  render(<TaskCalendar />);
  const entry = screen.getByRole("button", { name: /Overnight floor preparation/ });
  expect(entry).toHaveTextContent("Dec 9 11:00 PM – Dec 10 1:00 AM");
  expect(entry).toHaveTextContent("Continues into this view");
  expect(screen.getByRole("heading", { name: "Thursday, Dec 10" })).toBeInTheDocument();
});

it("includes an overlapping multi-day event and excludes events that ended before the view", () => {
  mocks.tasks = [
    task({ id: "ongoing", title: "Multi-day commercial work", startAt: "2026-12-08T00:00:00Z", endAt: "2026-12-11T23:59:59Z" }),
    task({ id: "expired", title: "Finished earlier", startAt: "2026-12-08T00:00:00Z", endAt: "2026-12-09T23:59:59Z" }),
    task({ id: "ends-at-boundary", title: "Finished at midnight", allDay: false, startAt: "2026-12-10T03:00:00Z", endAt: "2026-12-10T05:00:00Z" }),
  ];
  render(<TaskCalendar />);
  const entry = screen.getByRole("button", { name: /Multi-day commercial work/ });
  expect(entry).toHaveTextContent("All day · Dec 8–Dec 11");
  expect(entry).toHaveTextContent("Continues into this view");
  expect(screen.queryByRole("button", { name: /Finished earlier|Finished at midnight/ })).not.toBeInTheDocument();
});

it("describes the actual Eastern time policy in the editor", () => {
  mocks.tasks = [task()]; render(<TaskCalendar />);
  fireEvent.click(screen.getByRole("button", { name: /Imported showroom visit/ }));
  expect(screen.getByRole("dialog")).toHaveAccessibleDescription(/Timed appointments use Knoxville Eastern time \(America\/New_York\); all-day tasks keep their calendar dates/);
  expect(screen.queryByText(/device.*time zone|device.*timezone/i)).not.toBeInTheDocument();
});
