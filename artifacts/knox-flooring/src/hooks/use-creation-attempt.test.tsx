import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useCreationAttempt } from "./use-creation-attempt";

it("retains the exact body and key after a lost success response, then starts a new legitimate entry", async () => {
  const { result } = renderHook(() => useCreationAttempt<{ title: string; history: string[] }>());
  const build = vi.fn(() => ({ title: "Fictional lead", history: [crypto.randomUUID()] }));
  const save = vi.fn().mockRejectedValueOnce(new TypeError("Network interrupted after commit")).mockResolvedValue({ id: "saved" });
  await act(async () => { await expect(result.current.execute(build, save)).rejects.toThrow("Network interrupted"); });
  expect(result.current.locked).toBe(true);
  expect(result.current.errorMessage(new Error("Lost response"))).toContain("Retry this same save");
  await act(async () => { await result.current.execute(() => ({ title: "Changed unsent information", history: [] }), save); });
  expect(save.mock.calls[1][0]).toEqual(save.mock.calls[0][0]); expect(build).toHaveBeenCalledOnce(); expect(result.current.locked).toBe(false);
  await act(async () => { await result.current.execute(build, save); });
  expect(save.mock.calls[2][0].requestKey).not.toBe(save.mock.calls[0][0].requestKey);
});

it("does not submit a second request before React has rendered the busy state", async () => {
  const { result } = renderHook(() => useCreationAttempt<{ title: string }>());
  let resolve!: () => void;
  const save = vi.fn(() => new Promise<void>(done => { resolve = done; }));
  await act(async () => {
    const first = result.current.execute(() => ({ title: "Same click" }), save);
    expect(await result.current.execute(() => ({ title: "Same click" }), save)).toBe(false);
    resolve(); await first;
  });
  expect(save).toHaveBeenCalledOnce();
});

it("permits correction after a definitive first validation rejection", async () => {
  const { result } = renderHook(() => useCreationAttempt<{ title: string }>());
  const save = vi.fn().mockRejectedValueOnce(Object.assign(new Error("Invalid title"), { status: 400 })).mockResolvedValue({});
  await act(async () => { await expect(result.current.execute(() => ({ title: "Bad" }), save)).rejects.toThrow(); });
  expect(result.current.locked).toBe(false);
  await act(async () => { await result.current.execute(() => ({ title: "Corrected" }), save); });
  expect(save.mock.calls[1][0].title).toBe("Corrected"); expect(save.mock.calls[1][0].requestKey).not.toBe(save.mock.calls[0][0].requestKey);
});

it("does not lose a possibly committed attempt when the retry receives an auth error", async () => {
  const { result } = renderHook(() => useCreationAttempt<{ title: string }>());
  const save = vi.fn().mockRejectedValueOnce(new TypeError("Lost 201")).mockRejectedValueOnce(Object.assign(new Error("Sign in"), { status: 401 })).mockResolvedValue({});
  for (let i = 0; i < 2; i++) await act(async () => { await expect(result.current.execute(() => ({ title: `Attempt ${i}` }), save)).rejects.toThrow(); });
  expect(result.current.locked).toBe(true);
  await act(async () => { await result.current.execute(() => ({ title: "Ignored" }), save); });
  expect(save.mock.calls[2][0]).toEqual(save.mock.calls[0][0]);
});
