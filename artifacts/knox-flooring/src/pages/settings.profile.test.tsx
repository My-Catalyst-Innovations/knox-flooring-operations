import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const fixture = vi.hoisted(() => ({ save: vi.fn(), toast: vi.fn(), settings: {
  companyName: "Practice Company", phone: "", email: "office@example.test", website: "", address: "",
  ownerName: "Practice Owner", ownerRole: "Owner", leadStages: ["New"], defaultWasteFactor: 10,
  commissionBasis: "Gross Profit", defaultCommissionRate: 5,
} }));
vi.mock("@/hooks/use-store", () => ({ useStore: () => ({ settings: fixture.settings, updateSettings: fixture.save }) }));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ changePassword: vi.fn() }) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: fixture.toast }) }));
vi.mock("@/components/settings/QuickBooksSettings", () => ({ QuickBooksSettings: () => null }));
vi.mock("@/components/settings/OutlookSettings", () => ({ OutlookSettings: () => null }));
vi.mock("@/components/settings/MicrosoftFilesSettings", () => ({ MicrosoftFilesSettings: () => null }));
vi.mock("@/components/settings/DemoSettings", () => ({ DemoSettings: () => null }));
vi.mock("@/components/settings/OperatingSettings", () => ({ OperatingSettings: () => null }));
vi.mock("@/components/settings/StaffAccess", () => ({ StaffAccess: () => null }));
vi.mock("@/components/settings/CompanySetup", () => ({ CompanySetup: () => null }));
import Settings from "./settings";
beforeEach(() => { fixture.save.mockReset().mockResolvedValue(undefined); fixture.toast.mockClear(); });
afterEach(cleanup);
describe("company profile edit (SET-08)", () => {
  it("validates the dedicated review URL and saves its exact valid value", async () => {
    render(<Settings />);
    const field = screen.getByLabelText("Customer review URL");
    fireEvent.change(field, { target: { value: "https://user:password@reviews.example.test/form" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Profile" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("complete HTTPS customer review URL");
    expect(fixture.save).not.toHaveBeenCalled();
    const url = "https://reviews.example.test/review?place=AbC%2F123#write";
    fireEvent.change(field, { target: { value: ` ${url} ` } });
    fireEvent.click(screen.getByRole("button", { name: "Save Profile" }));
    await waitFor(() => expect(fixture.save).toHaveBeenCalledWith(expect.objectContaining({ customerReviewUrl: url })));
  });
  it("shows actionable validation and retains invalid input without claiming save", async () => {
    render(<Settings />);
    fireEvent.change(screen.getByLabelText("Company Name"), { target: { value: "  " } });
    fireEvent.click(screen.getByRole("button", { name: "Save Profile" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Enter a company name");
    expect(fixture.save).not.toHaveBeenCalled();
    expect(fixture.toast).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Company Name"), { target: { value: "Practice Company" } });
    fireEvent.change(screen.getByLabelText("Email", { exact: true }), { target: { value: "invalid" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Profile" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("valid company contact email"));
    expect(fixture.save).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Email", { exact: true })).toHaveValue("invalid");
  });
  it("sends trimmed valid profile and retains a rejected draft for correction", async () => {
    fixture.save.mockRejectedValueOnce(new Error("Could not save. Retry."));
    render(<Settings />);
    fireEvent.change(screen.getByLabelText("Company Name"), { target: { value: " Updated Practice Company " } });
    fireEvent.click(screen.getByRole("button", { name: "Save Profile" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not save. Retry.");
    expect(fixture.save).toHaveBeenCalledWith(expect.objectContaining({ companyName: "Updated Practice Company" }));
    expect(screen.getByLabelText("Company Name")).toHaveValue(" Updated Practice Company ");
    expect(fixture.toast).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Save Profile" }));
    await waitFor(() => expect(fixture.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Profile saved" })));
  });
  it("does not silently drop blank pipeline stages and retains an occupied-stage refusal", async () => {
    render(<Settings />);
    fireEvent.click(screen.getByRole("button", { name: "Add Stage" }));
    fireEvent.click(screen.getByRole("button", { name: "Save Stages" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Every stage needs a name");
    expect(fixture.save).not.toHaveBeenCalled();
    const inputs = screen.getAllByPlaceholderText("Stage name");
    fireEvent.change(inputs[1], { target: { value: "new" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Stages" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("unique"));
    fixture.save.mockRejectedValueOnce(new Error("Move existing leads before removing or renaming these stages: New (2)."));
    fireEvent.change(inputs[0], { target: { value: "Renamed" } });
    fireEvent.change(inputs[1], { target: { value: "Other" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Stages" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Move existing leads"));
    expect(screen.getAllByPlaceholderText("Stage name")[0]).toHaveValue("Renamed");
    expect(fixture.toast).not.toHaveBeenCalled();
  });
});
