import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import TaskCalendar from "./task-calendar";
import type { Task } from "@/lib/types";

const mocks = vi.hoisted(() => ({ addTask: vi.fn(), updateTask: vi.fn(), navigate: vi.fn(), tasks: [] as Task[] }));
vi.mock("wouter", () => ({ useLocation: () => ["/tasks", mocks.navigate], useSearch: () => window.location.search }));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: { role: "owner" } }) }));
vi.mock("@/hooks/use-store", () => ({ useStore: () => ({ salespeople: [], leads: [] }), useTasks: () => ({ tasks: mocks.tasks, addTask: mocks.addTask, updateTask: mocks.updateTask, deleteTask: vi.fn(), isLoading: false, error: null, refetch: vi.fn() }), useGoogleCalendar: () => ({ status: null, isLoading: false }) }));
vi.mock("@/hooks/use-toast", () => ({ toast: vi.fn() }));
beforeEach(() => { vi.clearAllMocks(); vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }); mocks.tasks = []; window.history.replaceState({}, "", "/tasks"); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("task editor", () => {
  it("opens every hidden month entry in the selected day's agenda and moves keyboard focus to its heading", async () => {
    window.history.replaceState({}, "", "/tasks?view=month&date=2026-12-01&status=Open&assignee=none");
    mocks.tasks = Array.from({ length: 15 }, (_, index) => ({
      id: `crowded-${index}`, title: `Crowded day task ${index + 1}`, description: "Month overflow regression",
      startAt: "2026-12-08T14:00:00Z", endAt: "2026-12-08T15:00:00Z", status: "Open", allDay: false,
      createdAt: "", updatedAt: "",
    }));
    mocks.tasks.push({ ...mocks.tasks[0], id: "excluded-done", title: "Excluded completed task", status: "Done" });
    mocks.tasks.push({ ...mocks.tasks[0], id: "excluded-assigned", title: "Excluded assigned task", assigneeId: "other-rep" });
    const { rerender } = render(<TaskCalendar />);
    const dayCell = screen.getByRole("button", { name: "Add task on 2026-12-08" }).parentElement!.parentElement!;
    expect(within(dayCell).queryByRole("button", { name: /Crowded day task 15/ })).not.toBeInTheDocument();
    const more = within(dayCell).getByRole("button", { name: "Show all 15 tasks on Tuesday, December 8, 2026 in agenda" });
    expect(more).toHaveTextContent("+11 more");
    // A native button supplies Enter/Space activation instead of a mouse-only div.
    expect(more.tagName).toBe("BUTTON"); expect(more).toHaveAttribute("type", "button");
    more.focus(); expect(more).toHaveFocus(); fireEvent.click(more);
    const [destination, options] = mocks.navigate.mock.calls.at(-1)!;
    const params = new URL(destination, window.location.origin).searchParams;
    expect(params.get("view")).toBe("agenda"); expect(params.get("date")).toBe("2026-12-08");
    expect(params.get("status")).toBe("Open"); expect(params.get("assignee")).toBe("none");
    expect(options).toEqual({ replace: false });
    window.history.pushState({}, "", destination); rerender(<TaskCalendar />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Dec 8 – Dec 14, 2026" })).toHaveFocus());
    expect(screen.queryByRole("button", { name: /Excluded completed task/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Excluded assigned task/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Crowded day task 15/ }));
    expect(await screen.findByRole("dialog", { name: "Edit Task" })).toBeInTheDocument();
    expect(screen.getByLabelText("Title")).toHaveValue("Crowded day task 15");
    expect(mocks.addTask).not.toHaveBeenCalled(); expect(mocks.updateTask).not.toHaveBeenCalled();
  });
  it("does not let double-clicking month overflow open an unintended new task", () => {
    window.history.replaceState({}, "", "/tasks?view=month&date=2026-12-01");
    mocks.tasks = Array.from({ length: 5 }, (_, index) => ({ id: `more-${index}`, title: `Overflow ${index}`, description: "", startAt: "2026-12-08T14:00:00Z", endAt: "2026-12-08T15:00:00Z", status: "Open", allDay: false, createdAt: "", updatedAt: "" }));
    render(<TaskCalendar />);
    fireEvent.doubleClick(screen.getByRole("button", { name: "Show all 5 tasks on Tuesday, December 8, 2026 in agenda" }));
    expect(screen.queryByRole("dialog", { name: "New Task" })).not.toBeInTheDocument();
    expect(mocks.addTask).not.toHaveBeenCalled();
  });
  it("reopens an ordinary persisted task with a link to its original job", async () => {
    window.history.replaceState({}, "", "/tasks?date=2026-10-23");
    mocks.tasks=[{id:"task-source",title:"Saved job visit",description:"",startAt:"2026-10-23T14:00:00Z",endAt:"2026-10-23T15:00:00Z",status:"Open",allDay:false,relatedJobId:"job-saved",createdAt:"",updatedAt:""}];
    render(<TaskCalendar />);
    fireEvent.click(screen.getByRole("button",{name:/Saved job visit/}));
    expect(await screen.findByRole("dialog",{name:"Edit Task"})).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button",{name:"Open linked job"}));
    expect(mocks.navigate).toHaveBeenCalledWith("/jobs/job-saved");
    expect(mocks.updateTask).not.toHaveBeenCalled();
  });
  it("preserves a lead relationship when opening from the header Create action", async () => {
    window.history.replaceState({}, "", "/tasks?create=1&leadId=lead-1");
    render(<TaskCalendar />);
    fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "Follow up" } });
    fireEvent.click(screen.getByRole("button", { name: /^Add Task$/ }));
    await waitFor(() => expect(mocks.addTask).toHaveBeenCalledWith(expect.objectContaining({ relatedLeadId: "lead-1", title: "Follow up" })));
  });
  it("opens from Create with context and retains unsaved fields after a failed request", async () => {
    window.history.replaceState({}, "", "/tasks?create=1&jobId=job-1");
    mocks.addTask.mockRejectedValue(new Error("Connection interrupted"));
    render(<TaskCalendar />);
    expect(await screen.findByRole("dialog", { name: "New Task" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Call customer" } });
    fireEvent.click(screen.getByRole("button", { name: /^Add Task$/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Connection interrupted");
    expect(screen.getByLabelText("Title")).toHaveValue("Call customer");
    expect(mocks.addTask).toHaveBeenCalledWith(expect.objectContaining({ relatedJobId: "job-1", title: "Call customer" }));
  });
  it("rejects an end before the start rather than silently altering the dates", async () => {
    window.history.replaceState({}, "", "/tasks?create=1"); render(<TaskCalendar />);
    fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "Call customer" } });
    fireEvent.change(screen.getByLabelText("Start"), { target: { value: "2026-10-23T14:00" } });
    fireEvent.change(screen.getByLabelText("End"), { target: { value: "2026-10-23T13:00" } });
    fireEvent.click(screen.getByRole("button", { name: /^Add Task$/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("End time must be after");
    expect(mocks.addTask).not.toHaveBeenCalled();
  });
  it("routes a linked installation task through booking controls", async () => {
    window.history.replaceState({}, "", "/tasks?date=2026-10-23");
    mocks.tasks = [{ id: "task-1", title: "Install kitchen", description: "", startAt: "2026-10-23T14:00:00Z", endAt: "2026-10-23T16:00:00Z", status: "Open", allDay: false, bookingId: "booking-1", relatedJobId: "job-1", createdAt: "", updatedAt: "" }];
    render(<TaskCalendar />);
    fireEvent.click(screen.getByRole("button", { name: /Install kitchen/ }));
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith("/calendar?booking=booking-1"));
    expect(mocks.updateTask).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
