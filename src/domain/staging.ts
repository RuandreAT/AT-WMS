/**
 * Whole-pallet staging for production.
 *
 * A production pick moves the whole pallet to staging and the LPN never changes: one label per
 * pallet, whatever is taken from it. Each order holds a reservation on the pallet for what it
 * still needs; the operator enters the quantity actually added at the tank. When no order needs
 * the pallet any more, it goes back to normal stock with a putaway task to take it back to
 * storage, still on the same LPN.
 */
import type { ClientSession, ObjectId } from "mongodb";
import { col } from "@/db/collections";
import type { LpnDoc, LpnReservation } from "@/db/types";
import { round3, siteSettings, type Ctx } from "./context";
import { createPutawayTasks } from "./receiving";

/** What this order still has reserved on the pallet. Reads the older single-order field too. */
export function ownReservation(lpn: Pick<LpnDoc, "reservations" | "reservedFor" | "allocatedQty">, refId: ObjectId): number {
  const mine = lpn.reservations?.find((r) => r.refId.equals(refId));
  if (mine) return mine.qty;
  // Picked before whole-pallet staging: the pallet was held for one order only.
  if (!lpn.reservations?.length && lpn.reservedFor?.refId.equals(refId)) return lpn.allocatedQty;
  return 0;
}

/** The reservations after this order's share changes by `delta` (negative to release). */
export function withReservation(lpn: Pick<LpnDoc, "reservations" | "reservedFor" | "allocatedQty">, r: Omit<LpnReservation, "qty">, delta: number): LpnReservation[] {
  const list: LpnReservation[] = (lpn.reservations ?? []).map((x) => ({ ...x }));
  if (!list.length && lpn.reservedFor && lpn.reservedFor.refType === "PRODUCTION_ORDER" && lpn.allocatedQty > 0) {
    list.push({ refType: "PRODUCTION_ORDER", refId: lpn.reservedFor.refId, refCode: lpn.reservedFor.refCode, qty: lpn.allocatedQty });
  }
  const mine = list.find((x) => x.refId.equals(r.refId));
  if (mine) mine.qty = round3(Math.max(0, mine.qty + delta));
  else if (delta > 0) list.push({ ...r, qty: round3(delta) });
  return list.filter((x) => x.qty > 0);
}

/** Staged pallets held for an order (whole-pallet reservations, or the older single-order field). */
export function stagedForFilter(refId: ObjectId) {
  return { status: "STAGED" as const, $or: [{ "reservations.refId": refId }, { "reservedFor.refId": refId }] };
}

/**
 * Lets go of an order's reservation on staged pallets: all of them, or only `lpnIds`. A pallet
 * no other order is holding goes back to stock, with a putaway task back to storage if it is
 * standing in staging. Returns the LPN codes sent back.
 */
export async function releaseStaged(
  ctx: Ctx,
  order: { refId: ObjectId; refCode: string },
  session: ClientSession,
  opts: { lpnIds?: ObjectId[] } = {},
): Promise<string[]> {
  const c = col(ctx.db);
  const filter = opts.lpnIds ? { ...stagedForFilter(order.refId), _id: { $in: opts.lpnIds } } : stagedForFilter(order.refId);
  const lpns = await c.lpns.find(filter, { session }).toArray();
  const returned: string[] = [];
  const now = new Date();
  for (const lpn of lpns) {
    const own = ownReservation(lpn, order.refId);
    const reservations = withReservation(lpn, { refType: "PRODUCTION_ORDER", ...order }, -own);
    const allocatedQty = round3(Math.max(0, lpn.allocatedQty - own));
    if (reservations.length) {
      // Another order is still waiting for this pallet: it stays in staging for them.
      const next = reservations[0];
      await c.lpns.updateOne(
        { _id: lpn._id },
        { $set: { reservations, allocatedQty, reservedFor: { refType: next.refType, refId: next.refId, refCode: next.refCode }, updatedAt: now }, $inc: { version: 1 } },
        { session },
      );
      continue;
    }
    await c.lpns.updateOne(
      { _id: lpn._id },
      { $set: { status: lpn.qty > 0 ? "STORED" : lpn.status, reservations: [], reservedFor: null, allocatedQty: Math.min(allocatedQty, lpn.qty), updatedAt: now }, $inc: { version: 1 } },
      { session },
    );
    if (lpn.qty <= 0) continue;
    returned.push(lpn.code);
    const location = await c.locations.findOne({ _id: lpn.locationId }, { session });
    if (location?.type !== "STAGING") continue;
    const already = await c.tasks.countDocuments({ lpnId: lpn._id, type: { $in: ["PUTAWAY", "MOVE"] }, status: { $in: ["OPEN", "IN_PROGRESS"] } }, { session });
    if (already) continue;
    const [item, lot] = await Promise.all([c.items.findOne({ _id: lpn.itemId }, { session }), c.lots.findOne({ _id: lpn.lotId }, { session })]);
    if (!item || !lot) continue;
    const settings = await siteSettings(ctx, session);
    await createPutawayTasks(ctx, [{ ...lpn, status: "STORED" }], item, lot, settings, { refType: "PRODUCTION_ORDER", refId: order.refId, refCode: order.refCode }, session);
  }
  return returned;
}
