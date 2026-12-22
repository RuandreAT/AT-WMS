/**
 * Production: a production order makes one batch of a blended product in a tank, from a
 * versioned recipe, then fills it into containers (20 L cans, 200 L drums, 1000 L IBCs).
 *
 *   PLANNED -> RELEASED (stock allocated FEFO, pick tasks to staging)
 *           -> IN_PROGRESS (first material scanned into the tank; bulk batch created)
 *           -> MIXED (in-process checks recorded, operator signs off with the final volume)
 *           -> VERIFIED (supervisor verifies with e-signature)
 *           -> FILLING (finished-goods LPNs created, in QUARANTINE until QC releases them)
 *           -> COMPLETED
 *
 * Every scan into the tank goes through the QC gate. Every consumption and fill writes a
 * genealogy edge, so any finished-goods LPN traces back to the supplier batches inside it.
 */
import { ObjectId } from "mongodb";
import { withTransaction } from "@/db/client";
import { col } from "@/db/collections";
import type { GenealogyDoc, InspectionResult, LotDoc, LpnDoc, MoCheckResult, MoDeviation, MoLine, ProductionOrderDoc } from "@/db/types";
import { can } from "@/lib/auth/permissions";
import { codes } from "./codes";
import { audit, DomainError, ledger, notFound, requirePerm, round3, siteSettings, stamp, type Ctx } from "./context";
import { cancelPickTaskInTxn, allocateToTasks } from "./picking";
import { assertUsable, evaluateGate, loadForGate } from "./qc-gate";
import { bagQty, bagsOnPallet, parseBagCode } from "./bags";
import { buildDeviation, wantsOverride, type OverrideInput } from "./deviations";
import { eSign } from "./qc";
import { createInspectionForLot, createPutawayTasks } from "./receiving";
import { ownReservation, releaseStaged, stagedForFilter, withReservation } from "./staging";
import { convert } from "./uom";

const oid = (id: string, what: string) => {
  if (!ObjectId.isValid(id)) throw notFound(what);
  return new ObjectId(id);
};
const ACTIVE: ProductionOrderDoc["status"][] = ["RELEASED", "IN_PROGRESS", "MIXED", "VERIFIED", "FILLING"];

async function loadMo(ctx: Ctx, id: string, session?: import("mongodb").ClientSession) {
  const mo = await col(ctx.db).productionOrders.findOne({ _id: oid(id, "Production order"), siteId: ctx.site._id }, { session });
  if (!mo) throw notFound("Production order");
  return mo;
}

export interface MoInput {
  recipeId: string;
  plannedQty: number;
  tankCode: string;
  stagingCode?: string | null;
  plannedDate?: string | null;
  notes?: string | null;
}

export async function createProductionOrder(ctx: Ctx, input: MoInput): Promise<ProductionOrderDoc> {
  requirePerm(ctx, "production.plan");
  const c = col(ctx.db);
  const recipe = await c.recipes.findOne({ _id: oid(input.recipeId, "Recipe") });
  if (!recipe) throw notFound("Recipe");
  if (recipe.status !== "APPROVED") throw new DomainError("RECIPE_NOT_APPROVED", `Recipe ${recipe.code} v${recipe.version} is not approved`);
  if (!(input.plannedQty > 0)) throw new DomainError("BAD_QTY", "Enter the batch size");
  const product = await c.items.findOne({ _id: recipe.productItemId });
  if (!product) throw notFound("Product");
  const tank = await c.locations.findOne({ siteId: ctx.site._id, code: input.tankCode.trim().toUpperCase(), type: "TANK" });
  if (!tank) throw new DomainError("TANK_NOT_FOUND", `No tank ${input.tankCode}`, 404);
  if (tank.blocked) throw new DomainError("LOCATION_BLOCKED", `${tank.code} is blocked`);
  const litres = convert(input.plannedQty, recipe.batchUom, "L", product.specificGravity);
  if (tank.capacityQty && litres > tank.capacityQty) {
    throw new DomainError("TANK_CAPACITY", `${litres} L will not fit in ${tank.code} (${tank.capacityQty} L)`);
  }
  const staging = input.stagingCode
    ? await c.locations.findOne({ siteId: ctx.site._id, code: input.stagingCode.trim().toUpperCase(), type: "STAGING" })
    : await c.locations.findOne({ siteId: ctx.site._id, type: "STAGING", active: true }, { sort: { sequence: 1 } });
  if (!staging) throw new DomainError("NO_STAGING", "Set up a production staging location first");
  const factor = input.plannedQty / recipe.batchSize;
  const lines: MoLine[] = recipe.components
    .sort((a, b) => a.seq - b.seq)
    .map((comp) => ({
      seq: comp.seq,
      itemId: comp.itemId,
      itemCode: comp.itemCode,
      itemName: comp.itemName,
      requiredQty: round3(comp.qty * factor),
      uom: comp.uom,
      tolerancePct: comp.tolerancePct,
      allocatedQty: 0,
      pickedQty: 0,
      consumedQty: 0,
    }));
  const now = new Date();
  const doc: ProductionOrderDoc = {
    _id: new ObjectId(),
    siteId: ctx.site._id,
    code: await codes.mo(ctx),
    status: "PLANNED",
    recipeId: recipe._id,
    recipeCode: recipe.code,
    recipeVersion: recipe.version,
    productItemId: product._id,
    productItemCode: product.code,
    productItemName: product.name,
    plannedQty: round3(input.plannedQty),
    uom: recipe.batchUom,
    tankLocationId: tank._id,
    tankCode: tank.code,
    stagingLocationId: staging._id,
    stagingCode: staging.code,
    plannedDate: input.plannedDate ? new Date(input.plannedDate) : now,
    lines,
    shortages: [],
    checks: recipe.checks.map((ch) => ({ ...ch, value: null, text: null, pass: null, by: null, at: null })),
    bulkLotId: null,
    bulkLotCode: null,
    bulkLpnId: null,
    actualQty: null,
    operatorSignOff: null,
    supervisorVerification: null,
    fills: [],
    events: [{ status: "PLANNED", at: now, by: ctx.user.name }],
    notes: input.notes ?? null,
    createdBy: stamp(ctx, now),
    createdAt: now,
    updatedAt: now,
    version: 0,
  };
  await c.productionOrders.insertOne(doc);
  await audit(ctx, { action: "MO_CREATED", entityType: "PRODUCTION_ORDER", entityId: doc._id, entityCode: doc.code, details: { recipe: `${recipe.code} v${recipe.version}`, qty: doc.plannedQty, tank: tank.code } });
  return doc;
}

