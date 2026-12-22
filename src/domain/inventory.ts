/**
 * Inventory control: putaway and moves, LPN split and merge, adjustments, and cycle counts.
 * Every change is a transaction with a ledger row, checked against the LPN's version so two
 * people cannot change the same pallet at the same moment.
 */
import { ObjectId, type ClientSession } from "mongodb";
import { withTransaction } from "@/db/client";
import { col } from "@/db/collections";
import type { CountLine, CycleCountDoc, LpnDoc } from "@/db/types";
import { can } from "@/lib/auth/permissions";
import { codes } from "./codes";
import { audit, DomainError, ledger, notFound, requirePerm, round3, siteSettings, stamp, type Ctx } from "./context";
import { checkPlacement, occupancyOf } from "./putaway";

const norm = (s: string) => s.trim().toUpperCase();

export async function lpnByCode(ctx: Ctx, code: string, session?: ClientSession): Promise<LpnDoc> {
  const lpn = await col(ctx.db).lpns.findOne({ code: norm(code) }, { session });
  if (!lpn) throw new DomainError("LPN_NOT_FOUND", `No LPN ${code}`, 404);
  if (!lpn.siteId.equals(ctx.site._id)) throw new DomainError("WRONG_SITE", `${lpn.code} belongs to another site`, 409);
  return lpn;
}

async function bumpLpn(ctx: Ctx, lpn: LpnDoc, set: Partial<LpnDoc>, session: ClientSession) {
  const res = await col(ctx.db).lpns.updateOne(
    { _id: lpn._id, version: lpn.version },
    { $set: { ...set, updatedAt: new Date() }, $inc: { version: 1 } },
    { session },
  );
  if (!res.modifiedCount) throw new DomainError("CONFLICT", `${lpn.code} was changed by someone else just now. Scan it again.`, 409);
}

// ---------------------------------------------------------------- move / putaway

export async function moveLpn(
  ctx: Ctx,
  input: { lpnCode: string; toLocationCode: string; reason?: string | null },
): Promise<{ lpn: LpnDoc; warnings: string[] }> {
  if (!can(ctx.user.role, "move") && !can(ctx.user.role, "putaway")) requirePerm(ctx, "move");
  return withTransaction(ctx.db, async (session) => {
    const c = col(ctx.db);
    const settings = await siteSettings(ctx, session);
    const lpn = await lpnByCode(ctx, input.lpnCode, session);
    if (!["RECEIVED", "STORED", "STAGED"].includes(lpn.status)) {
      throw new DomainError("LPN_NOT_AVAILABLE", `${lpn.code} is ${lpn.status.toLowerCase()} and cannot be moved`, 409);
    }
    if (lpn.status === "STAGED" && lpn.allocatedQty > 0) {
      throw new DomainError("LPN_STAGED", `${lpn.code} is staged for an order. Cancel the pick first.`, 409);
    }
    const to = await c.locations.findOne({ siteId: ctx.site._id, code: norm(input.toLocationCode) }, { session });
    if (!to) throw new DomainError("LOCATION_NOT_FOUND", `No location ${input.toLocationCode} at this site`, 404);
    if (to._id.equals(lpn.locationId)) throw new DomainError("SAME_LOCATION", `${lpn.code} is already in ${to.code}`);
    const [item, lot] = await Promise.all([c.items.findOne({ _id: lpn.itemId }, { session }), c.lots.findOne({ _id: lpn.lotId }, { session })]);
    if (!item || !lot) throw notFound("Item or batch");
    const occ = (await occupancyOf(ctx, [to._id], session)).get(to._id.toHexString()) ?? 0;
    const check = checkPlacement(to, item, lot, occ, settings);
    if (!check.ok) throw new DomainError(check.code!, check.message!, 409);

    const fromRecv = lpn.status === "RECEIVED";
    const status = to.type === "RECEIVING" ? lpn.status : to.type === "STAGING" || to.type === "DISPATCH" ? (lpn.status === "STAGED" ? "STAGED" : "STORED") : "STORED";
    await bumpLpn(ctx, lpn, { locationId: to._id, locationCode: to.code, status }, session);
    const task = await c.tasks.findOne({ lpnId: lpn._id, status: { $in: ["OPEN", "IN_PROGRESS"] }, type: { $in: ["PUTAWAY", "MOVE"] } }, { session });
    await ledger(
      ctx,
      [
        {
          type: fromRecv || task?.type === "PUTAWAY" ? "PUTAWAY" : "MOVE",
          lpnId: lpn._id,
          lpnCode: lpn.code,
          lotId: lpn.lotId,
          lotCode: lpn.lotCode,
          itemId: lpn.itemId,
          itemCode: lpn.itemCode,
          qtyDelta: 0,
          qtyAfter: lpn.qty,
          uom: lpn.uom,
          fromLocationId: lpn.locationId,
          fromLocationCode: lpn.locationCode,
          toLocationId: to._id,
          toLocationCode: to.code,
          statusFrom: lpn.status,
          statusTo: status,
          refType: task ? "TASK" : null,
          refId: task?._id ?? null,
          refCode: task?.code ?? null,
          note: input.reason ?? (check.warnings.length ? check.warnings.join(" ") : null),
        },
      ],
      session,
    );
    if (task) {
      await c.tasks.updateOne(
        { _id: task._id },
        { $set: { status: "DONE", qtyDone: lpn.qty, toLocationId: to._id, toLocationCode: to.code, completedBy: stamp(ctx), updatedAt: new Date() } },
        { session },
      );
    }
    return { lpn: { ...lpn, locationId: to._id, locationCode: to.code, status, version: lpn.version + 1 }, warnings: check.warnings };
  });
}

