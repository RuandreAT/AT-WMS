/**
 * The whole chain at the pilot site, against a real MongoDB replica set:
 * PO → receive (QUARANTINE) → pick blocked → QC release → putaway → production order →
 * pick → consume into tank → in-process checks → verify → fill 20 L cans → FG release →
 * sales order → ship → trace back to the raw lots and forward to the customer.
 */
import { ObjectId } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { col } from "@/db/collections";
import type { InspectionDoc, LotDoc } from "@/db/types";
import type { Ctx } from "@/domain/context";
import { runHousekeeping } from "@/domain/housekeeping";
import { moveLpn } from "@/domain/inventory";
import { confirmPick } from "@/domain/picking";
import {
  completeProductionOrder,
  consumeIntoTank,
  createProductionOrder,
  fillContainers,
  operatorSignOff,
  recordCheck,
  releaseProductionOrder,
  supervisorVerify,
} from "@/domain/production";
import { DISPATCH_CHECKS, allocateSalesOrder, createSalesOrder, shipSalesOrder } from "@/domain/outbound";
import { decideInspection, placeHold, releaseHold, saveInspection } from "@/domain/qc";
import { receive } from "@/domain/receiving";
import { trace, traceSearch } from "@/domain/trace";
import { dropWorld, makeWorld, PASSWORD, rejects, type World } from "./helpers";

let w: World;
beforeAll(async () => {
  w = await makeWorld("flow");
});
afterAll(async () => dropWorld(w));

const c = () => col(w.db);
const item = async (code: string) => (await c().items.findOne({ code }))!;
const po = async (n: string) => (await c().purchaseOrders.findOne({ poNumber: n }))!;
const ct = async (code: string) => (await c().containerTypes.findOne({ code }))!._id.toHexString();
const lotOf = async (lpnCode: string): Promise<LotDoc> => {
  const lpn = (await c().lpns.findOne({ code: lpnCode }))!;
  return (await c().lots.findOne({ _id: lpn.lotId }))!;
};

/** Fills in the digital QC form with passing answers. */
async function passInspection(ctx: Ctx, lotId: ObjectId): Promise<InspectionDoc> {
  const insp = (await c().inspections.findOne({ lotId }))!;
  return saveInspection(ctx, insp._id.toHexString(), {
    version: insp.version,
    delivery: { deliveryNoteMatch: true, productMatch: true, supplierMatch: true },
    packaging: { tearsHolesLeaks: false, moistureDamage: false, contamination: false, photoTaken: true },
    results: insp.results.map((r) =>
      r.kind === "NUMERIC"
        ? { code: r.code, coaValue: r.target ?? r.lower ?? 1 }
        : r.kind === "RANGE"
          ? { code: r.code, measuredValue: ((r.lower ?? 0) + (r.upper ?? 0)) / 2 }
          : { code: r.code, matches: true, observedText: r.expectedText },
    ),
  });
}

const state: Record<string, string> = {};