/** Allocates released stock (FEFO) for everything still needed and creates pick tasks. Can be run again to top up. */
export async function releaseProductionOrder(ctx: Ctx, id: string) {
  requirePerm(ctx, "production.plan");
  return withTransaction(ctx.db, async (session) => {
    const c = col(ctx.db);
    const mo = await loadMo(ctx, id, session);
    if (!["PLANNED", "RELEASED", "IN_PROGRESS"].includes(mo.status)) throw new DomainError("MO_STATE", `Order is ${mo.status.toLowerCase()}`);
    if (mo.status === "PLANNED") {
      const busy = await c.productionOrders.findOne({ tankLocationId: mo.tankLocationId, status: { $in: ACTIVE }, _id: { $ne: mo._id } }, { session });
      if (busy) throw new DomainError("TANK_BUSY", `${mo.tankCode} is in use by ${busy.code}`, 409);
    }
    const lines = mo.lines.map((l) => ({ ...l }));
    const shortages: ProductionOrderDoc["shortages"] = [];
    let tasks = 0;
    for (const line of lines) {
      const need = round3(line.requiredQty - Math.max(line.allocatedQty, line.consumedQty));
      if (need <= 0) continue;
      const r = await allocateToTasks(
        ctx,
        { refType: "PRODUCTION_ORDER", refId: mo._id, refCode: mo.code, lineNo: line.seq, itemId: line.itemId, itemCode: line.itemCode, itemName: line.itemName, qty: need, uom: line.uom, toLocationId: mo.stagingLocationId, toLocationCode: mo.stagingCode },
        session,
      );
      line.allocatedQty = round3(line.allocatedQty + r.allocated);
      tasks += r.tasks;
      if (r.short > 0) shortages.push({ itemCode: line.itemCode, short: r.short, uom: line.uom });
    }
    const status = mo.status === "PLANNED" ? "RELEASED" : mo.status;
    const now = new Date();
    await c.productionOrders.updateOne(
      { _id: mo._id, version: mo.version },
      {
        $set: { lines, shortages, status, updatedAt: now },
        $push: { events: { status: mo.status === "PLANNED" ? "RELEASED" : "REALLOCATED", at: now, by: ctx.user.name, note: shortages.length ? `Short: ${shortages.map((s) => `${s.itemCode} ${s.short} ${s.uom}`).join(", ")}` : undefined } },
        $inc: { version: 1 },
      },
      { session },
    );
    await audit(ctx, { action: "MO_RELEASED", entityType: "PRODUCTION_ORDER", entityId: mo._id, entityCode: mo.code, details: { tasks, shortages } }, session);
    return { tasks, shortages };
  });
}

export interface ConsumeResult {
  lpnCode: string;
  /** The bag number when a bag label was scanned. */
  bag: number | null;
  qty: number;
  uom: string;
  bulkLotCode: string;
  lineConsumed: number;
  lineRequired: number;
  warnings: string[];
}

