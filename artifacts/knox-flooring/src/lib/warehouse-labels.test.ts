import { expect, it } from "vitest";
import { BitArray, Code128Reader } from "@zxing/library";
import {
  code128,
  locationBarcode,
  pieceBarcode,
  readLocationBarcode,
  readPieceBarcode,
} from "./warehouse-labels";

it("encodes the known Code 128 set C start, checksum and stop with a quiet zone", () => {
  const barcode = code128("123456")!;
  // Start C, 12, 34, 56, then (105 + 12 + 2*34 + 3*56) mod 103 = 44.
  expect(barcode.modules).toBe(
    "11010011100" +
      "10110011100" +
      "10001011000" +
      "11100010110" +
      "10001101110" +
      "1100011101011",
  );
  expect(barcode.width).toBe(barcode.modules.length + 24);
  expect(barcode.path).toMatch(/^M12 0/);
  expect(code128("\n")).toBeNull();
});

it("round-trips stable warehouse and bin IDs, and preserves a piece's full label", () => {
  expect(
    readLocationBarcode(
      ` ${locationBarcode({ kind: "warehouse", id: "warehouse-1" })}\r\n`,
    ),
  ).toEqual({ kind: "warehouse", id: "warehouse-1" });
  expect(
    readLocationBarcode(locationBarcode({ kind: "bin", id: "bin-42" })),
  ).toEqual({ kind: "bin", id: "bin-42" });
  expect(readLocationBarcode(pieceBarcode("Roll 01/A_5"))).toBeNull();
  expect(code128(pieceBarcode(`A${"b".repeat(79)}`))).not.toBeNull();
});


it("recognizes actual supported piece labels without accepting damaged prefixes, unrelated formats or extra punctuation", () => {
  for (const label of ["CW-UAT-20261129-CUT-01", "Roll 01/A_5", `A${"b".repeat(79)}`]) {
    expect(readPieceBarcode(` ${pieceBarcode(label)} `)).toBe(label);
  }
  expect(readPieceBarcode("piece:Business-Cut.2")).toBe("Business-Cut.2");
  for (const value of ['9286081668433', 'P"!"B:$Q-UAT-20261126-CUT !1', 'PIECE:', 'PIECE:CUT:01', 'PIECE:../outside', `PIECE:${"a".repeat(81)}`, 'WH:warehouse-1', 'PIECE:A\nB']) {
    expect(readPieceBarcode(value)).toBeNull();
  }
});

it("keeps the intended and long business-label Code128 symbols independently decodable", () => {
  for (const value of [pieceBarcode("CW-UAT-20261129-CUT-01"), pieceBarcode(`A${"b".repeat(79)}`), "BIN:550e8400-e29b-41d4-a716-446655440000"]) {
    const barcode = code128(value)!;
    const row = new BitArray(barcode.width);
    for (let i = 0; i < barcode.modules.length; i++) if (barcode.modules[i] === "1") row.set(i + 12);
    expect(new Code128Reader().decodeRow(0, row).getText()).toBe(value);
  }
});