describe("inbound: receive into quarantine", () => {
  it("receives PO lines as lots and LPNs in QUARANTINE, with inspections and putaway tasks", async () => {
    const p = await po("DEMO-4500101");
    const res = await receive(w.as.operator, {
      poId: p._id.toHexString(),
      deliveryNote: "DN-77812",
      containerNo: "MSKU1234567",
      checks: { deliveryNoteMatch: true, productMatch: true, supplierMatch: true },
      lines: [
        { poLineNo: 1, supplierBatch: "CN-2611-A", mfgDate: "2026-11-01", expiryDate: "2028-11-01", coaReceived: true, pallets: [{ count: 3, qtyEach: 1000, containerTypeId: await ct("BAG1000KG"), unitsEach: 1 }] },
        { poLineNo: 2, supplierBatch: "BA-0931", expiryDate: "2029-01-01", coaReceived: true, pallets: [{ count: 1, qtyEach: 1000, containerTypeId: await ct("BAG25KG"), unitsEach: 40 }] },
      ],
    });
    expect(res.lpnCodes).toHaveLength(4);
    expect(res.lotCodes).toHaveLength(2);
    expect(res.receipt.code).toMatch(/^GRN-AUDB-\d{6}$/);
    for (const code of res.lpnCodes) {
      const lpn = (await c().lpns.findOne({ code }))!;
      expect(lpn.code).toMatch(/^LPN-AUDB-\d{8}$/);
      expect(lpn.qcStatus).toBe("QUARANTINE");
      expect(lpn.status).toBe("RECEIVED");
      expect(lpn.locationCode).toBe("RCV-DOCK-01");
    }
    const lot = await lotOf(res.lpnCodes[0]);
    expect(lot.qcStatus).toBe("QUARANTINE");
    expect(lot.supplierBatch).toBe("CN-2611-A");
    expect(lot.code).toMatch(/^AUDB-R-\d{6}-\d{3}$/);
    expect(await c().inspections.countDocuments({ lotId: { $in: [lot._id] }, status: "PENDING" })).toBe(1);
    expect(await c().tasks.countDocuments({ type: "PUTAWAY", refId: res.receipt._id })).toBe(4);
    expect((await po("DEMO-4500101")).status).toBe("PARTIALLY_RECEIVED");
    state.cn1 = res.lpnCodes[0];
    state.cn2 = res.lpnCodes[1];
    state.cn3 = res.lpnCodes[2];
    state.bap = res.lpnCodes[3];
  });

  it("receives the preservative from the local supplier", async () => {
    const p = await po("DEMO-4500102");
    const res = await receive(w.as.operator, {
      poId: p._id.toHexString(),
      deliveryNote: "QC-5521",
      checks: { deliveryNoteMatch: true, productMatch: true, supplierMatch: true },
      lines: [{ poLineNo: 1, supplierBatch: "PX-118", expiryDate: "2028-06-30", coaReceived: true, pallets: [{ count: 1, qtyEach: 200, containerTypeId: await ct("DRUM200L") }] }],
    });
    state.pro = res.lpnCodes[0];
  });

  it("refuses a blocked supplier and keeps over-receipt within tolerance", async () => {
    const blocked = (await c().suppliers.findOne({ code: "DEMO-BLOCKED" }))!;
    await rejects(
      receive(w.as.operator, {
        supplierId: blocked._id.toHexString(),
        deliveryNote: "X",
        unplannedReason: "NO_PO_YET",
        checks: { deliveryNoteMatch: true, productMatch: true, supplierMatch: true },
        lines: [{ itemId: (await item("D_CCF"))._id.toHexString(), supplierBatch: "X", coaReceived: false, pallets: [{ count: 1, qtyEach: 10 }] }],
      }),
      "SUPPLIER_BLOCKED",
    );
    const p = await po("DEMO-4500101");
    await rejects(
      receive(w.as.operator, {
        poId: p._id.toHexString(),
        deliveryNote: "DN-2",
        checks: { deliveryNoteMatch: true, productMatch: true, supplierMatch: true },
        lines: [{ poLineNo: 2, supplierBatch: "BA-0932", coaReceived: true, pallets: [{ count: 2, qtyEach: 1000 }] }],
      }),
      "OVER_RECEIPT",
    );
  });

  it("does not let a viewer receive", async () => {
    const p = await po("DEMO-4500101");
    await rejects(
      receive(w.as.viewer, { poId: p._id.toHexString(), deliveryNote: "x", checks: { deliveryNoteMatch: true, productMatch: true, supplierMatch: true }, lines: [] }),
      "FORBIDDEN",
    );
  });
});

describe("storage: putaway with dangerous-goods segregation", () => {
  it("keeps the oxidiser out of general racking and puts it in the oxidiser quarantine bay", async () => {
    await rejects(moveLpn(w.as.operator, { lpnCode: state.cn1, toLocationCode: "RM-A-01-1" }), "DG_SEGREGATION");
    await rejects(moveLpn(w.as.operator, { lpnCode: state.cn1, toLocationCode: "QUA-ACID-01" }), "DG_SEGREGATION");
    const r = await moveLpn(w.as.operator, { lpnCode: state.cn1, toLocationCode: "QUA-OX-01" });
    expect(r.lpn.status).toBe("STORED");
    expect(await c().tasks.countDocuments({ lpnCode: state.cn1, type: "PUTAWAY", status: "DONE" })).toBe(1);
    await moveLpn(w.as.operator, { lpnCode: state.cn2, toLocationCode: "QUA-OX-01" });
    await moveLpn(w.as.operator, { lpnCode: state.bap, toLocationCode: "QUA-GEN-01" });
    await moveLpn(w.as.operator, { lpnCode: state.pro, toLocationCode: "QUA-TOX-01" });
  });
});