/** Scan a staged (or stored) LPN into the tank. */
export async function consumeIntoTank(ctx: Ctx, id: string, input: { lpnCode: string; qty?: number | null }): Promise<ConsumeResult> {
  requirePerm(ctx, "production.execute");
  const c = col(ctx.db);
  const mo0 = await loadMo(ctx, id);
  if (!["RELEASED", "IN_PROGRESS"].includes(mo0.status)) {
    throw new DomainError("MO_STATE", `Materials can only be added while the order is released or in progress (it is ${mo0.status.toLowerCase()})`, 409);
  }
  const scan = parseBagCode(input.lpnCode);
  if (input.qty != null && !(input.qty > 0)) throw new DomainError("BAD_QTY", "Enter the quantity added to the tank");
  const loaded = await loadForGate(ctx, scan.lpnCode);
  const container = loaded.lpn.containerTypeId ? await c.containerTypes.findOne({ _id: loaded.lpn.containerTypeId }) : null;
  const perBag = bagQty(loaded.lpn, container);
  // The QC gate first, so a blocked scan is refused and logged whatever quantity was typed.
  await assertUsable(ctx, loaded, {
    action: "CONSUME",
    expectedItemIds: mo0.lines.map((l) => l.itemId),
    requiredQty: Math.min(loaded.lpn.qty, input.qty ?? perBag ?? loaded.lpn.qty),
    ownAllocation: ownReservation(loaded.lpn, mo0._id),
  });
  if (scan.bag != null && perBag == null && input.qty == null) {
    throw new DomainError("QTY_REQUIRED", `${loaded.lpn.code} has no fixed bag size. Enter the quantity added.`, 400);
  }
  if (scan.bag == null && input.qty == null) {
    throw new DomainError("QTY_REQUIRED", perBag ? `Enter the quantity added from ${loaded.lpn.code}, or scan the bag labels (one bag per scan)` : `Enter the quantity added from ${loaded.lpn.code}`, 400);
  }
  const wanted = round3(input.qty ?? perBag!);

  return withTransaction(ctx.db, async (session) => {
    const settings = await siteSettings(ctx, session);
    const mo = await loadMo(ctx, id, session);
    const lpn = await c.lpns.findOne({ _id: loaded.lpn._id }, { session });
    const lot = await c.lots.findOne({ _id: loaded.lot._id }, { session });
    if (!lpn || !lot) throw notFound("LPN");
    const recheck = evaluateGate({ lpn, lot, location: loaded.location }, { siteId: ctx.site._id, action: "CONSUME", expectedItemIds: mo.lines.map((l) => l.itemId) });
    if (!recheck.ok) throw new DomainError(recheck.code, recheck.message, 409);
    if (scan.bag != null) {
      const total = bagsOnPallet(lpn);
      if (total && scan.bag > total) throw new DomainError("BAG_NOT_ON_PALLET", `${lpn.code} had ${total} bags; there is no bag ${scan.bag}`, 409);
      if (lpn.bagsUsed?.includes(scan.bag)) throw new DomainError("BAG_USED", `Bag ${scan.bag} of ${lpn.code} is already in a tank. Scan the next bag.`, 409);
    }

    const line = mo.lines.find((l) => l.itemId.equals(lpn.itemId))!;
    const mine = ownReservation(lpn, mo._id);
    const free = round3(lpn.qty - lpn.allocatedQty + mine);
    const qty = wanted;
    const outstanding = round3(line.requiredQty - line.consumedQty);
    if (!(outstanding > 1e-9)) throw new DomainError("LINE_COMPLETE", `${line.itemName} is already fully added (${line.consumedQty} of ${line.requiredQty} ${line.uom})`, 409);
    if (qty > lpn.qty + 1e-9) throw new DomainError("INSUFFICIENT_QTY", `${lpn.code} only has ${lpn.qty} ${lpn.uom} left`, 409);
    if (qty > free + 1e-9) throw new DomainError("INSUFFICIENT_QTY", `${lpn.code} only has ${free} ${lpn.uom} free; the rest is held for another order`, 409);
    const tol = Math.max(line.tolerancePct, settings.consumeTolerancePct);
    const after = round3(line.consumedQty + qty);
    if (after > line.requiredQty * (1 + tol / 100) + 1e-9) {
      throw new DomainError(
        "OVER_CONSUMPTION",
        `That would put ${after} ${line.uom} of ${line.itemName} in the tank. The recipe needs ${line.requiredQty} ${line.uom} (±${tol}%). Add only what is still needed: ${outstanding} ${line.uom}.`,
        409,
      );
    }
    const now = new Date();
    const warnings: string[] = [];

    // ---- bulk batch in the tank, created on the first scan
    let bulkLotId = mo.bulkLotId ?? null;
    let bulkLotCode = mo.bulkLotCode ?? null;
    let bulkLpnId = mo.bulkLpnId ?? null;
    let bulkLpnCode: string | null = null;
    if (!bulkLotId) {
      const product = await c.items.findOne({ _id: mo.productItemId }, { session });
      if (!product) throw notFound("Product");
      const lotCode = await codes.lot(ctx, "B", session, now);
      const bulkLot: LotDoc = {
        _id: new ObjectId(),
        siteId: ctx.site._id,
        code: lotCode,
        itemId: product._id,
        itemCode: product.code,
        itemName: product.name,
        itemType: product.type,
        origin: "PRODUCTION",
        supplierId: null,
        supplierName: null,
        supplierBatch: null,
        poId: null,
        poNumber: null,
        receiptId: null,
        productionOrderId: mo._id,
        mfgDate: now,
        expiryDate: product.shelfLifeDays ? new Date(now.getTime() + product.shelfLifeDays * 86400000) : null,
        retestDate: null,
        receivedAt: now,
        qcStatus: "QUARANTINE",
        qcInspectionId: null,
        coaReceived: false,
        holdCount: 0,
        qtyReceived: 0,
        uom: product.baseUom,
        statusHistory: [{ status: "QUARANTINE", at: now, by: ctx.user.name, note: `Batch started on ${mo.code} in ${mo.tankCode}` }],
        createdAt: now,
        updatedAt: now,
        version: 0,
      };
      const [lpnCode] = await codes.lpns(ctx, 1, session);
      const bulkLpn: LpnDoc = {
        _id: new ObjectId(),
        siteId: ctx.site._id,
        code: lpnCode,
        itemId: product._id,
        itemCode: product.code,
        itemName: product.name,
        itemType: product.type,
        lotId: bulkLot._id,
        lotCode: bulkLot.code,
        qty: 0,
        uom: product.baseUom,
        allocatedQty: 0,
        containerTypeId: null,
        containerCode: "TANK",
        units: null,
        locationId: mo.tankLocationId,
        locationCode: mo.tankCode,
        status: "IN_PROCESS",
        qcStatus: "QUARANTINE",
        holdCount: 0,
        parentLpnId: null,
        reservedFor: null,
        source: "PRODUCTION",
        sourceRefId: mo._id,
        createdAt: now,
        updatedAt: now,
        version: 0,
      };
      await c.lots.insertOne(bulkLot, { session });
      await c.lpns.insertOne(bulkLpn, { session });
      bulkLotId = bulkLot._id;
      bulkLotCode = bulkLot.code;
      bulkLpnId = bulkLpn._id;
      bulkLpnCode = bulkLpn.code;
    } else {
      bulkLpnCode = (await c.lpns.findOne({ _id: bulkLpnId! }, { session }))?.code ?? null;
    }

    // ---- take the material out of the LPN (same LPN; the rest stays on it)
    const newQty = round3(lpn.qty - qty);
    const used = round3(Math.min(qty, mine));
    const order = { refType: "PRODUCTION_ORDER" as const, refId: mo._id, refCode: mo.code };
    const reservations = newQty === 0 ? [] : withReservation(lpn, order, -used);
    const newAlloc = round3(Math.max(0, lpn.allocatedQty - used));
    const fullBag = scan.bag != null && perBag != null && qty + 1e-9 >= perBag;
    const bagsUsed = fullBag ? [...(lpn.bagsUsed ?? []), scan.bag!].sort((a, b) => a - b) : lpn.bagsUsed ?? null;
    const units = lpn.units == null ? null : perBag ? Math.max(0, Math.ceil(newQty / perBag - 1e-9)) : lpn.units;
    const res = await c.lpns.updateOne(
      { _id: lpn._id, version: lpn.version },
      {
        $set: {
          qty: newQty,
          allocatedQty: Math.min(newAlloc, newQty),
          units,
          bagsUsed,
          ...(lpn.reservations || reservations.length ? { reservations } : {}),
          ...(newQty === 0
            ? { status: "CONSUMED" as const, reservedFor: null }
            : reservations.length
              ? { reservedFor: { refType: reservations[0].refType, refId: reservations[0].refId, refCode: reservations[0].refCode } }
              : {}),
          updatedAt: now,
        },
        $inc: { version: 1 },
      },
      { session },
    );
    if (!res.modifiedCount) throw new DomainError("CONFLICT", `${lpn.code} changed just now. Scan it again.`, 409);

    const edge: GenealogyDoc = {
      _id: new ObjectId(),
      siteId: ctx.site._id,
      inputLotId: lot._id,
      inputLotCode: lot.code,
      inputLpnId: lpn._id,
      inputLpnCode: lpn.code,
      inputItemCode: lpn.itemCode,
      outputLotId: bulkLotId!,
      outputLotCode: bulkLotCode!,
      outputLpnId: bulkLpnId,
      outputLpnCode: bulkLpnCode,
      outputItemCode: mo.productItemCode,
      qty,
      uom: lpn.uom,
      kind: "CONSUME",
      refType: "PRODUCTION_ORDER",
      refId: mo._id,
      refCode: mo.code,
      at: now,
    };
    await c.genealogy.insertOne(edge, { session });
    await ledger(
      ctx,
      [
        {
          type: "CONSUME",
          lpnId: lpn._id,
          lpnCode: lpn.code,
          lotId: lot._id,
          lotCode: lot.code,
          itemId: lpn.itemId,
          itemCode: lpn.itemCode,
          qtyDelta: -qty,
          qtyAfter: newQty,
          uom: lpn.uom,
          fromLocationId: lpn.locationId,
          fromLocationCode: lpn.locationCode,
          toLocationId: mo.tankLocationId,
          toLocationCode: mo.tankCode,
          statusFrom: lpn.status,
          statusTo: newQty === 0 ? "CONSUMED" : lpn.status,
          refType: "PRODUCTION_ORDER",
          refId: mo._id,
          refCode: mo.code,
        },
      ],
      session,
    );

    const lines = mo.lines.map((l) => (l.itemId.equals(line.itemId) ? { ...l, consumedQty: after } : l));
    const upd = await c.productionOrders.updateOne(
      { _id: mo._id, version: mo.version },
      {
        $set: { lines, status: "IN_PROGRESS", bulkLotId, bulkLotCode, bulkLpnId, updatedAt: now },
        ...(mo.status === "RELEASED" ? { $push: { events: { status: "IN_PROGRESS", at: now, by: ctx.user.name, note: `Batch ${bulkLotCode} started` } } } : {}),
        $inc: { version: 1 },
      },
      { session },
    );
    if (!upd.modifiedCount) throw new DomainError("CONFLICT", "The order changed just now. Scan again.", 409);

    // Line done: pallets of this material held for the order go back to storage, same LPN.
    const lineDone = after >= line.requiredQty * (1 - tol / 100) - 1e-9;
    if (lineDone) {
      const stagedHere = await c.lpns.find({ ...stagedForFilter(mo._id), itemId: line.itemId }, { session, projection: { _id: 1 } }).toArray();
      const back = stagedHere.length ? await releaseStaged(ctx, order, session, { lpnIds: stagedHere.map((x) => x._id) }) : [];
      for (const code of back) warnings.push(`${line.itemName} is complete. Take ${code} back to storage: a putaway task is on the scanner.`);
    } else if (newQty > 0 && lpn.status === "STAGED") {
      warnings.push(`${newQty} ${lpn.uom} left on ${lpn.code}${units ? ` (${units} bags)` : ""}. ${round3(line.requiredQty - after)} ${line.uom} still to add.`);
    }
    await audit(ctx, { action: "CONSUMED", entityType: "PRODUCTION_ORDER", entityId: mo._id, entityCode: mo.code, details: { lpn: lpn.code, bag: scan.bag, lot: lot.code, qty, bulk: bulkLotCode } }, session);
    return { lpnCode: lpn.code, bag: scan.bag, qty, uom: lpn.uom, bulkLotCode: bulkLotCode!, lineConsumed: after, lineRequired: line.requiredQty, warnings };
  });
}

