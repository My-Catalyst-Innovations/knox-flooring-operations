import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { EnabledSandboxStockItems } from "./SandboxStockItems";

const { query, capability } = vi.hoisted(() => ({
  query: vi.fn(), capability: { enabled: true, realmId: "111", environment: "sandbox" },
}));
vi.mock("@/lib/operations", () => ({
  operation: vi.fn(),
  useOperation: (path: string, roles: string[]) => {
    query(path, roles);
    return { data: path === "/products" ? [] : capability };
  },
}));
afterEach(() => { cleanup(); vi.clearAllMocks(); capability.enabled = true; capability.realmId = "111"; capability.environment = "sandbox"; });

it("offers the sandbox Inventory creator only for the exact enabled sandbox company", () => {
  render(<EnabledSandboxStockItems connectionId="connection" realmId="111" accounts={[]} />);
  expect(screen.getByText("Sandbox inventory items")).toBeVisible();
  expect(query).toHaveBeenCalledWith("/quickbooks/sandbox-stock-items/capabilities", ["owner"]);
});

it.each(["disabled", "foreign realm", "foreign environment"])("keeps the creator hidden for %s capabilities", (condition) => {
  if (condition === "disabled") capability.enabled = false;
  if (condition === "foreign realm") capability.realmId = "other";
  if (condition === "foreign environment") capability.environment = "production";
  render(<EnabledSandboxStockItems connectionId="connection" realmId="111" accounts={[]} />);
  expect(screen.queryByText("Sandbox inventory items")).not.toBeInTheDocument();
  expect(query).not.toHaveBeenCalledWith("/products", ["owner"]);
});
