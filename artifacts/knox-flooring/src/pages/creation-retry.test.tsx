import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Leads from "./leads";
import TaskCalendar from "./task-calendar";

const mocks = vi.hoisted(() => ({ addLead: vi.fn(), addTask: vi.fn() }));
vi.mock("wouter", () => ({ useLocation: () => [window.location.pathname, vi.fn()], useSearch: () => window.location.search, Link: ({ children, href }: any) => <a href={href}>{children}</a> }));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: { role: "owner" } }) }));
vi.mock("@/hooks/use-store", () => ({
  useStore: () => ({ leads: [], jobs: [], salespeople: [], settings: {}, addLead: mocks.addLead, queryState: { leads: { data: [], isLoading: false, isError: false } } }),
  useTasks: () => ({ tasks: [], addTask: mocks.addTask, updateTask: vi.fn(), deleteTask: vi.fn(), isLoading: false }),
  useGoogleCalendar: () => ({ status: null, isLoading: false }),
}));
vi.mock("@/hooks/use-create-context", () => ({ useCreateContext: () => ({ loading: false, key: "fixture", found: false }) }));
vi.mock("@/hooks/use-toast", () => ({ toast: vi.fn(), useToast: () => ({ toast: vi.fn() }) }));
beforeEach(() => { vi.resetAllMocks(); vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it.each(["lead", "task"])("retries a %s with the identical key/body after a lost save response", async kind => {
  const save = kind === "lead" ? mocks.addLead : mocks.addTask;
  save.mockRejectedValueOnce(new TypeError("Connection lost after save")).mockResolvedValue({ id: "saved" });
  window.history.replaceState({}, "", kind === "lead" ? "/leads?create=1" : "/tasks?create=1&leadId=source-lead");
  render(<QueryClientProvider client={new QueryClient()}>{kind === "lead" ? <Leads /> : <TaskCalendar />}</QueryClientProvider>);
  const field = await screen.findByLabelText(kind === "lead" ? /Customer Name/ : "Title");
  fireEvent.change(field, { target: { value: "Fictional retry fixture" } });
  fireEvent.submit(field.closest("form")!);
  expect(await screen.findByRole("alert")).toHaveTextContent("Retry this same save");
  expect(field).toBeDisabled();
  expect(save.mock.calls[0][0].requestKey).toMatch(/^[a-f0-9-]{36}$/);
  fireEvent.click(screen.getByRole("button", { name: "Retry Same Save" }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  expect(save.mock.calls[1][0]).toEqual(save.mock.calls[0][0]);
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
});
