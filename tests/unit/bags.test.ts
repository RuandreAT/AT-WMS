import { describe, expect, it } from "vitest";
import { bagCode, bagQty, bagsOnPallet, parseBagCode } from "@/domain/bags";

describe("bag labels", () => {
  it("reads a bag label and a plain pallet label", () => {
    expect(parseBagCode("lpn-audb-00000003-b07")).toEqual({ lpnCode: "LPN-AUDB-00000003", bag: 7 });
    expect(parseBagCode("]C1LPN-AUDB-00000003-B120")).toEqual({ lpnCode: "LPN-AUDB-00000003", bag: 120 });
    expect(parseBagCode(" LPN-AUDB-00000003 ")).toEqual({ lpnCode: "LPN-AUDB-00000003", bag: null });
    expect(parseBagCode("LPN-AUDB-00000003-X07").bag).toBeNull();
  });

  it("writes bag codes that read back", () => {
    expect(bagCode("LPN-AUDB-00000003", 7)).toBe("LPN-AUDB-00000003-B07");
    expect(parseBagCode(bagCode("LPN-AUDB-00000003", 40))).toEqual({ lpnCode: "LPN-AUDB-00000003", bag: 40 });
  });

  it("knows the bag weight only for fixed-size bags in the pallet's unit", () => {
    expect(bagQty({ uom: "kg" }, { capacity: 25, uom: "kg", isBulk: false })).toBe(25);
    expect(bagQty({ uom: "kg" }, { capacity: 1000, uom: "kg", isBulk: true })).toBeNull();
    expect(bagQty({ uom: "kg" }, { capacity: 200, uom: "L", isBulk: false })).toBeNull();
    expect(bagQty({ uom: "kg" }, null)).toBeNull();
  });

  it("counts the bags a pallet started with", () => {
    expect(bagsOnPallet({ units: 38, bagsUsed: [3, 7] })).toBe(40);
    expect(bagsOnPallet({ units: null })).toBe(0);
  });
});
