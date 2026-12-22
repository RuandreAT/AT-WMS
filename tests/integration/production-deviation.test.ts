/**
 * Supervisor deviations on a production order: signing off with a material short and a check
 * out of spec, and an administrator verifying a batch they signed off themselves.
 */
import { ObjectId } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { col } from "@/db/collections";
import type { LpnDoc } from "@/db/types";
import { createProductionOrder, operatorSignOff, recordCheck, supervisorVerify } from "@/domain/production";
import { dropWorld, makeWorld, PASSWORD, rejects, type World } from "./helpers";

let w: World;
beforeAll(async () => {
  w = await makeWorld("deviation");
});
afterAll(async () => dropWorld(w));

const c = () => col(w.db);

/** A production order in IN_PROGRESS with everything added except the last 50 kg of line 10. */
async function moInProgress(tankCode: string): Promise<string> {
  const recipe = (await c().recipes.findOne({ code: "DEMO-CALBOR" }))!;
  const mo = await createProductionOrder(w.as.supervisor, { recipeId: recipe._id.toHexString(), plannedQty: 1000, tankCode });
  const tank = (await c().locations.findOne({ siteId: w.site._id, code: tankCode }))!;
  const now = new Date();
  const bulk: LpnDoc = {
    _id: new ObjectId(),
    siteId: w.site._id,
    code: `LPN-TEST-0000000${tankCode.slice(-1)}`,
    itemId: mo.productItemId,
    itemCode: mo.productItemCode,
    itemName: mo.productItemName,
    itemType: "BULK",
    lotId: new ObjectId(),
    lotCode: `TEST-B-${tankCode}`,
    qty: 0,
    uom: mo.uom,
    allocatedQty: 0,
    locationId: tank._id,
    locationCode: tank.code,
    status: "IN_PROCESS",
    qcStatus: "QUARANTINE",
    holdCount: 0,
    source: "PRODUCTION",
    createdAt: now,
    updatedAt: now,
    version: 0,
  };
  await c().lpns.insertOne(bulk);
  const lines = mo.lines.map((l, i) => ({ ...l, consumedQty: i === 0 ? l.requiredQty - 50 : l.requiredQty }));
  await c().productionOrders.updateOne(
    { _id: mo._id },
    { $set: { status: "IN_PROGRESS", lines, bulkLpnId: bulk._id, bulkLotId: bulk.lotId, bulkLotCode: bulk.lotCode }, $inc: { version: 1 } },
  );
  return mo._id.toHexString();
}

describe("production deviations", () => {
  let mo: string;

  it("blocks sign-off while a material is short or a check is missing", async () => {
    mo = await moInProgress("TNK-01");
    await recordCheck(w.as.prodOperator, mo, { code: "PH", value: 5.4 });
    const err = await rejects(operatorSignOff(w.as.prodOperator, mo, { actualQty: 1000 }), "LINES_INCOMPLETE");
    expect(err.message).toContain("A supervisor can sign off with a deviation");
  });

  it("needs a reason, a note and a supervisor's password", async () => {
    const base = { actualQty: 1000 };
    await rejects(operatorSignOff(w.as.prodOperator, mo, { ...base, override: { note: "Ran out of stock", supervisorUsername: "sup", supervisorPassword: PASSWORD } }), "REASON");
    await rejects(operatorSignOff(w.as.prodOperator, mo, { ...base, override: { reasonCode: "MATERIAL_SHORT", note: "", supervisorUsername: "sup", supervisorPassword: PASSWORD } }), "REASON");
    await rejects(operatorSignOff(w.as.prodOperator, mo, { ...base, override: { reasonCode: "MATERIAL_SHORT", note: "Ran out of stock", supervisorUsername: "sup", supervisorPassword: "wrong" } }), "SIGNATURE");
    // An operator cannot approve their own deviation.
    await rejects(operatorSignOff(w.as.prodOperator, mo, { ...base, override: { reasonCode: "MATERIAL_SHORT", note: "Ran out of stock", supervisorPassword: PASSWORD } }), "NOT_ALLOWED");
  });

  it("signs off with a supervisor-approved deviation", async () => {
    await operatorSignOff(w.as.prodOperator, mo, {
      actualQty: 990,
      override: { reasonCode: "MATERIAL_SHORT", note: "Only 550 kg on site; QC agreed", supervisorUsername: "sup", supervisorPassword: PASSWORD },
    });
    const doc = (await c().productionOrders.findOne({ _id: new ObjectId(mo) }))!;
    expect(doc.status).toBe("MIXED");
    expect(doc.deviations).toHaveLength(1);
    const d = doc.deviations![0];
    expect(d.stage).toBe("SIGN_OFF");
    expect(d.approvedBy.name).toBe("Sam Supervisor");
    expect(d.recordedBy.name).toBe("Pat Production");
    expect(d.checkCodes).toEqual(["PH"]);
    expect(d.items.some((x) => x.includes("not added"))).toBe(true);
    expect(d.items.some((x) => x.includes("SG") || x.toLowerCase().includes("specific gravity"))).toBe(true);
    expect(await c().audit.countDocuments({ action: "MO_DEVIATION", entityId: doc._id })).toBe(1);
  });

  it("lets the supervisor verify: the failed pH was accepted at sign-off", async () => {
    await supervisorVerify(w.as.supervisor, mo, { password: PASSWORD });
    expect((await c().productionOrders.findOne({ _id: new ObjectId(mo) }))!.status).toBe("VERIFIED");
  });

  it("lets an administrator verify a batch they signed off, as a recorded deviation", async () => {
    const mo2 = await moInProgress("TNK-02");
    for (const code of ["PH", "SG"]) await recordCheck(w.as.admin, mo2, { code, value: code === "PH" ? 6 : 1.35 });
    await recordCheck(w.as.admin, mo2, { code: "APPEARANCE", text: "pass" });
    await c().productionOrders.updateOne({ _id: new ObjectId(mo2) }, [{ $set: { lines: { $map: { input: "$lines", in: { $mergeObjects: ["$$this", { consumedQty: "$$this.requiredQty" }] } } } } }]);
    await operatorSignOff(w.as.admin, mo2, { actualQty: 1000 });
    const err = await rejects(supervisorVerify(w.as.admin, mo2, { password: PASSWORD }), "FOUR_EYES");
    expect(err.message).toContain("verify with a deviation");
    // A production operator has no override right.
    await rejects(supervisorVerify(w.as.prodOperator, mo2, { password: PASSWORD, override: { reasonCode: "NO_SECOND_PERSON", note: "Night shift" } }), "FORBIDDEN");
    await supervisorVerify(w.as.admin, mo2, { password: PASSWORD, override: { reasonCode: "NO_SECOND_PERSON", note: "Night shift, no supervisor on site" } });
    const doc = (await c().productionOrders.findOne({ _id: new ObjectId(mo2) }))!;
    expect(doc.status).toBe("VERIFIED");
    expect(doc.deviations?.[0]).toMatchObject({ stage: "VERIFY", fourEyesWaived: true, reasonCode: "NO_SECOND_PERSON" });
  });
});