// ---------------------------------------------------------------- split / merge

/** Creates a child LPN with `qty`, taken from the parent. Used by partial picks and by hand. */
export async function splitInTxn(ctx: Ctx, lpn: LpnDoc, qty: number, session: ClientSession, note?: string): Promise<LpnDoc> {
  qty = round3(qty);
  if (!(qty > 0) || qty >= lpn.qty) throw new DomainError("BAD_QTY", `Split quantity must be between 0 and ${lpn.qty} ${lpn.uom}`);
  if (round3(lpn.qty - qty) < lpn.allocatedQty - 1e-9) {
    throw new DomainError("ALLOCATED", `${lpn.code} has ${lpn.allocatedQty} ${lpn.uom} reserved. Leave at least that on it.`, 409);
  }
  const [code] = await codes.lpns(ctx, 1, session);
  const now = new Date();
  const child: LpnDoc = {
    ...lpn,
    _id: new ObjectId(),
    code,
    qty,
    allocatedQty: 0,
    units: null,
    parentLpnId: lpn._id,
    source: "SPLIT",
    sourceRefId: lpn._id,
    createdAt: now,
    updatedAt: now,
    version: 0,
  };
  await bumpLpn(ctx, lpn, { qty: round3(lpn.qty - qty), units: null }, session);
  await col(ctx.db).lpns.insertOne(child, { session });
  const base = { lotId: lpn.lotId, lotCode: lpn.lotCode, itemId: lpn.itemId, itemCode: lpn.itemCode, uom: lpn.uom, fromLocationId: lpn.locationId, fromLocationCode: lpn.locationCode, toLocationId: lpn.locationId, toLocationCode: lpn.locationCode, note: note ?? null };
  await ledger(
    ctx,
    [
      { ...base, type: "SPLIT", lpnId: lpn._id, lpnCode: lpn.code, qtyDelta: -qty, qtyAfter: round3(lpn.qty - qty), refType: "LPN", refId: child._id, refCode: child.code },
      { ...base, type: "SPLIT", lpnId: child._id, lpnCode: child.code, qtyDelta: qty, qtyAfter: qty, refType: "LPN", refId: lpn._id, refCode: lpn.code },
    ],
    session,
  );
  return child;
}

export async function splitLpn(ctx: Ctx, input: { lpnCode: string; qty: number }): Promise<LpnDoc> {
  requirePerm(ctx, "move");
  return withTransaction(ctx.db, async (session) => {
    const lpn = await lpnByCode(ctx, input.lpnCode, session);
    if (!["RECEIVED", "STORED", "STAGED"].includes(lpn.status)) throw new DomainError("LPN_NOT_AVAILABLE", `${lpn.code} cannot be split now`, 409);
    const child = await splitInTxn(ctx, lpn, input.qty, session, "Manual split");
    await audit(ctx, { action: "LPN_SPLIT", entityType: "LPN", entityId: lpn._id, entityCode: lpn.code, details: { child: child.code, qty: child.qty } }, session);
    return child;
  });
}