export function evaluateCheck(ch: MoCheckResult): boolean | null {
  if (typeof ch.lower === "number" || typeof ch.upper === "number") {
    if (typeof ch.value !== "number" || !Number.isFinite(ch.value)) return null;
    return (ch.lower == null || ch.value >= ch.lower - 1e-9) && (ch.upper == null || ch.value <= ch.upper + 1e-9);
  }
  if (ch.text == null || ch.text === "") return null;
  return ch.text.trim().toLowerCase() === "pass" || ch.text.trim().toLowerCase() === (ch.expectedText ?? "").trim().toLowerCase();
}

export async function recordCheck(ctx: Ctx, id: string, input: { code: string; value?: number | null; text?: string | null }) {
  requirePerm(ctx, "production.execute");
  const c = col(ctx.db);
  const mo = await loadMo(ctx, id);
  if (!["IN_PROGRESS", "MIXED"].includes(mo.status)) throw new DomainError("MO_STATE", "Record checks while the batch is being made");
  const now = new Date();
  let found = false;
  const checks = mo.checks.map((ch) => {
    if (ch.code !== input.code) return ch;
    found = true;
    const next = { ...ch, value: input.value ?? null, text: input.text ?? null, by: ctx.user.name, at: now };
    return { ...next, pass: evaluateCheck(next) };
  });
  if (!found) throw new DomainError("CHECK_NOT_FOUND", "That check is not part of this recipe");
  await c.productionOrders.updateOne({ _id: mo._id, version: mo.version }, { $set: { checks, updatedAt: now }, $inc: { version: 1 } });
  return checks.find((ch) => ch.code === input.code)!;
}

const fmtNum = (n: number | null | undefined) => (n == null ? "-" : String(n));
const limits = (ch: MoCheckResult) =>
  ch.lower != null || ch.upper != null ? `${fmtNum(ch.lower)} to ${fmtNum(ch.upper)}${ch.unit ? ` ${ch.unit}` : ""}` : `"${ch.expectedText ?? "pass"}"`;