describe("the QC gate", () => {
  it("blocks consuming quarantined stock into a tank and logs the attempt", async () => {
    const recipe = (await c().recipes.findOne({ code: "DEMO-CALBOR" }))!;
    const mo = await createProductionOrder(w.as.supervisor, { recipeId: recipe._id.toHexString(), plannedQty: 1000, tankCode: "TNK-01" });
    state.mo = mo._id.toHexString();
    const rel = await releaseProductionOrder(w.as.supervisor, state.mo);
    // Nothing is released yet, so FEFO allocation finds nothing.
    expect(rel.tasks).toBe(0);
    expect(rel.shortages.map((s) => s.itemCode).sort()).toEqual(["AUS_0076", "D_BAP", "L_PRO"]);

    const before = await c().audit.countDocuments({ action: "SCAN_BLOCKED" });
    const err = await rejects(consumeIntoTank(w.as.prodOperator, state.mo, { lpnCode: state.cn1 }), "LOT_QUARANTINE");
    expect(err.message).toMatch(/QUARANTINE/);
    expect(await c().audit.countDocuments({ action: "SCAN_BLOCKED" })).toBe(before + 1);
    const lpn = (await c().lpns.findOne({ code: state.cn1 }))!;
    expect(lpn.status).toBe("STORED");
    expect(lpn.qty).toBe(1000);
  });
});

describe("quality: incoming inspection and release", () => {
  it("does not release until every check passes, and needs the QC manager's signature", async () => {
    const lot = await lotOf(state.cn1);
    const insp = (await c().inspections.findOne({ lotId: lot._id }))!;
    await rejects(decideInspection(w.as.qcManager, insp._id.toHexString(), { decision: "RELEASED", password: PASSWORD }), "QC_INCOMPLETE");
    const saved = await passInspection(w.as.inspector, lot._id);
    expect(saved.outcome).toBe("PASS");
    await rejects(decideInspection(w.as.inspector, insp._id.toHexString(), { decision: "RELEASED", password: PASSWORD }), "FORBIDDEN");
    await rejects(decideInspection(w.as.qcManager, insp._id.toHexString(), { decision: "RELEASED", password: "wrong" }), "SIGNATURE");
    const done = await decideInspection(w.as.qcManager, insp._id.toHexString(), { decision: "RELEASED", password: PASSWORD });
    expect(done.decision).toBe("RELEASED");
    expect((await c().lots.findOne({ _id: lot._id }))!.qcStatus).toBe("RELEASED");
    const lpns = await c().lpns.find({ lotId: lot._id }).toArray();
    expect(lpns.every((l) => l.qcStatus === "RELEASED")).toBe(true);
  });

  it("will not release a failed inspection without a concession", async () => {
    const lot = await lotOf(state.bap);
    const insp = (await c().inspections.findOne({ lotId: lot._id }))!;
    const failed = await saveInspection(w.as.inspector, insp._id.toHexString(), {
      version: insp.version,
      delivery: { deliveryNoteMatch: true, productMatch: true, supplierMatch: true },
      packaging: { tearsHolesLeaks: false, moistureDamage: false, contamination: false, photoTaken: true },
      results: insp.results.map((r) => (r.code === "B" ? { code: r.code, coaValue: 11 } : r.kind === "RANGE" ? { code: r.code, measuredValue: 5.5 } : r.kind === "TEXT" ? { code: r.code, matches: true } : { code: r.code, coaValue: r.target })),
    });
    expect(failed.outcome).toBe("FAIL");
    await rejects(decideInspection(w.as.qcManager, insp._id.toHexString(), { decision: "RELEASED", password: PASSWORD }), "QC_FAILED");
    // The COA was re-issued with the right value: correct it and release.
    await passInspection(w.as.inspector, lot._id);
    await decideInspection(w.as.qcManager, insp._id.toHexString(), { decision: "RELEASED", password: PASSWORD });
    await decideInspection(w.as.qcManager, (await c().inspections.findOne({ lotId: (await lotOf(state.pro))._id }))!._id.toHexString(), {
      decision: "RELEASED",
      password: (await passInspection(w.as.inspector, (await lotOf(state.pro))._id)) && PASSWORD,
    });
  });
});

