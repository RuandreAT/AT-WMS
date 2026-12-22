/**
 * Allocation into pick tasks, and the pick scan. Shared by production orders (pick raw
 * materials to production staging) and sales orders (pick finished goods to dispatch).
 *
 * Reservations: allocating puts `allocatedQty` on the suggested LPN. A picked quantity is moved
 * (whole LPN) or split off (part LPN) into the staging location, status STAGED, reserved for
 * the order. The QC gate runs on the scanned LPN before anything happens.
 */
import { ObjectId, type ClientSession } from "mongodb";
import { withTransaction } from "@/db/client";
import { col } from "@/db/collections";
import type { LpnDoc, ProductionOrderDoc, SalesOrderDoc, TaskDoc, Uom } from "@/db/types";
import { candidatesFor, fefoSelect } from "./allocation";
import { codes } from "./codes";
import { audit, DomainError, ledger, notFound, requirePerm, round3, siteSettings, stamp, type Ctx } from "./context";
import { splitInTxn } from "./inventory";
import { assertUsable, evaluateGate, loadForGate } from "./qc-gate";
import { withReservation } from "./staging";

export interface AllocationRequest {
  refType: "PRODUCTION_ORDER" | "SALES_ORDER";
  refId: ObjectId;
  refCode: string;
  lineNo: number;
  itemId: ObjectId;
  itemCode: string;
  itemName: string;
  qty: number;
  uom: Uom;
  toLocationId: ObjectId;
  toLocationCode: string;
  priority?: number;
}

/** Reserves stock FEFO and creates pick tasks. Returns what could not be found. */
export async function allocateToTasks(ctx: Ctx, req: AllocationRequest, session: ClientSession): Promise<{ allocated: number; short: number; tasks: number }> {
  if (req.qty <= 0) return { allocated: 0, short: 0, tasks: 0 };
  const c = col(ctx.db);
  const candidates = await candidatesFor(ctx, req.itemId, { session, locationTypes: req.refType === "SALES_ORDER" ? ["FG"] : undefined });
  const { allocations, short } = fefoSelect(candidates, req.qty);
  if (!allocations.length) return { allocated: 0, short, tasks: 0 };
  const taskCodes = await codes.tasks(ctx, allocations.length, session);
  const now = new Date();
  for (const a of allocations) {
    const res = await c.lpns.updateOne(
      { _id: a.lpnId, $expr: { $gte: [{ $subtract: ["$qty", "$allocatedQty"] }, a.qty - 1e-9] } },
      { $inc: { allocatedQty: a.qty, version: 1 }, $set: { updatedAt: now } },
      { session },
    );
    if (!res.modifiedCount) throw new DomainError("CONFLICT", "Stock changed while allocating. Please try again.", 409);
  }
  await c.tasks.insertMany(
    allocations.map((a, i) => ({
      _id: new ObjectId(),
      siteId: ctx.site._id,
      code: taskCodes[i],
      type: "PICK" as const,
      status: "OPEN" as const,
      priority: req.priority ?? 2,
      refType: req.refType,
      refId: req.refId,
      refCode: req.refCode,
      refLineNo: req.lineNo,
      itemId: req.itemId,
      itemCode: req.itemCode,
      itemName: req.itemName,
      lotId: a.lotId,
      lotCode: a.lotCode,
      lpnId: a.lpnId,
      lpnCode: a.lpnCode,
      qty: a.qty,
      qtyDone: 0,
      uom: req.uom,
      fromLocationId: a.locationId,
      fromLocationCode: a.locationCode,
      toLocationId: req.toLocationId,
      toLocationCode: req.toLocationCode,
      assignedTo: null,
      completedBy: null,
      createdAt: now,
      updatedAt: now,
    })),
    { session },
  );
  const allocated = round3(allocations.reduce((s, a) => s + a.qty, 0));
  return { allocated, short, tasks: allocations.length };
}

