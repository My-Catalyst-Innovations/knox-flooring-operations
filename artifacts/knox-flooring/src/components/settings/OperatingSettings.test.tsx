import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OperatingSettings } from "./OperatingSettings";
const mocks=vi.hoisted(() => ({ save: vi.fn(), user: { role: "owner" }, settings: { companyName: "Test Flooring", companyLogoUrl: "https://example.test/original.png", customerAccentColor: "#123456" } }));
vi.mock("@/hooks/use-store", () => ({ useStore: () => ({ settings: mocks.settings, updateSettings: mocks.save }) }));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: mocks.user }) }));
vi.mock("@/lib/file-upload", () => ({ supportedImageTypes: "image/png", fileSrc: (value:string) => value, useStoredFileUpload: () => ({ uploadFile: vi.fn(), isUploading: false }) }));
beforeEach(() => { mocks.save.mockReset().mockResolvedValue(undefined); mocks.user.role="owner"; });
afterEach(cleanup);
it("keeps branding save and its successful feedback beside the edited logo", async () => {
  render(<OperatingSettings />);
  fireEvent.change(screen.getByLabelText("Company logo URL"), { target: { value: "https://example.test/new.png" } });
  fireEvent.click(screen.getByRole("button", { name: "Save customer branding" }));
  await waitFor(() => expect(mocks.save).toHaveBeenCalledWith({ companyLogoUrl: "https://example.test/new.png", customerAccentColor: "#123456" }));
  const status=await screen.findByRole("status");
  expect(status).toHaveTextContent("Customer branding saved");
  expect(status.parentElement).toContainElement(screen.getByRole("button", { name: "Save customer branding" }));
});
it.each(["http://example.test/unsafe.png", "javascript:alert(1)"])("rejects unsafe logo %s without a save and displays local error", async value => {
  render(<OperatingSettings />);
  fireEvent.change(screen.getByLabelText("Company logo URL"), { target: { value } });
  fireEvent.click(screen.getByRole("button", { name: "Save customer branding" }));
  const alert=await screen.findByRole("alert");
  expect(alert).toHaveTextContent("secure HTTPS");
  expect(alert.parentElement).toContainElement(screen.getByRole("button", { name: "Save customer branding" }));
  expect(mocks.save).not.toHaveBeenCalled();
});
it("does not expose owner branding controls to Operations", () => { mocks.user.role="operations"; render(<OperatingSettings />); expect(screen.queryByRole("button", { name: "Save customer branding" })).not.toBeInTheDocument(); });
