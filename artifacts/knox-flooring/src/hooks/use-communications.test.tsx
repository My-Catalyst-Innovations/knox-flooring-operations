import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useCommunications } from "./use-store";
import type { ReactNode } from "react";

const state = vi.hoisted(() => ({ capture: vi.fn(), send: vi.fn() }));
vi.mock("@workspace/api-client-react", async (original) => ({
  ...await original<typeof import("@workspace/api-client-react")>(),
  customFetch: state.capture,
  useListCommunications: () => ({ data: [], isLoading: false }),
  useSendSms: () => ({ mutateAsync: state.send }),
  useSendEmail: () => ({ mutateAsync: vi.fn() }),
}));
beforeEach(() => { state.capture.mockReset(); state.send.mockReset(); });
afterEach(cleanup);
const message = { to: "+18655550123", body: "Fictional portal link", customerName: "Fictional customer", idempotencyKey: "capture-client-test" };
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;

it("routes explicit capture to the safe endpoint with its record link and never to provider submission", async () => {
  state.capture.mockResolvedValue({ id: "captured-id", status: "captured" });
  const { result } = renderHook(() => useCommunications({ customerKey: "job:job-1" }), { wrapper });
  await act(async () => { await result.current.sendSms({ ...message, captureOnly: true }); });
  expect(state.capture).toHaveBeenCalledExactlyOnceWith("/api/communications/sms/capture", {
    method: "POST", body: JSON.stringify({ ...message, customerKey: "job:job-1" }), responseType: "json",
  });
  expect(state.send).not.toHaveBeenCalled();
});

it("keeps a failed capture local without falling back to delivery", async () => {
  state.capture.mockRejectedValue(new Error("Connection interrupted"));
  const { result } = renderHook(() => useCommunications({ leadId: "lead-1" }), { wrapper });
  await expect(result.current.sendSms({ ...message, captureOnly: true })).rejects.toThrow("Connection interrupted");
  expect(state.send).not.toHaveBeenCalled();
});

it("preserves the existing separately approved company-send action", async () => {
  state.send.mockResolvedValue({ id: "queued-id", status: "queued" });
  const { result } = renderHook(() => useCommunications({ leadId: "lead-1" }), { wrapper });
  await act(async () => { await result.current.sendSms(message); });
  expect(state.send).toHaveBeenCalledExactlyOnceWith({ data: { ...message, leadId: "lead-1" } });
  expect(state.capture).not.toHaveBeenCalled();
});
