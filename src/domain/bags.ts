/**
 * Bag labels. A pallet of bags keeps one LPN; every bag on it gets a small label with the same
 * LPN and its own bag number, "LPN-AUDB-00000003-B07". Scanning a bag at the tank adds one bag
 * (the pallet's bag weight) and marks that bag as used, so the same bag cannot be counted twice.
 * Scanning the pallet label instead needs the quantity typed in.
 */
import type { ContainerTypeDoc, LpnDoc } from "@/db/types";

const BAG = /^(LPN-[A-Z0-9]{3,6}-[0-9]{8})-B([0-9]{1,3})$/;

export function parseBagCode(raw: string): { lpnCode: string; bag: number | null } {
  const code = raw.trim().toUpperCase().replace(/^\]C1/, "");
  const m = BAG.exec(code);
  return m ? { lpnCode: m[1], bag: Number(m[2]) } : { lpnCode: code, bag: null };
}

export const bagCode = (lpnCode: string, bag: number) => `${lpnCode}-B${String(bag).padStart(2, "0")}`;

/** The weight of one bag on this pallet, when the pallet is bags of a fixed size. */
export function bagQty(lpn: Pick<LpnDoc, "uom">, container: Pick<ContainerTypeDoc, "capacity" | "uom" | "isBulk"> | null | undefined): number | null {
  if (!container || container.isBulk || !(container.capacity > 0) || container.uom !== lpn.uom) return null;
  return container.capacity;
}

/** How many bags the pallet started with: bags still on it plus those already used. */
export function bagsOnPallet(lpn: Pick<LpnDoc, "units" | "bagsUsed">): number {
  return (lpn.units ?? 0) + (lpn.bagsUsed?.length ?? 0);
}