export async function mergeLpns(ctx: Ctx, input: { fromCode: string; toCode: string }) {
  requirePerm(ctx, "move");
  return withTransaction(ctx.db, async (session) => {
    const from = await lpnByCode(ctx, input.fromCode, session);
    const to = await lpnByCode(ctx, input.toCode, session);
    if (from._id.equals(to._id)) throw new DomainError("SAME_LPN", "Scan two different LPNs");
    if (!from.lotId.equals(to.lotId)) throw new DomainError("DIFFERENT_LOT", "Only LPNs of the same batch can be merged", 409);
    if (!from.locationId.equals(to.locationId)) throw new DomainError("DIFFERENT_LOCATION", "Bring both LPNs to the same location first", 409);
    if (from.allocatedQty > 0) throw new DomainError("ALLOCATED", `${from.code} is reserved for an order`, 409);
    for (const l of [from, to]) if (!["RECEIVED", "STORED"].includes(l.status)) throw new DomainError("LPN_NOT_AVAILABLE", `${l.code} cannot be merged now`, 409);
    const total = round3(from.qty + to.qty);
    await bumpLpn(ctx, to, { qty: total, units: (to.units ?? 0) + (from.units ?? 0) || null }, session);
    await bumpLpn(ctx, from, { qty: 0, status: "EMPTY", units: null }, session);
    const base = { lotId: to.lotId, lotCode: to.lotCode, itemId: to.itemId, itemCode: to.itemCode, uom: to.uom };
    await ledger(
      ctx,
      [
        { ...base, type: "MERGE", lpnId: from._id, lpnCode: from.code, qtyDelta: -from.qty, qtyAfter: 0, statusTo: "EMPTY", refType: "LPN", refId: to._id, refCode: to.code },
        { ...base, type: "MERGE", lpnId: to._id, lpnCode: to.code, qtyDelta: from.qty, qtyAfter: total, refType: "LPN", refId: from._id, refCode: from.code },
      ],
      session,
    );
    await col(ctx.db).tasks.updateMany({ lpnId: from._id, status: "OPEN" }, { $set: { status: "CANCELLED", updatedAt: new Date() } }, { session });
    await audit(ctx, { action: "LPN_MERGED", entityType: "LPN", entityId: to._id, entityCode: to.code, details: { from: from.code, qty: from.qty } }, session);
    return { code: to.code, qty: total };
  });
}

// ---------------------------------------------------------------- adjustments

export async function adjustLpn(ctx: Ctx, input: { lpnCode: string; newQty: number; reasonCode: string; note?: string | null }) {
  requirePerm(ctx, "inventory.adjust");
  if (!input.reasonCode) throw new DomainError("REASON", "Choose a reason code");
  return withTransaction(ctx.db, async (session) => {
    const settings = await siteSettings(ctx, session);
    const lpn = await lpnByCode(ctx, input.lpnCode, session);
    if (!["RECEIVED", "STORED", "STAGED"].includes(lpn.status)) throw new DomainError("LPN_NOT_AVAILABLE", `${lpn.code} cannot be adjusted now`, 409);
    const newQty = round3(input.newQty);
    if (!(newQty >= 0)) throw new DomainError("BAD_QTY", "Quantity cannot be negative");
    if (newQty < lpn.allocatedQty) throw new DomainError("ALLOCATED", `${lpn.allocatedQty} ${lpn.uom} is reserved on this LPN`, 409);
    const delta = round3(newQty - lpn.qty);
    if (delta === 0) throw new DomainError("NO_CHANGE", "That is the quantity already on the LPN");
    const pct = lpn.qty > 0 ? (Math.abs(delta) / lpn.qty) * 100 : 100;
    if (pct > settings.adjustmentApprovalPct && !can(ctx.user.role, "inventory.adjust.approve")) {
      throw new DomainError(
        "APPROVAL_NEEDED",
        `A change of ${pct.toFixed(1)}% is above the ${settings.adjustmentApprovalPct}% you can adjust. Ask a site manager.`,
        403,
      );
    }
    await bumpLpn(ctx, lpn, { qty: newQty, ...(newQty === 0 ? { status: "EMPTY" as const } : {}) }, session);
    await ledger(
      ctx,
      [
        {
          type: "ADJUST",
          lpnId: lpn._id,
          lpnCode: lpn.code,
          lotId: lpn.lotId,
          lotCode: lpn.lotCode,
          itemId: lpn.itemId,
          itemCode: lpn.itemCode,
          qtyDelta: delta,
          qtyAfter: newQty,
          uom: lpn.uom,
          fromLocationId: lpn.locationId,
          fromLocationCode: lpn.locationCode,
          reasonCode: input.reasonCode,
          note: input.note ?? null,
          statusTo: newQty === 0 ? "EMPTY" : null,
        },
      ],
      session,
    );
    await audit(ctx, { action: "INVENTORY_ADJUSTED", entityType: "LPN", entityId: lpn._id, entityCode: lpn.code, before: { qty: lpn.qty }, after: { qty: newQty }, details: { reason: input.reasonCode, note: input.note ?? null, pct } }, session);
    return { code: lpn.code, qty: newQty, delta };
  });
}