/** Releases what is left of a task's reservation and closes it. */
export async function cancelPickTaskInTxn(ctx: Ctx, task: TaskDoc, session: ClientSession): Promise<number> {
  const remaining = round3((task.qty ?? 0) - task.qtyDone);
  if (remaining > 0 && task.lpnId) {
    await col(ctx.db).lpns.updateOne(
      { _id: task.lpnId },
      [{ $set: { allocatedQty: { $max: [0, { $round: [{ $subtract: ["$allocatedQty", remaining] }, 3] }] }, updatedAt: new Date(), version: { $add: ["$version", 1] } } }],
      { session },
    );
  }
  await col(ctx.db).tasks.updateOne({ _id: task._id }, { $set: { status: "CANCELLED", updatedAt: new Date() } }, { session });
  return Math.max(0, remaining);
}

export interface PickInput {
  taskId: string;
  lpnCode: string;
  qty?: number | null;
  toLocationCode?: string | null;
}

export interface PickResult {
  pickedLpnCode: string;
  qty: number;
  uom: Uom;
  split: boolean;
  taskDone: boolean;
  warnings: string[];
}

/**
 * The pick scan. The QC gate decides first; if it blocks, the attempt is logged and nothing
 * changes. Then the picked quantity goes to the order's staging location.
 */