const failedText = (ch: MoCheckResult) => `${ch.name} ${ch.value ?? ch.text} (spec ${limits(ch)})`;

/** What stands in the way of operator sign-off, and of supervisor verification. */
export function signOffProblems(mo: ProductionOrderDoc, consumeTolerancePct: number) {
  const missing = mo.lines.filter((l) => l.consumedQty < l.requiredQty * (1 - Math.max(l.tolerancePct, consumeTolerancePct) / 100) - 1e-9);
  const unchecked = mo.checks.filter((ch) => ch.pass === null);
  const failed = mo.checks.filter((ch) => ch.pass === false);
  return { missing, unchecked, failed };
}

export function verifyProblems(mo: ProductionOrderDoc, userId: ObjectId) {
  const accepted = new Set((mo.deviations ?? []).flatMap((d) => d.checkCodes));
  const failed = mo.checks.filter((ch) => ch.pass === false && !accepted.has(ch.code));
  const fourEyes = !!mo.operatorSignOff?.userId.equals(userId);
  return { failed, fourEyes };
}

/**
 * The operator confirms everything is in and records the final batch volume. If a material is
 * short or a check is missing, a supervisor can let it through with a deviation (reason code,
 * note and the supervisor's password).
 */
export async function operatorSignOff(ctx: Ctx, id: string, input: { actualQty: number; override?: OverrideInput | null }) {
  requirePerm(ctx, "production.execute");
  if (!(input.actualQty > 0)) throw new DomainError("BAD_QTY", "Enter the final batch volume");
  const settings0 = await siteSettings(ctx);
  const pre = await loadMo(ctx, id);
  const deviation = wantsOverride(input.override)
    ? await (async () => {
        const p = signOffProblems(pre, settings0.consumeTolerancePct);
        const items = [
          ...p.missing.map((l) => `${l.itemName}: ${round3(l.requiredQty - l.consumedQty)} ${l.uom} not added (${round3(l.consumedQty)} of ${l.requiredQty})`),
          ...p.unchecked.map((ch) => `${ch.name} not recorded`),
          ...p.failed.map((ch) => `${failedText(ch)} out of specification`),
        ];
        if (!items.length) throw new DomainError("NO_DEVIATION", "Nothing is missing or out of specification. Sign off without a deviation.");
        return buildDeviation(ctx, input.override!, { stage: "SIGN_OFF", items, checkCodes: p.failed.map((ch) => ch.code), fourEyesWaived: false });
      })()
    : null;
  return withTransaction(ctx.db, async (session) => {
    const c = col(ctx.db);
    const settings = await siteSettings(ctx, session);
    const mo = await loadMo(ctx, id, session);
    if (mo.status !== "IN_PROGRESS") throw new DomainError("MO_STATE", "Sign off when all materials are in the tank");
    if (mo.version !== pre.version) throw new DomainError("CONFLICT", "The order changed just now. Check it and sign off again.", 409);
    const { missing, unchecked } = signOffProblems(mo, settings.consumeTolerancePct);
    if (!deviation) {
      const hint = " A supervisor can sign off with a deviation.";
      if (missing.length) {
        throw new DomainError("LINES_INCOMPLETE", `Still to add: ${missing.map((l) => `${l.itemName} (${round3(l.requiredQty - l.consumedQty)} ${l.uom})`).join(", ")}.${hint}`, 409);
      }
      if (unchecked.length) throw new DomainError("CHECKS_INCOMPLETE", `Record: ${unchecked.map((ch) => ch.name).join(", ")}.${hint}`, 409);
    }
    const tank = await c.locations.findOne({ _id: mo.tankLocationId }, { session });
    if (tank?.capacityQty && input.actualQty > tank.capacityQty * 1.02) throw new DomainError("TANK_CAPACITY", `${input.actualQty} is more than ${tank.code} holds`);
    const now = new Date();
    const bulk = await c.lpns.findOne({ _id: mo.bulkLpnId! }, { session });
    if (!bulk) throw notFound("Tank contents");
    const qty = round3(input.actualQty);
    await c.lpns.updateOne({ _id: bulk._id }, { $set: { qty, updatedAt: now }, $inc: { version: 1 } }, { session });
    await c.lots.updateOne({ _id: mo.bulkLotId! }, { $set: { qtyReceived: qty, updatedAt: now }, $inc: { version: 1 } }, { session });
    await ledger(
      ctx,
      [{ type: "PRODUCE", lpnId: bulk._id, lpnCode: bulk.code, lotId: bulk.lotId, lotCode: bulk.lotCode, itemId: bulk.itemId, itemCode: bulk.itemCode, qtyDelta: round3(qty - bulk.qty), qtyAfter: qty, uom: bulk.uom, toLocationId: mo.tankLocationId, toLocationCode: mo.tankCode, refType: "PRODUCTION_ORDER", refId: mo._id, refCode: mo.code }],
      session,
    );
    const events = [
      ...(deviation ? [{ status: "DEVIATION", at: now, by: deviation.approvedBy.name, note: `${deviation.reasonCode}: ${deviation.note}` }] : []),
      { status: "MIXED", at: now, by: ctx.user.name, note: `${qty} ${mo.uom} in ${mo.tankCode}` },
    ];
    const res = await c.productionOrders.updateOne(
      { _id: mo._id, version: mo.version },
      {
        $set: { status: "MIXED", actualQty: qty, operatorSignOff: stamp(ctx, now), updatedAt: now },
        $push: { events: { $each: events }, ...(deviation ? { deviations: deviation } : {}) },
        $inc: { version: 1 },
      },
      { session },
    );
    if (!res.modifiedCount) throw new DomainError("CONFLICT", "The order changed just now. Check it and sign off again.", 409);
    // Nothing more goes into this tank: open picks stop and staged pallets go back to storage.
    const open = await c.tasks.find({ refId: mo._id, type: "PICK", status: { $in: ["OPEN", "IN_PROGRESS"] } }, { session }).toArray();
    for (const t of open) await cancelPickTaskInTxn(ctx, t, session);
    const returned = await releaseStaged(ctx, { refId: mo._id, refCode: mo.code }, session);
    await audit(ctx, { action: "MO_OPERATOR_SIGNOFF", entityType: "PRODUCTION_ORDER", entityId: mo._id, entityCode: mo.code, details: { actualQty: qty, returned } }, session);
    if (deviation) {
      await audit(ctx, { action: "MO_DEVIATION", entityType: "PRODUCTION_ORDER", entityId: mo._id, entityCode: mo.code, details: { stage: deviation.stage, reason: deviation.reasonCode, note: deviation.note, items: deviation.items, approvedBy: deviation.approvedBy.name } }, session);
    }
  });
}