// ---------------------------------------------------------------- cycle counts

export async function createCount(ctx: Ctx, input: { locationCodes: string[]; blind: boolean }): Promise<CycleCountDoc> {
  requirePerm(ctx, "count");
  const c = col(ctx.db);
  const codesWanted = [...new Set(input.locationCodes.map(norm))];
  if (!codesWanted.length) throw new DomainError("NO_LOCATIONS", "Choose locations to count");
  const locations = await c.locations.find({ siteId: ctx.site._id, code: { $in: codesWanted } }).sort({ sequence: 1 }).toArray();
  if (locations.length !== codesWanted.length) {
    const found = new Set(locations.map((l) => l.code));
    const missing = codesWanted.filter((code) => !found.has(code));
    throw new DomainError("LOCATION_NOT_FOUND", `No location ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ` and ${missing.length - 5} more` : ""} at ${ctx.site.code}`);
  }
  const lpns = await c.lpns.find({ siteId: ctx.site._id, locationId: { $in: locations.map((l) => l._id) }, status: { $in: ["RECEIVED", "STORED", "STAGED"] } }).toArray();
  const lines: CountLine[] = [];
  for (const loc of locations) {
    const here = lpns.filter((l) => l.locationId.equals(loc._id));
    if (!here.length) lines.push({ locationId: loc._id, locationCode: loc.code, lpnId: null, lpnCode: null, expectedQty: 0, countedQty: null, found: null });
    for (const l of here) {
      lines.push({ locationId: loc._id, locationCode: loc.code, lpnId: l._id, lpnCode: l.code, itemCode: l.itemCode, lotCode: l.lotCode, expectedQty: l.qty, countedQty: null, found: null });
    }
  }
  const now = new Date();
  const doc: CycleCountDoc = {
    _id: new ObjectId(),
    siteId: ctx.site._id,
    code: await codes.count(ctx),
    status: "OPEN",
    blind: input.blind,
    locationIds: locations.map((l) => l._id),
    lines,
    createdBy: stamp(ctx, now),
    approvedBy: null,
    createdAt: now,
    updatedAt: now,
  };
  await c.cycleCounts.insertOne(doc);
  await audit(ctx, { action: "COUNT_CREATED", entityType: "COUNT", entityId: doc._id, entityCode: doc.code, details: { locations: codesWanted.length, lines: lines.length } });
  return doc;
}

export async function recordCount(ctx: Ctx, countId: string, input: { locationCode: string; lpnCode?: string | null; countedQty: number }) {
  requirePerm(ctx, "count");
  const c = col(ctx.db);
  if (!ObjectId.isValid(countId)) throw notFound("Count");
  const count = await c.cycleCounts.findOne({ _id: new ObjectId(countId), siteId: ctx.site._id });
  if (!count) throw notFound("Count");
  if (count.status !== "OPEN") throw new DomainError("COUNT_CLOSED", "This count is closed");
  if (!(input.countedQty >= 0)) throw new DomainError("BAD_QTY", "Enter the quantity counted");
  const locCode = norm(input.locationCode);
  if (!count.lines.some((l) => l.locationCode === locCode)) throw new DomainError("NOT_IN_COUNT", `${locCode} is not part of this count`);
  const lines = count.lines.map((l) => ({ ...l }));
  const now = new Date();
  if (input.lpnCode) {
    const code = norm(input.lpnCode);
    const line = lines.find((l) => l.lpnCode === code && l.locationCode === locCode);
    if (line) Object.assign(line, { countedQty: round3(input.countedQty), found: true, countedBy: ctx.user.name, countedAt: now });
    else {
      const lpn = await c.lpns.findOne({ code, siteId: ctx.site._id });
      if (!lpn) throw new DomainError("LPN_NOT_FOUND", `No LPN ${code}`, 404);
      const loc = lines.find((l) => l.locationCode === locCode)!;
      lines.push({ locationId: loc.locationId, locationCode: locCode, lpnId: lpn._id, lpnCode: lpn.code, itemCode: lpn.itemCode, lotCode: lpn.lotCode, expectedQty: 0, countedQty: round3(input.countedQty), found: true, unexpected: true, countedBy: ctx.user.name, countedAt: now });
    }
  } else {
    // "Location is empty" / nothing else here: everything not yet counted is not found.
    for (const l of lines.filter((x) => x.locationCode === locCode && x.countedQty == null)) {
      Object.assign(l, { countedQty: 0, found: l.lpnId ? false : true, countedBy: ctx.user.name, countedAt: now });
    }
  }
  await c.cycleCounts.updateOne({ _id: count._id }, { $set: { lines, updatedAt: now } });
  return { lines: lines.length };
}

