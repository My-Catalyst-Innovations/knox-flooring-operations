import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { productIdForCode } from "./inventory-product-code";

vi.mock("@workspace/db", async () => ({ ...(await import("../../../../lib/db/src/schema/index")), db: {} }));
const execute = vi.fn();
const reader = { execute } as unknown as Parameters<typeof productIdForCode>[0];

describe("exact inventory code identity", () => {
  beforeEach(() => execute.mockReset());
  it("keeps leading zeroes and treats input as parameters across every matching source", async () => {
    execute.mockResolvedValue({ rows: [{ productId: "matched" }] });
    expect(await productIdForCode(reader, "  001234567890  ")).toBe("matched");
    const query = new PgDialect().sqlToQuery(execute.mock.calls[0][0]);
    expect(query.params).toEqual(["001234567890", "001234567890", "001234567890"]);
    expect(query.sql).not.toContain("001234567890");
    expect(query.sql).not.toMatch(/\bLIKE\b/i);
  });
  it("refuses unknown codes and cross-product ambiguous mappings", async () => {
    execute.mockResolvedValueOnce({ rows: [] });
    await expect(productIdForCode(reader, "unmapped")).rejects.toMatchObject({ status: 409, message: expect.stringContaining("no catalog match") });
    execute.mockResolvedValueOnce({ rows: [{ productId: "one" }, { productId: "two" }] });
    await expect(productIdForCode(reader, "shared")).rejects.toMatchObject({ status: 409, message: expect.stringContaining("multiple products") });
  });
  it("rejects empty, control-character and oversized payloads before accessing the catalog", async () => {
    for (const code of [" ", "SKU\0OTHER", "A".repeat(513)])
      await expect(productIdForCode(reader, code)).rejects.toMatchObject({ status: 400 });
    expect(execute).not.toHaveBeenCalled();
  });
});