/**
 * The supervisor verifies with their password. A different person must verify unless a user
 * with production.override waives it with a deviation; failed checks also need a deviation,
 * unless one was already given at sign-off.
 */
export async function supervisorVerify(ctx: Ctx, id: string, input: { password: string; override?: OverrideInput | null }) {
  requirePerm(ctx, "production.verify");
  await eSign(ctx, input.password);
  const c = col(ctx.db);
  const mo = await loadMo(ctx, id);
  if (mo.status !== "MIXED") throw new DomainError("MO_STATE", "The operator must sign off first");
  const { failed, fourEyes } = verifyProblems(mo, ctx.user._id);
  let deviation: MoDeviation | null = null;
  if (wantsOverride(input.override)) {
    if (!can(ctx.user.role, "production.override")) throw new DomainError("NOT_ALLOWED", "You may not approve production deviations", 403);
    const items = [...(fourEyes ? ["Verified by the same person who signed off"] : []), ...failed.map((ch) => `${failedText(ch)} out of specification`)];
    if (!items.length) throw new DomainError("NO_DEVIATION", "Nothing needs a deviation. Verify without one.");
    deviation = await buildDeviation(
      ctx,
      { ...input.override, supervisorUsername: null, supervisorPassword: input.password },
      { stage: "VERIFY", items, checkCodes: failed.map((ch) => ch.code), fourEyesWaived: fourEyes },
    );
  } else {
    const hint = can(ctx.user.role, "production.override") ? " You can verify with a deviation instead." : "";
    if (fourEyes) throw new DomainError("FOUR_EYES", `The supervisor who verifies must be a different person from the operator who signed off.${hint}`, 409);
    if (failed.length) {
      throw new DomainError("CHECKS_FAILED", `Out of specification: ${failed.map((f) => `${f.name} ${f.value ?? f.text}`).join(", ")}. Adjust the batch and re-test, or refer it to QC.${hint}`, 409);
    }
  }
  const now = new Date();
  const events = [
    ...(deviation ? [{ status: "DEVIATION", at: now, by: ctx.user.name, note: `${deviation.reasonCode}: ${deviation.note}` }] : []),
    { status: "VERIFIED", at: now, by: ctx.user.name },
  ];
  const res = await c.productionOrders.updateOne(
    { _id: mo._id, version: mo.version },
    {
      $set: { status: "VERIFIED", supervisorVerification: stamp(ctx, now), updatedAt: now },
      $push: { events: { $each: events }, ...(deviation ? { deviations: deviation } : {}) },
      $inc: { version: 1 },
    },
  );
  if (!res.modifiedCount) throw new DomainError("CONFLICT", "The order changed just now. Reload and verify again.", 409);
  await audit(ctx, { action: "MO_VERIFIED", entityType: "PRODUCTION_ORDER", entityId: mo._id, entityCode: mo.code, details: { signature: "PASSWORD", deviation: deviation?.reasonCode ?? null } });
  if (deviation) {
    await audit(ctx, { action: "MO_DEVIATION", entityType: "PRODUCTION_ORDER", entityId: mo._id, entityCode: mo.code, details: { stage: deviation.stage, reason: deviation.reasonCode, note: deviation.note, items: deviation.items, fourEyesWaived: deviation.fourEyesWaived } });
  }
}

