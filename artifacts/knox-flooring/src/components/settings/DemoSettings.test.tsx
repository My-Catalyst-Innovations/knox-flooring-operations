import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DemoSettings } from "./DemoSettings";
const api = vi.hoisted(() => vi.fn());
vi.mock("@workspace/api-client-react", () => ({ customFetch: api }));
beforeEach(() => { api.mockReset(); });
afterEach(cleanup);
it("links to the one personal reset entrypoint and states the incomplete restoration capability", async () => {
  api.mockResolvedValue({ progressReset: { available: true, scope: "self", entrypoint: "training_center" }, restoration: { available: false, reason: "Scenario and factory restoration are not available. No business data will be changed." } });
  const opened = vi.fn(); window.addEventListener("knox:demo-center", opened);
  render(<DemoSettings />);
  const launcher = await screen.findByRole("button", { name: "Open Training Center" });
  expect(screen.getByText(/clear only your mission progress/)).toBeVisible();
  expect(screen.getByText(/Scenario and factory restoration are not available/)).toBeVisible();
  expect(screen.queryByRole("button", { name: /Factory reset|Reset demo progress|Reset my training/ })).toBeNull();
  fireEvent.click(launcher); expect(opened).toHaveBeenCalledTimes(1);
  expect(api).toHaveBeenCalledTimes(1);
  window.removeEventListener("knox:demo-center", opened);
});
it("does not offer a reset when the server denies practice capability", async () => {
  api.mockRejectedValue(new Error("Practice workspace required")); render(<DemoSettings />);
  await waitFor(() => expect(api).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole("button")).toBeNull();
});
