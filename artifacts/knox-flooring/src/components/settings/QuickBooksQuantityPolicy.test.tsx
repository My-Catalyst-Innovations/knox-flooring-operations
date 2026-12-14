import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { QuickBooksQuantityPolicySettings } from "./QuickBooksQuantityPolicy";

const { fetch } = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("@workspace/api-client-react", () => ({ customFetch: fetch }));

const policy = {
  connectionId: "connection", realmId: "111", environment: "sandbox", mode: "unreviewed", revision: 0, reviewedAt: null,
  mappings: [], inventoryMappings: 0, unverifiedMappings: 0,
};
const mapping = { productId: "product", sku: "TILE-1", name: "Floor tile", itemId: "35", itemType: "Inventory", active: true, compatibleWithWorksOnly: false };

function mount(onChanged = vi.fn()) {
  return { ...render(<QuickBooksQuantityPolicySettings realmId="111" environment="sandbox" refreshKey={0} onChanged={onChanged} />), onChanged };
}
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it("offers Off as an unsaved draft and requires a reviewed company-scoped save", async () => {
  fetch.mockResolvedValueOnce(policy).mockResolvedValueOnce({ ...policy, mode: "works_only", revision: 1, reviewedAt: "2026-12-14T12:00:00Z" });
  const { onChanged } = mount();
  expect(await screen.findByRole("radio", { name: /Off —/ })).toBeChecked();
  expect(screen.getByText(/Off is a draft suggestion/)).toBeVisible();
  expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/quickbooks/quantity-policy", { responseType: "json" });
  fireEvent.click(screen.getByRole("button", { name: "Save company quantity choice" }));
  await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/quickbooks/quantity-policy", {
    method: "PUT", body: JSON.stringify({ connectionId: "connection", mode: "works_only", expectedRevision: 0 }), responseType: "json",
  }));
  expect(await screen.findByText("Saved: Track inventory quantities in QuickBooks is Off for this company.")).toBeVisible();
  expect(onChanged).toHaveBeenLastCalledWith(expect.objectContaining({ mode: "works_only", revision: 1 }));
  expect(screen.getByText(/Works physical stock remains active/)).toBeVisible();
});

it("previews existing Inventory and unverified conflicts before Off and preserves the review on product links", async () => {
  fetch.mockResolvedValue({ ...policy, mode: "qbo_quantities", revision: 2, mappings: [mapping, { ...mapping, productId: "unknown", sku: "UNK-1", itemType: null, active: false }], inventoryMappings: 1, unverifiedMappings: 1 });
  mount();
  fireEvent.click(await screen.findByRole("radio", { name: /Off —/ }));
  const preview = screen.getByLabelText("Stock tracking preview");
  expect(within(preview).getByText(/2 existing product link\(s\) must be reviewed/)).toBeVisible();
  expect(within(preview).getByText(/Use Import & reconcile on this page to choose an existing active Non-inventory or Service item/)).toBeVisible();
  expect(within(preview).getByText(/Inventory · Tracks quantities in QuickBooks/)).toBeVisible();
  expect(within(preview).getByText(/Type unverified · Inactive or unverified · Quantity effect unverified/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Save company quantity choice" })).toBeDisabled();
  const productLink = within(preview).getAllByRole("link", { name: "Open Works product (new tab)" })[0];
  expect(productLink).toHaveAttribute("href", "/inventory?q=TILE-1");
  expect(productLink).toHaveAttribute("target", "_blank");
  expect(productLink).toHaveAttribute("rel", "noopener noreferrer");
  expect(fetch.mock.calls.some(([, options]) => options?.method === "PUT")).toBe(false);
});

it("reloads reviewed NonInventory links while retaining the chosen Off draft", async () => {
  fetch.mockResolvedValueOnce({ ...policy, mode: "qbo_quantities", revision: 2, mappings: [mapping], inventoryMappings: 1 })
    .mockResolvedValueOnce({ ...policy, mode: "qbo_quantities", revision: 2, mappings: [{ ...mapping, itemType: "NonInventory", compatibleWithWorksOnly: true }] });
  mount();
  fireEvent.click(await screen.findByRole("radio", { name: /Off —/ }));
  expect(screen.getByRole("button", { name: "Save company quantity choice" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Refresh setting" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Save company quantity choice" })).toBeEnabled());
  expect(screen.getByRole("radio", { name: /Off —/ })).toBeChecked();
  expect(screen.getByText(/Non-inventory · Not tracked in QuickBooks/)).toBeInTheDocument();
  expect(screen.getByText(/Unlinked products still need an approved Non-inventory or Service link/)).toBeVisible();
});

it("does not enable quantity tools or claim a save after a rejected or unverifiable policy response", async () => {
  fetch.mockResolvedValueOnce({ ...policy, mode: "works_only", revision: 3 })
    .mockRejectedValueOnce(new Error("The company policy changed. Reload and review again."));
  const { onChanged } = mount();
  fireEvent.click(await screen.findByRole("radio", { name: /On —/ }));
  fireEvent.click(screen.getByRole("button", { name: "Save company quantity choice" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("The company policy changed");
  expect(screen.queryByText(/^Saved: Track/)).not.toBeInTheDocument();
  expect(screen.queryByText(/Saved Off: Works physical stock remains active/)).not.toBeInTheDocument();
  expect(screen.getByText(/inventory tools remain paused/)).toBeVisible();
  expect(onChanged).toHaveBeenLastCalledWith(undefined);
});

it("holds inventory tools when the policy belongs to another company or cannot be loaded", async () => {
  fetch.mockResolvedValueOnce({ ...policy, realmId: "other", mode: "qbo_quantities" }).mockRejectedValueOnce(new Error("Policy unavailable"));
  const { onChanged } = mount();
  expect(await screen.findByRole("alert")).toHaveTextContent("connected QuickBooks company changed");
  expect(screen.queryByRole("button", { name: "Save company quantity choice" })).not.toBeInTheDocument();
  expect(onChanged).toHaveBeenLastCalledWith(undefined);
  fireEvent.click(screen.getByRole("button", { name: "Refresh setting" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Policy unavailable");
  expect(onChanged).toHaveBeenLastCalledWith(undefined);
});