/** Fills containers from the tank. Finished goods share the batch number and start in QUARANTINE. */
export async function fillContainers(ctx: Ctx, id: string, input: { fgItemId: string; units: number; unitsPerLpn?: number | null }) {
  requirePerm(ctx, "production.execute");
  if (!Number.isInteger(input.units) || input.units < 1) throw new DomainError("BAD_QTY", "Enter how many containers were filled");
  return withTransaction(ctx.db, async (session) => {
    const c = col(ctx.db);
    const settings = await siteSettings(ctx, session);
    const mo = await loadMo(ctx, id, session);
    if (!["VERIFIED", "FILLING"].includes(mo.status)) throw new DomainError("MO_STATE", "The batch must be verified by a supervisor before filling", 409);
    const fg = await c.items.findOne({ _id: oid(input.fgItemId, "Finished product") }, { session });
    if (!fg || fg.type !== "FG") throw notFound("Finished product");
    if (!fg.bulkItemId?.equals(mo.productItemId)) throw new DomainError("WRONG_PRODUCT", `${fg.name} is not filled from ${mo.productItemName}`, 409);
    if (!fg.packSize) throw new DomainError("NO_PACK_SIZE", `${fg.name} has no pack size set`);
    const bulkLot = await c.lots.findOne({ _id: mo.bulkLotId! }, { session });
    const bulkLpn = await c.lpns.findOne({ _id: mo.bulkLpnId! }, { session });
    if (!bulkLot || !bulkLpn) throw notFound("Tank contents");
    if (bulkLot.holdCount > 0 || bulkLot.qcStatus === "ON_HOLD" || bulkLot.qcStatus === "REJECTED") {
      throw new DomainError("LOT_ON_HOLD", `Batch ${bulkLot.code} is ${bulkLot.qcStatus === "REJECTED" ? "rejected" : "on hold"}. Do not fill.`, 409);
    }
    const bulkItem = await c.items.findOne({ _id: mo.productItemId }, { session });
    const fgUom = fg.baseUom;
    const perUnitBulk = convert(fg.packSize, fgUom === "EA" ? "L" : fgUom, bulkLpn.uom, bulkItem?.specificGravity ?? 1);
    const bulkUsed = round3(perUnitBulk * input.units);
    if (bulkUsed > bulkLpn.qty * (1 + settings.consumeTolerancePct / 100) + 1e-9) {
      throw new DomainError("NOT_ENOUGH_BULK", `${input.units} × ${fg.packSize} L needs ${bulkUsed} ${bulkLpn.uom}; ${mo.tankCode} has ${bulkLpn.qty} ${bulkLpn.uom}`, 409);
    }
    const fillLoc = await c.locations.findOne({ siteId: ctx.site._id, type: "FILLING", active: true }, { sort: { sequence: 1 }, session });
    if (!fillLoc) throw new DomainError("NO_FILLING", "Set up a filling location first");
    const now = new Date();

    // FG lot: same batch number as the bulk, one per finished product.
    let fgLot = await c.lots.findOne({ siteId: ctx.site._id, itemId: fg._id, code: bulkLot.code }, { session });
    if (!fgLot) {
      fgLot = {
        _id: new ObjectId(),
        siteId: ctx.site._id,
        code: bulkLot.code,
        itemId: fg._id,
        itemCode: fg.code,
        itemName: fg.name,
        itemType: "FG",
        origin: "PRODUCTION",
        supplierId: null,
        supplierName: null,
        supplierBatch: null,
        poId: null,
        poNumber: null,
        receiptId: null,
        productionOrderId: mo._id,
        mfgDate: now,
        expiryDate: fg.shelfLifeDays ? new Date(now.getTime() + fg.shelfLifeDays * 86400000) : bulkLot.expiryDate ?? null,
        retestDate: null,
        receivedAt: now,
        qcStatus: "QUARANTINE",
        qcInspectionId: null,
        coaReceived: false,
        holdCount: 0,
        qtyReceived: 0,
        uom: fg.baseUom,
        statusHistory: [{ status: "QUARANTINE", at: now, by: ctx.user.name, note: `Filled on ${mo.code}` }],
        createdAt: now,
        updatedAt: now,
        version: 0,
      };
      const results: InspectionResult[] = [
        { code: "LABEL", name: "Label correct, legible, batch and dates printed", unit: "", kind: "TEXT", expectedText: "Correct", pass: null, matches: null },
        { code: "SEALS", name: "Caps and seals intact, no leaks", unit: "", kind: "TEXT", expectedText: "Intact", pass: null, matches: null },
        ...mo.checks.map<InspectionResult>((ch) => ({
          code: ch.code,
          name: ch.name,
          unit: ch.unit,
          kind: ch.lower != null || ch.upper != null ? "RANGE" : "TEXT",
          lower: ch.lower ?? null,
          upper: ch.upper ?? null,
          expectedText: ch.expectedText ?? null,
          measuredValue: null,
          matches: null,
          pass: null,
        })),
      ];
      const insp = await createInspectionForLot(
        ctx,
        fgLot,
        fg,
        { type: "FG", productionOrderId: mo._id, results, specId: null, specVersion: null, delivery: { deliveryNoteMatch: null, productMatch: null, supplierMatch: null } },
        session,
      );
      fgLot.qcInspectionId = insp._id;
      await c.lots.insertOne(fgLot, { session });
    }

    const perLpn = Math.max(1, Math.min(input.unitsPerLpn ?? fg.unitsPerPallet ?? input.units, input.units));
    const n = Math.ceil(input.units / perLpn);
    const lpnCodes = await codes.lpns(ctx, n, session);
    const ct = fg.containerTypeId ? await c.containerTypes.findOne({ _id: fg.containerTypeId }, { session }) : null;
    const fgLpns: LpnDoc[] = lpnCodes.map((code, i) => {
      const units = i === n - 1 ? input.units - perLpn * (n - 1) : perLpn;
      return {
        _id: new ObjectId(),
        siteId: ctx.site._id,
        code,
        itemId: fg._id,
        itemCode: fg.code,
        itemName: fg.name,
        itemType: "FG",
        lotId: fgLot!._id,
        lotCode: fgLot!.code,
        qty: fgUom === "EA" ? units : round3(units * fg.packSize!),
        uom: fgUom,
        allocatedQty: 0,
        containerTypeId: ct?._id ?? null,
        containerCode: ct?.code ?? null,
        units,
        locationId: fillLoc._id,
        locationCode: fillLoc.code,
        status: "RECEIVED",
        qcStatus: fgLot!.qcStatus,
        holdCount: fgLot!.holdCount,
        parentLpnId: null,
        reservedFor: null,
        source: "FILL",
        sourceRefId: mo._id,
        createdAt: now,
        updatedAt: now,
        version: 0,
      };
    });
    await c.lpns.insertMany(fgLpns, { session });
    const fgQty = round3(fgLpns.reduce((s, l) => s + l.qty, 0));
    await c.lots.updateOne({ _id: fgLot._id }, { $inc: { qtyReceived: fgQty, version: 1 }, $set: { updatedAt: now } }, { session });

    const bulkLeft = round3(Math.max(0, bulkLpn.qty - bulkUsed));
    await c.lpns.updateOne({ _id: bulkLpn._id }, { $set: { qty: bulkLeft, updatedAt: now }, $inc: { version: 1 } }, { session });
    await c.genealogy.insertMany(
      fgLpns.map((l) => ({
        _id: new ObjectId(),
        siteId: ctx.site._id,
        inputLotId: bulkLot._id,
        inputLotCode: bulkLot.code,
        inputLpnId: bulkLpn._id,
        inputLpnCode: bulkLpn.code,
        inputItemCode: bulkLot.itemCode,
        outputLotId: fgLot!._id,
        outputLotCode: fgLot!.code,
        outputLpnId: l._id,
        outputLpnCode: l.code,
        outputItemCode: fg.code,
        qty: round3(perUnitBulk * (l.units ?? 0)),
        uom: bulkLpn.uom,
        kind: "FILL" as const,
        refType: "PRODUCTION_ORDER" as const,
        refId: mo._id,
        refCode: mo.code,
        at: now,
      })),
      { session },
    );
    await ledger(
      ctx,
      [
        { type: "FILL", lpnId: bulkLpn._id, lpnCode: bulkLpn.code, lotId: bulkLot._id, lotCode: bulkLot.code, itemId: bulkLpn.itemId, itemCode: bulkLpn.itemCode, qtyDelta: -round3(bulkLpn.qty - bulkLeft), qtyAfter: bulkLeft, uom: bulkLpn.uom, fromLocationId: mo.tankLocationId, fromLocationCode: mo.tankCode, refType: "PRODUCTION_ORDER", refId: mo._id, refCode: mo.code },
        ...fgLpns.map((l) => ({ type: "FILL" as const, lpnId: l._id, lpnCode: l.code, lotId: fgLot!._id, lotCode: fgLot!.code, itemId: fg._id, itemCode: fg.code, qtyDelta: l.qty, qtyAfter: l.qty, uom: l.uom, toLocationId: fillLoc._id, toLocationCode: fillLoc.code, statusTo: "QUARANTINE", refType: "PRODUCTION_ORDER", refId: mo._id, refCode: mo.code })),
      ],
      session,
    );
    await createPutawayTasks(ctx, fgLpns, fg, fgLot, settings, { refType: "PRODUCTION_ORDER", refId: mo._id, refCode: mo.code }, session);
    await c.productionOrders.updateOne(
      { _id: mo._id, version: mo.version },
      {
        $set: { status: "FILLING", updatedAt: now },
        $push: {
          fills: { at: now, by: ctx.user.name, fgItemId: fg._id, fgItemCode: fg.code, containerCode: ct?.code ?? "", units: input.units, qty: fgQty, lotId: fgLot._id, lpnIds: fgLpns.map((l) => l._id) },
          ...(mo.status === "VERIFIED" ? { events: { status: "FILLING", at: now, by: ctx.user.name } } : {}),
        },
        $inc: { version: 1 },
      },
      { session },
    );
    await audit(ctx, { action: "FILLED", entityType: "PRODUCTION_ORDER", entityId: mo._id, entityCode: mo.code, details: { fg: fg.code, units: input.units, lpns: fgLpns.map((l) => l.code), bulkLeft } }, session);
    return { lpnCodes: fgLpns.map((l) => l.code), fgLotCode: fgLot.code, bulkLeft, units: input.units };
  });
}