describe("production: pick, consume, mix, verify, fill", () => {
  it("allocates FEFO from released stock and creates pick tasks to staging", async () => {
    // A second, later-received calcium nitrate lot that stays in quarantine.
    const p = await po("DEMO-4500107");
    const res = await receive(w.as.operator, {
      poId: p._id.toHexString(),
      deliveryNote: "DN-90001",
      checks: { deliveryNoteMatch: true, productMatch: true, supplierMatch: true },
      lines: [{ poLineNo: 2, supplierBatch: "CN-2612-B", expiryDate: "2028-12-01", coaReceived: true, pallets: [{ count: 1, qtyEach: 1000 }] }],
    });
    state.cnQ = res.lpnCodes[0];
    await moveLpn(w.as.operator, { lpnCode: state.cnQ, toLocationCode: "QUA-OX-01" });

    const rel = await releaseProductionOrder(w.as.supervisor, state.mo);
    expect(rel.shortages).toEqual([]);
    const tasks = await c().tasks.find({ refId: new ObjectId(state.mo), type: "PICK", status: "OPEN" }).toArray();
    expect(tasks.map((t) => t.itemCode).sort()).toEqual(["AUS_0076", "D_BAP", "L_PRO"]);
    const cnTask = tasks.find((t) => t.itemCode === "AUS_0076")!;
    expect(cnTask.qty).toBe(600);
    expect(cnTask.lpnCode).toBe(state.cn1);
    expect(cnTask.toLocationCode).toBe("STG-PROD-01");
    state.cnTask = cnTask._id.toHexString();
  });

  it("blocks the pick scan of a quarantined pallet of the same material", async () => {
    const err = await rejects(confirmPick(w.as.operator, { taskId: state.cnTask, lpnCode: state.cnQ }), "LOT_QUARANTINE");
    expect(err.details?.lpnCode).toBe(state.cnQ);
    const blocked = await c().audit.findOne({ action: "SCAN_BLOCKED", entityCode: state.cnQ }, { sort: { at: -1 } });
    expect(blocked?.details).toMatchObject({ code: "LOT_QUARANTINE", action: "PICK" });
    expect(blocked?.userName).toBe("Olivia Operator");
  });

  it("blocks a pallet on hold, then allows it once the hold is lifted", async () => {
    const hold = await placeHold(w.as.qcManager, { targetType: "LPN", code: state.cn2, reasonCode: "QC_INVESTIGATION", note: "Bag looked wet" });
    await rejects(confirmPick(w.as.operator, { taskId: state.cnTask, lpnCode: state.cn2 }), "LPN_ON_HOLD");
    await releaseHold(w.as.qcManager, hold._id.toHexString(), "Dry, checked");
    expect((await c().lpns.findOne({ code: state.cn2 }))!.holdCount).toBe(0);
  });

  it("picks the released pallet; only one of two simultaneous scans succeeds", async () => {
    const attempts = await Promise.allSettled([
      confirmPick(w.as.operator, { taskId: state.cnTask, lpnCode: state.cn1 }),
      confirmPick(w.as.prodOperator, { taskId: state.cnTask, lpnCode: state.cn1 }),
    ]);
    const ok = attempts.filter((a) => a.status === "fulfilled");
    expect(ok).toHaveLength(1);
    const picked = (ok[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof confirmPick>>>).value;
    expect(picked.qty).toBe(600);
    // Production takes the whole pallet to staging on the same LPN; 600 kg of it is for the order.
    expect(picked.split).toBe(false);
    expect(picked.pickedLpnCode).toBe(state.cn1);
    const staged = (await c().lpns.findOne({ code: picked.pickedLpnCode }))!;
    expect(staged.status).toBe("STAGED");
    expect(staged.locationCode).toBe("STG-PROD-01");
    expect(staged.qty).toBe(1000);
    expect(staged.allocatedQty).toBe(600);
    expect(staged.reservations?.map((r) => [r.refId.toHexString(), r.qty])).toEqual([[state.mo, 600]]);
    state.cnStaged = picked.pickedLpnCode;

    for (const t of await c().tasks.find({ refId: new ObjectId(state.mo), type: "PICK", status: "OPEN" }).toArray()) {
      const r = await confirmPick(w.as.operator, { taskId: t._id.toHexString(), lpnCode: t.lpnCode! });
      state[t.itemCode!] = r.pickedLpnCode;
    }
  });

  it("consumes the staged materials into the tank and starts the bulk batch", async () => {
    await rejects(consumeIntoTank(w.as.prodOperator, state.mo, { lpnCode: state.cnQ }), "LOT_QUARANTINE");
    // A pallet scan needs the quantity: nothing is assumed.
    await rejects(consumeIntoTank(w.as.prodOperator, state.mo, { lpnCode: state.cnStaged }), "QTY_REQUIRED");
    await rejects(consumeIntoTank(w.as.prodOperator, state.mo, { lpnCode: state.cnStaged, qty: 700 }), "OVER_CONSUMPTION");
    const first = await consumeIntoTank(w.as.prodOperator, state.mo, { lpnCode: state.cnStaged, qty: 600 });
    expect(first.qty).toBe(600);
    expect(first.bulkLotCode).toMatch(/^AUDB-B-\d{6}-\d{3}$/);
    // Line complete: the rest of the pallet goes back to storage on the same LPN.
    expect(first.warnings.join(" ")).toContain(`Take ${state.cnStaged} back to storage`);
    const back = (await c().lpns.findOne({ code: state.cnStaged }))!;
    expect(back).toMatchObject({ qty: 400, allocatedQty: 0, status: "STORED", reservations: [], reservedFor: null });
    expect(await c().tasks.countDocuments({ lpnId: back._id, type: "PUTAWAY", status: "OPEN" })).toBe(1);

    // Boric acid: 40 bags of 25 kg with bag labels. One scan = one bag; the last 5 kg is typed.
    const bap = (await c().lpns.findOne({ code: state.D_BAP }))!;
    expect(bap.units).toBe(40);
    const bag = await consumeIntoTank(w.as.prodOperator, state.mo, { lpnCode: `${state.D_BAP}-B07` });
    expect(bag).toMatchObject({ bag: 7, qty: 25 });
    await rejects(consumeIntoTank(w.as.prodOperator, state.mo, { lpnCode: `${state.D_BAP}-B07`, qty: 5 }), "BAG_USED");
    await rejects(consumeIntoTank(w.as.prodOperator, state.mo, { lpnCode: `${state.D_BAP}-B41`, qty: 5 }), "BAG_NOT_ON_PALLET");
    await rejects(consumeIntoTank(w.as.prodOperator, state.mo, { lpnCode: `${state.D_BAP}-B08` }), "OVER_CONSUMPTION");
    await consumeIntoTank(w.as.prodOperator, state.mo, { lpnCode: state.D_BAP, qty: 5 });
    const bapAfter = (await c().lpns.findOne({ code: state.D_BAP }))!;
    expect(bapAfter).toMatchObject({ qty: 970, units: 39, bagsUsed: [7], status: "STORED" });

    await consumeIntoTank(w.as.prodOperator, state.mo, { lpnCode: state.L_PRO, qty: 1 });
    const mo = (await c().productionOrders.findOne({ _id: new ObjectId(state.mo) }))!;
    expect(mo.status).toBe("IN_PROGRESS");
    expect(mo.lines.every((l) => l.consumedQty === l.requiredQty)).toBe(true);
    expect(await c().lpns.countDocuments({ status: "STAGED", "reservations.refId": mo._id })).toBe(0);
    const bulk = (await c().lpns.findOne({ _id: mo.bulkLpnId! }))!;
    expect(bulk.locationCode).toBe("TNK-01");
    expect(bulk.status).toBe("IN_PROCESS");
    expect(await c().genealogy.countDocuments({ refId: mo._id, kind: "CONSUME" })).toBe(4);
  });

  it("records in-process checks, operator sign-off and supervisor verification", async () => {
    await recordCheck(w.as.prodOperator, state.mo, { code: "PH", value: 6.1 });
    await recordCheck(w.as.prodOperator, state.mo, { code: "SG", value: 1.35 });
    await recordCheck(w.as.prodOperator, state.mo, { code: "APPEARANCE", text: "Clear, colourless" });
    const mo0 = (await c().productionOrders.findOne({ _id: new ObjectId(state.mo) }))!;
    const fg = await item("DEMO-FG-CALBOR-20");
    await rejects(fillContainers(w.as.prodOperator, state.mo, { fgItemId: fg._id.toHexString(), units: 10 }), "MO_STATE");
    expect(mo0.checks.every((ch) => ch.pass === true)).toBe(true);
    await operatorSignOff(w.as.prodOperator, state.mo, { actualQty: 1000 });
    await rejects(supervisorVerify(w.as.prodOperator, state.mo, { password: PASSWORD }), "FORBIDDEN");
    await supervisorVerify(w.as.supervisor, state.mo, { password: PASSWORD });
    expect((await c().productionOrders.findOne({ _id: new ObjectId(state.mo) }))!.status).toBe("VERIFIED");
  });

  it("fills 20 L cans onto pallets as finished goods in QUARANTINE", async () => {
    const fg = await item("DEMO-FG-CALBOR-20");
    const r = await fillContainers(w.as.prodOperator, state.mo, { fgItemId: fg._id.toHexString(), units: 45 });
    const fgLpns = await c().lpns.find({ itemId: fg._id }).sort({ code: 1 }).toArray();
    expect(fgLpns.map((l) => l.qty)).toEqual([40, 5]); // 40 cans per pallet
    expect(fgLpns.every((l) => l.qcStatus === "QUARANTINE" && l.locationCode === "FIL-LINE-01")).toBe(true);
    const fgLot = (await c().lots.findOne({ _id: fgLpns[0].lotId }))!;
    const mo = (await c().productionOrders.findOne({ _id: new ObjectId(state.mo) }))!;
    expect(fgLot.code).toBe(mo.bulkLotCode); // finished goods keep the batch number of the blend
    expect(fgLot.itemType).toBe("FG");
    const bulk = (await c().lpns.findOne({ _id: mo.bulkLpnId! }))!;
    expect(bulk.qty).toBe(100); // 1000 L - 45 × 20 L
    state.fgLot = fgLot._id.toHexString();
    state.fg1 = fgLpns[0].code;
    state.fg2 = fgLpns[1].code;
    void r;
    await completeProductionOrder(w.as.supervisor, state.mo, { note: "Line flush" });
    expect((await c().lpns.findOne({ _id: mo.bulkLpnId! }))!.status).toBe("EMPTY");
  });
});

describe("outbound: finished-goods release, dispatch and trace", () => {
  it("does not allocate or ship finished goods until QC releases them", async () => {
    await moveLpn(w.as.operator, { lpnCode: state.fg1, toLocationCode: "FG-D-01-1" });
    await moveLpn(w.as.operator, { lpnCode: state.fg2, toLocationCode: "FG-D-01-2" });
    const cust = (await c().customers.findOne({ code: "DEMO-TABLE" }))!;
    const fg = await item("DEMO-FG-CALBOR-20");
    const so = await createSalesOrder(w.as.operator, { customerId: cust._id.toHexString(), customerRef: "PO 8812", lines: [{ itemId: fg._id.toHexString(), qty: 40 }] });
    state.so = so._id.toHexString();
    const a = await allocateSalesOrder(w.as.operator, state.so);
    expect(a.shortages[0]).toMatchObject({ itemCode: "DEMO-FG-CALBOR-20", short: 40 });

    const insp = (await c().inspections.findOne({ lotId: new ObjectId(state.fgLot) }))!;
    expect(insp.type).toBe("FG");
    await passInspection(w.as.inspector, insp.lotId);
    await decideInspection(w.as.qcManager, insp._id.toHexString(), { decision: "RELEASED", password: PASSWORD });

    const b = await allocateSalesOrder(w.as.operator, state.so);
    expect(b.shortages).toEqual([]);
    // FEFO within one batch clears the part pallet (5 cans) before breaking the full one.
    const tasks = await c().tasks.find({ refId: so._id, type: "PICK", status: "OPEN" }).sort({ code: 1 }).toArray();
    expect(tasks.map((t) => [t.lpnCode, t.qty])).toEqual([
      [state.fg2, 5],
      [state.fg1, 35],
    ]);
    for (const t of tasks) await confirmPick(w.as.operator, { taskId: t._id.toHexString(), lpnCode: t.lpnCode! });
  });

  it("needs the full dispatch checklist and a signature to ship", async () => {
    const all = Object.fromEntries(DISPATCH_CHECKS.map((ch) => [ch.key, true]));
    await rejects(shipSalesOrder(w.as.supervisor, state.so, { checklist: { ...all, noLeaks: false }, password: PASSWORD }), "CHECKLIST");
    await rejects(shipSalesOrder(w.as.operator, state.so, { checklist: all, password: PASSWORD }), "FORBIDDEN");
    const shp = await shipSalesOrder(w.as.supervisor, state.so, { checklist: all, carrier: "Demo Freight", vehicleRef: "TRK-12", password: PASSWORD });
    expect(shp.lpns.reduce((n, l) => n + l.qty, 0)).toBe(40);
    expect(shp.lpns.map((l) => l.lpnCode)).toContain(state.fg2);
    expect((await c().lpns.findOne({ code: state.fg2 }))!.status).toBe("SHIPPED");
    expect((await c().lpns.findOne({ code: state.fg1 }))!.qty).toBe(5); // 5 cans stay in stock
    expect((await c().salesOrders.findOne({ _id: new ObjectId(state.so) }))!.status).toBe("SHIPPED");
  });

  it("traces the finished goods back to the raw lots, supplier batches and POs", async () => {
    const t = await trace(w.as.viewer, new ObjectId(state.fgLot), "backward");
    const raws = t.lots.filter((l) => l.itemType === "RAW");
    expect(raws.map((l) => l.supplierBatch).sort()).toEqual(["BA-0931", "CN-2611-A", "PX-118"]);
    expect(raws.map((l) => l.poNumber).sort()).toEqual(["DEMO-4500101", "DEMO-4500101", "DEMO-4500102"]);
    expect(raws.some((l) => l.supplierBatch === "CN-2612-B")).toBe(false); // the quarantined lot never went in
  });

  it("recalls forward from a raw lot to the customer who received it", async () => {
    const raw = await lotOf(state.cn1);
    const t = await trace(w.as.viewer, raw._id, "forward");
    expect(t.lots.some((l) => l.id === state.fgLot)).toBe(true);
    expect(t.shipments.length).toBeGreaterThan(0);
    expect(t.shipments.every((s) => s.customerName === "DEMO Tablelands Growers")).toBe(true);
    expect(t.shipments.reduce((n, s) => n + s.qty, 0)).toBe(40);
    const hits = await traceSearch(w.as.viewer, "CN-2611-A");
    expect(hits.length).toBeGreaterThan(0);
  });
});

describe("data integrity", () => {
  it("keeps the ledger in balance with every LPN", async () => {
    const sums = await c()
      .txns.aggregate<{ _id: ObjectId; total: number }>([{ $match: { lpnId: { $ne: null } } }, { $group: { _id: "$lpnId", total: { $sum: "$qtyDelta" } } }])
      .toArray();
    const byId = new Map(sums.map((s) => [s._id.toHexString(), Math.round(s.total * 1000) / 1000]));
    const lpns = await c().lpns.find({}).toArray();
    expect(lpns.length).toBeGreaterThanOrEqual(10); // production picks keep the pallet LPN, no splits
    for (const l of lpns) {
      const expected = l.status === "SHIPPED" ? 0 : l.qty;
      expect([l.code, byId.get(l._id.toHexString()) ?? 0]).toEqual([l.code, expected]);
    }
  });

  it("lets the database itself refuse bad documents", async () => {
    const lpn = (await c().lpns.findOne({ code: state.cn1 }))!;
    await expect(c().lpns.updateOne({ _id: lpn._id }, { $set: { qty: -5 } })).rejects.toMatchObject({ code: 121 });
    await expect(c().lpns.updateOne({ _id: lpn._id }, { $set: { qcStatus: "APPROVED" as never } })).rejects.toMatchObject({ code: 121 });
    await expect(c().lpns.insertOne({ ...lpn, _id: new ObjectId(), code: "PALLET-1" })).rejects.toMatchObject({ code: 121 });
    await expect(c().lpns.insertOne({ ...lpn, _id: new ObjectId() })).rejects.toMatchObject({ code: 11000 });
  });

  it("runs the nightly housekeeping and expires lots past their date", async () => {
    const lot = await lotOf(state.cn2);
    await c().lots.updateOne({ _id: lot._id }, { $set: { expiryDate: new Date("2026-01-01") } });
    const report = await runHousekeeping(w.db);
    const au = report.find((r) => r.site === "AU-DB")!;
    expect(au.expiredLots).toContain(lot.code);
    expect(au.overduePos).toBeGreaterThanOrEqual(2);
    expect((await c().lpns.findOne({ code: state.cn2 }))!.qcStatus).toBe("EXPIRED");
  });
});