export async function submitCount(ctx: Ctx, countId: string) {
  requirePerm(ctx, "count");
  const c = col(ctx.db);
  if (!ObjectId.isValid(countId)) throw notFound("Count");
  const count = await c.cycleCounts.findOne({ _id: new ObjectId(countId), siteId: ctx.site._id });
  if (!count) throw notFound("Count");
  if (count.status !== "OPEN") throw new DomainError("COUNT_CLOSED", "This count is closed");
  const now = new Date();
  const lines = count.lines.map((l) => (l.countedQty == null ? { ...l, countedQty: 0, found: l.lpnId ? false : true, countedBy: ctx.user.name, countedAt: now } : l));
  await c.cycleCounts.updateOne({ _id: count._id }, { $set: { lines, status: "COUNTED", updatedAt: now } });
}

export async function approveCount(ctx: Ctx, countId: string) {
  requirePerm(ctx, "count.approve");
  return withTransaction(ctx.db, async (session) => {
    const c = col(ctx.db);
    if (!ObjectId.isValid(countId)) throw notFound("Count");
    const count = await c.cycleCounts.findOne({ _id: new ObjectId(countId), siteId: ctx.site._id }, { session });
    if (!count) throw notFound("Count");
    if (count.status !== "COUNTED") throw new DomainError("COUNT_NOT_READY", "Submit the count before approving it");
    let adjustments = 0;
    for (const line of count.lines) {
      if (!line.lpnId) continue;
      const lpn = await c.lpns.findOne({ _id: line.lpnId }, { session });
      if (!lpn || !["RECEIVED", "STORED", "STAGED"].includes(lpn.status)) continue;
      const counted = round3(line.countedQty ?? 0);
      const moveHere = line.unexpected && !lpn.locationId.equals(line.locationId);
      if (counted === lpn.qty && !moveHere) continue;
      const set: Partial<LpnDoc> = { qty: counted };
      if (counted === 0) set.status = "EMPTY";
      if (moveHere) Object.assign(set, { locationId: line.locationId, locationCode: line.locationCode });
      if (counted < lpn.allocatedQty) set.allocatedQty = counted;
      await bumpLpn(ctx, lpn, set, session);
      await ledger(
        ctx,
        [
          {
            type: "COUNT",
            lpnId: lpn._id,
            lpnCode: lpn.code,
            lotId: lpn.lotId,
            lotCode: lpn.lotCode,
            itemId: lpn.itemId,
            itemCode: lpn.itemCode,
            qtyDelta: round3(counted - lpn.qty),
            qtyAfter: counted,
            uom: lpn.uom,
            fromLocationId: lpn.locationId,
            fromLocationCode: lpn.locationCode,
            toLocationId: line.locationId,
            toLocationCode: line.locationCode,
            reasonCode: line.found === false ? "NOT_FOUND" : moveHere ? "FOUND_ELSEWHERE" : "COUNT_VARIANCE",
            refType: "COUNT",
            refId: count._id,
            refCode: count.code,
          },
        ],
        session,
      );
      adjustments++;
    }
    await c.cycleCounts.updateOne({ _id: count._id }, { $set: { status: "APPROVED", approvedBy: stamp(ctx), updatedAt: new Date() } }, { session });
    await audit(ctx, { action: "COUNT_APPROVED", entityType: "COUNT", entityId: count._id, entityCode: count.code, details: { adjustments } }, session);
    return { adjustments };
  });
}

export async function cancelTask(ctx: Ctx, taskId: string) {
  requirePerm(ctx, "move");
  if (!ObjectId.isValid(taskId)) throw notFound("Task");
  const c = col(ctx.db);
  const task = await c.tasks.findOne({ _id: new ObjectId(taskId), siteId: ctx.site._id });
  if (!task) throw notFound("Task");
  if (task.type === "PICK") throw new DomainError("USE_ORDER", "Pick tasks are cancelled from their order");
  if (task.status === "DONE" || task.status === "CANCELLED") throw new DomainError("TASK_CLOSED", "This task is already closed");
  await c.tasks.updateOne({ _id: task._id }, { $set: { status: "CANCELLED", updatedAt: new Date() } });
  await audit(ctx, { action: "TASK_CANCELLED", entityType: "TASK", entityId: task._id, entityCode: task.code });
}