/** Closes the order. Whatever is left in the tank is written off as process loss. */
export async function completeProductionOrder(ctx: Ctx, id: string, input: { note?: string | null }) {
  requirePerm(ctx, "production.verify");
  return withTransaction(ctx.db, async (session) => {
    const c = col(ctx.db);
    const mo = await loadMo(ctx, id, session);
    if (mo.status !== "FILLING") throw new DomainError("MO_STATE", "Complete the order after filling");
    const bulk = await c.lpns.findOne({ _id: mo.bulkLpnId! }, { session });
    const now = new Date();
    if (bulk) {
      await c.lpns.updateOne({ _id: bulk._id }, { $set: { qty: 0, status: "EMPTY", updatedAt: now }, $inc: { version: 1 } }, { session });
      if (bulk.qty > 0) {
        await ledger(ctx, [{ type: "ADJUST", lpnId: bulk._id, lpnCode: bulk.code, lotId: bulk.lotId, lotCode: bulk.lotCode, itemId: bulk.itemId, itemCode: bulk.itemCode, qtyDelta: -bulk.qty, qtyAfter: 0, uom: bulk.uom, fromLocationId: mo.tankLocationId, fromLocationCode: mo.tankCode, reasonCode: "PROCESS_LOSS", refType: "PRODUCTION_ORDER", refId: mo._id, refCode: mo.code, note: input.note ?? null }], session);
      }
    }
    const open = await c.tasks.find({ refId: mo._id, type: "PICK", status: { $in: ["OPEN", "IN_PROGRESS"] } }, { session }).toArray();
    for (const t of open) await cancelPickTaskInTxn(ctx, t, session);
    await releaseStaged(ctx, { refId: mo._id, refCode: mo.code }, session);
    await c.productionOrders.updateOne(
      { _id: mo._id },
      { $set: { status: "COMPLETED", updatedAt: now }, $push: { events: { status: "COMPLETED", at: now, by: ctx.user.name, note: bulk && bulk.qty > 0 ? `Loss ${bulk.qty} ${bulk.uom}${input.note ? `: ${input.note}` : ""}` : input.note ?? undefined } }, $inc: { version: 1 } },
      { session },
    );
    await audit(ctx, { action: "MO_COMPLETED", entityType: "PRODUCTION_ORDER", entityId: mo._id, entityCode: mo.code, details: { loss: bulk?.qty ?? 0 } }, session);
  });
}

export async function cancelProductionOrder(ctx: Ctx, id: string, input: { reason: string }) {
  requirePerm(ctx, "production.plan");
  if (!input.reason?.trim()) throw new DomainError("REASON", "Give a reason");
  return withTransaction(ctx.db, async (session) => {
    const c = col(ctx.db);
    const mo = await loadMo(ctx, id, session);
    if (!["PLANNED", "RELEASED"].includes(mo.status)) throw new DomainError("MO_STATE", "Only orders that have not started can be cancelled", 409);
    const open = await c.tasks.find({ refId: mo._id, type: "PICK", status: { $in: ["OPEN", "IN_PROGRESS"] } }, { session }).toArray();
    for (const t of open) await cancelPickTaskInTxn(ctx, t, session);
    // Anything already staged goes back to normal stock, with a putaway task back to storage.
    const returned = await releaseStaged(ctx, { refId: mo._id, refCode: mo.code }, session);
    const now = new Date();
    await c.productionOrders.updateOne(
      { _id: mo._id },
      { $set: { status: "CANCELLED", updatedAt: now }, $push: { events: { status: "CANCELLED", at: now, by: ctx.user.name, note: input.reason } }, $inc: { version: 1 } },
      { session },
    );
    await audit(ctx, { action: "MO_CANCELLED", entityType: "PRODUCTION_ORDER", entityId: mo._id, entityCode: mo.code, details: { reason: input.reason, returned } }, session);
    return { returned };
  });
}