export async function confirmPick(ctx: Ctx, input: PickInput): Promise<PickResult> {
  requirePerm(ctx, "pick");
  const c = col(ctx.db);
  if (!ObjectId.isValid(input.taskId)) throw notFound("Task");
  const task = await c.tasks.findOne({ _id: new ObjectId(input.taskId), siteId: ctx.site._id });
  if (!task || task.type !== "PICK") throw notFound("Pick task");
  if (task.status === "DONE" || task.status === "CANCELLED") throw new DomainError("TASK_CLOSED", `Task ${task.code} is already closed`, 409);
  const remaining = round3((task.qty ?? 0) - task.qtyDone);

  // ---- gate, outside the transaction so a blocked attempt is always recorded
  const loaded = await loadForGate(ctx, input.lpnCode);
  const same = !!task.lpnId && loaded.lpn._id.equals(task.lpnId);
  const settings = await siteSettings(ctx);
  const warnings: string[] = [];
  if (!same && !settings.allowLotSubstitution) {
    throw new DomainError("WRONG_LPN", `Scan ${task.lpnCode}. This site does not allow picking a different pallet.`, 409);
  }
  // Production takes whole pallets: one already in this order's staging (picked for another
  // order) is picked where it stands. The gate still checks QC, holds and expiry.
  const wholePallet = task.refType === "PRODUCTION_ORDER";
  const alreadyStaged = wholePallet && loaded.lpn.status === "STAGED";
  if (alreadyStaged && task.toLocationId && !loaded.lpn.locationId.equals(task.toLocationId)) {
    throw new DomainError("LPN_STAGED_ELSEWHERE", `${loaded.lpn.code} is in ${loaded.lpn.locationCode} for ${loaded.lpn.reservedFor?.refCode ?? "another order"}. Pick it once it is back in storage.`, 409);
  }
  await assertUsable(ctx, loaded, {
    action: alreadyStaged ? "CONSUME" : "PICK",
    expectedItemIds: [task.itemId!],
    requiredQty: Math.min(remaining, loaded.lpn.qty),
    ownAllocation: same ? remaining : 0,
  });
  if (!same && task.lotId && !loaded.lot._id.equals(task.lotId)) {
    const suggested = await c.lots.findOne({ _id: task.lotId });
    if (suggested?.expiryDate && loaded.lot.expiryDate && loaded.lot.expiryDate > suggested.expiryDate) {
      warnings.push(`FEFO: batch ${suggested.code} expires first. You picked ${loaded.lot.code}.`);
    }
  }

  return withTransaction(ctx.db, async (session) => {
    const t = await c.tasks.findOne({ _id: task._id }, { session });
    if (!t || t.status === "DONE" || t.status === "CANCELLED") throw new DomainError("TASK_CLOSED", "This task was closed by someone else", 409);
    const rem = round3((t.qty ?? 0) - t.qtyDone);
    const lpn = await c.lpns.findOne({ _id: loaded.lpn._id }, { session });
    const lot = await c.lots.findOne({ _id: loaded.lot._id }, { session });
    if (!lpn || !lot) throw notFound("LPN");
    // Re-check on fresh data inside the transaction: nothing slips through between scan and save.
    const staged = wholePallet && lpn.status === "STAGED";
    const recheck = evaluateGate({ lpn, lot, location: loaded.location }, { siteId: ctx.site._id, action: staged ? "CONSUME" : "PICK", expectedItemIds: [t.itemId!] });
    if (!recheck.ok) throw new DomainError(recheck.code, recheck.message, 409);

    const own = t.lpnId && lpn._id.equals(t.lpnId) ? rem : 0;
    const free = round3(lpn.qty - lpn.allocatedQty + own);
    const qty = round3(Math.min(input.qty ?? rem, rem, free));
    if (!(qty > 0)) throw new DomainError("INSUFFICIENT_QTY", `${lpn.code} has nothing free to pick`, 409);

    const dest = input.toLocationCode
      ? await c.locations.findOne({ siteId: ctx.site._id, code: input.toLocationCode.trim().toUpperCase() }, { session })
      : await c.locations.findOne({ _id: t.toLocationId! }, { session });
    if (!dest) throw new DomainError("LOCATION_NOT_FOUND", "Destination location not found", 404);
    if (t.toLocationId && !dest._id.equals(t.toLocationId)) {
      throw new DomainError("WRONG_DESTINATION", `Take it to ${t.toLocationCode}, not ${dest.code}`, 409);
    }

    let picked: LpnDoc;
    let split = false;
    if (wholePallet) {
      // The whole pallet goes to staging on its own LPN. This order's share of it is reserved
      // for the tank; the rest stays on the same LPN and comes back to storage afterwards.
      const order = { refType: "PRODUCTION_ORDER" as const, refId: t.refId!, refCode: t.refCode! };
      if (own === 0 && t.lpnId) {
        // A different pallet than suggested: hand back the reservation on the suggested one.
        await c.lpns.updateOne(
          { _id: t.lpnId },
          [{ $set: { allocatedQty: { $max: [0, { $round: [{ $subtract: ["$allocatedQty", qty] }, 3] }] }, version: { $add: ["$version", 1] } } }],
          { session },
        );
      }
      const reservations = withReservation(lpn, order, qty);
      const allocatedQty = round3(lpn.allocatedQty - Math.min(qty, own) + qty);
      const first = reservations[0];
      const res = await c.lpns.updateOne(
        { _id: lpn._id, version: lpn.version },
        {
          $set: {
            status: "STAGED",
            locationId: dest._id,
            locationCode: dest.code,
            allocatedQty: Math.min(allocatedQty, lpn.qty),
            reservations,
            reservedFor: { refType: first.refType, refId: first.refId, refCode: first.refCode },
            updatedAt: new Date(),
          },
          $inc: { version: 1 },
        },
        { session },
      );
      if (!res.modifiedCount) throw new DomainError("CONFLICT", `${lpn.code} changed just now. Scan it again.`, 409);
      picked = { ...lpn, status: "STAGED", locationId: dest._id, locationCode: dest.code };
      if (lpn.qty > qty + 1e-9) warnings.push(`Whole pallet ${lpn.code} (${lpn.qty} ${lpn.uom}) to ${dest.code}: ${qty} ${lpn.uom} is for ${t.refCode}. Enter what goes into the tank when adding it.`);
    } else {
      // Release the reservation this pick uses up.
      if (own > 0) {
        await c.lpns.updateOne({ _id: lpn._id }, { $inc: { allocatedQty: -Math.min(qty, own), version: 1 } }, { session });
        lpn.allocatedQty = round3(lpn.allocatedQty - Math.min(qty, own));
        lpn.version += 1;
      } else if (t.lpnId) {
        await c.lpns.updateOne(
          { _id: t.lpnId },
          [{ $set: { allocatedQty: { $max: [0, { $round: [{ $subtract: ["$allocatedQty", qty] }, 3] }] }, version: { $add: ["$version", 1] } } }],
          { session },
        );
      }

      const reservedFor = { refType: t.refType as "PRODUCTION_ORDER" | "SALES_ORDER", refId: t.refId!, refCode: t.refCode! };
      if (qty + 1e-9 >= lpn.qty) {
        const res = await c.lpns.updateOne(
          { _id: lpn._id, version: lpn.version },
          { $set: { status: "STAGED", locationId: dest._id, locationCode: dest.code, allocatedQty: lpn.qty, reservedFor, updatedAt: new Date() }, $inc: { version: 1 } },
          { session },
        );
        if (!res.modifiedCount) throw new DomainError("CONFLICT", `${lpn.code} changed just now. Scan it again.`, 409);
        picked = { ...lpn, status: "STAGED", locationId: dest._id, locationCode: dest.code };
      } else {
        // Customer orders: the part pallet leaves on its own, so it gets its own LPN and label.
        const child = await splitInTxn(ctx, lpn, qty, session, `Picked for ${t.refCode}`);
        await c.lpns.updateOne(
          { _id: child._id },
          { $set: { status: "STAGED", locationId: dest._id, locationCode: dest.code, allocatedQty: qty, reservedFor }, $inc: { version: 1 } },
          { session },
        );
        picked = { ...child, status: "STAGED", locationId: dest._id, locationCode: dest.code };
        split = true;
      }
    }

    await ledger(
      ctx,
      [
        {
          type: "PICK",
          lpnId: picked._id,
          lpnCode: picked.code,
          lotId: picked.lotId,
          lotCode: picked.lotCode,
          itemId: picked.itemId,
          itemCode: picked.itemCode,
          qtyDelta: 0,
          qtyAfter: wholePallet ? lpn.qty : qty,
          uom: picked.uom,
          fromLocationId: lpn.locationId,
          fromLocationCode: lpn.locationCode,
          toLocationId: dest._id,
          toLocationCode: dest.code,
          statusFrom: lpn.status,
          statusTo: "STAGED",
          refType: t.refType,
          refId: t.refId,
          refCode: t.refCode,
          note: [wholePallet ? `Whole pallet staged; ${qty} ${picked.uom} for ${t.refCode}` : null, ...warnings].filter(Boolean).join(" ") || null,
        },
      ],
      session,
    );

    const qtyDone = round3(t.qtyDone + qty);
    const taskDone = qtyDone + 1e-9 >= (t.qty ?? 0);
    await c.tasks.updateOne(
      { _id: t._id },
      { $set: { qtyDone, status: taskDone ? "DONE" : "IN_PROGRESS", completedBy: taskDone ? stamp(ctx) : null, updatedAt: new Date() } },
      { session },
    );
    if (taskDone && own === 0 && t.lpnId) {
      // The suggested LPN was not used: hand back whatever reservation is left on it.
      const left = round3(rem - qty);
      if (left > 0) await c.lpns.updateOne({ _id: t.lpnId }, [{ $set: { allocatedQty: { $max: [0, { $round: [{ $subtract: ["$allocatedQty", left] }, 3] }] } } }], { session });
    }

    if (t.refType === "PRODUCTION_ORDER") {
      await c.productionOrders.updateOne(
        { _id: t.refId!, "lines.seq": t.refLineNo },
        { $inc: { "lines.$.pickedQty": qty, version: 1 }, $set: { updatedAt: new Date() } },
        { session },
      );
    } else if (t.refType === "SALES_ORDER") {
      await c.salesOrders.updateOne(
        { _id: t.refId!, "lines.lineNo": t.refLineNo },
        { $inc: { "lines.$.pickedQty": qty, version: 1 }, $set: { updatedAt: new Date() } },
        { session },
      );
      const so = await c.salesOrders.findOne({ _id: t.refId! }, { session });
      if (so) {
        const open = await c.tasks.countDocuments({ refId: so._id, type: "PICK", status: { $in: ["OPEN", "IN_PROGRESS"] } }, { session });
        await c.salesOrders.updateOne({ _id: so._id }, { $set: { status: open ? "PICKING" : "PICKED" } }, { session });
      }
    }
    await audit(ctx, { action: "PICKED", entityType: "LPN", entityId: picked._id, entityCode: picked.code, details: { task: t.code, ref: t.refCode, qty, split, lot: picked.lotCode } }, session);
    return { pickedLpnCode: picked.code, qty, uom: picked.uom, split, taskDone, warnings };
  });
}

/** Used by order screens: totals of open pick tasks per line. */
export async function openPicksFor(ctx: Ctx, refId: ObjectId) {
  return col(ctx.db).tasks.find({ refId, type: "PICK" }).sort({ createdAt: 1 }).toArray();
}

export type OrderDoc = ProductionOrderDoc | SalesOrderDoc;
