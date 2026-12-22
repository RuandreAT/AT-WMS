/**
 * Base data every installation needs: the nine manufacturing sites, a warehouse layout per
 * site (full layout for the pilot, Dimbulah AU-DB), container types, reason codes, settings,
 * and the raw-material master with QC specs from the RAW_DETAILS sheet of QC-INC-AU-DB.
 *
 * Idempotent: rows are matched on their natural key and only inserted when missing, so
 * running it again never overwrites changes made in the app.
 */
import { ObjectId, type Db } from "mongodb";
import { col } from "../collections";
import type { DgGroup, LocationDoc, LocationType, QcSpecDoc, SiteDoc, SpecParameter, Uom } from "../types";
import { DEFAULT_SETTINGS } from "@/domain/context";
import { DEVIATION_REASONS } from "@/domain/deviations";
import { parseRange } from "@/domain/qc-rules";
import rawMaterials from "./raw-materials.json";

export const SITES: Omit<SiteDoc, "_id" | "createdAt" | "updatedAt" | "active">[] = [
  { code: "AU-DB", shortCode: "AUDB", name: "Dimbulah", country: "Australia", region: "Queensland", timezone: "Australia/Brisbane", isPilot: true },
  { code: "AU-NR", shortCode: "AUNR", name: "Northern Rivers", country: "Australia", region: "New South Wales", timezone: "Australia/Sydney" },
  { code: "NZ-AK", shortCode: "NZAK", name: "Auckland", country: "New Zealand", region: "Auckland", timezone: "Pacific/Auckland" },
  { code: "ZA-WL", shortCode: "ZAWL", name: "Wellington", country: "South Africa", region: "Western Cape", timezone: "Africa/Johannesburg" },
  { code: "ZA-BR", shortCode: "ZABR", name: "Bredell", country: "South Africa", region: "Gauteng", timezone: "Africa/Johannesburg" },
  { code: "MW-01", shortCode: "MW01", name: "Malawi", country: "Malawi", region: "Malawi", timezone: "Africa/Blantyre" },
  { code: "US-PR", shortCode: "USPR", name: "Princeton", country: "United States", region: "Midwest", timezone: "America/Chicago" },
  { code: "US-CH", shortCode: "USCH", name: "Chowchilla", country: "United States", region: "California", timezone: "America/Los_Angeles" },
  { code: "US-HF", shortCode: "USHF", name: "Hanford", country: "United States", region: "California", timezone: "America/Los_Angeles" },
];

export const CONTAINER_TYPES: { code: string; name: string; capacity: number; uom: Uom; isBulk: boolean; tareKg?: number }[] = [
  { code: "BAG25KG", name: "25 kg bag", capacity: 25, uom: "kg", isBulk: false, tareKg: 0.2 },
  { code: "BAG1000KG", name: "1000 kg bulk bag", capacity: 1000, uom: "kg", isBulk: true, tareKg: 3 },
  { code: "DRUM200L", name: "200 L drum", capacity: 200, uom: "L", isBulk: false, tareKg: 9 },
  { code: "IBC1000L", name: "1000 L IBC", capacity: 1000, uom: "L", isBulk: true, tareKg: 60 },
  { code: "CAN20L", name: "20 L can", capacity: 20, uom: "L", isBulk: false, tareKg: 1 },
  { code: "CAN5L", name: "5 L can", capacity: 5, uom: "L", isBulk: false, tareKg: 0.3 },
  { code: "PALLET", name: "Pallet (mixed)", capacity: 1, uom: "EA", isBulk: false },
];

export const REASON_CODES: { category: "ADJUSTMENT" | "HOLD" | "REJECT" | "COUNT" | "UNPLANNED_RECEIPT" | "MOVE" | "SCRAP" | "DEVIATION"; code: string; description: string }[] = [
  { category: "ADJUSTMENT", code: "DAMAGED", description: "Damaged in storage or handling" },
  { category: "ADJUSTMENT", code: "SPILLAGE", description: "Spillage or leak" },
  { category: "ADJUSTMENT", code: "FOUND", description: "Stock found" },
  { category: "ADJUSTMENT", code: "WEIGH_CORRECTION", description: "Re-weighed: correction to received weight" },
  { category: "ADJUSTMENT", code: "DATA_ERROR", description: "Correction of a data entry error" },
  { category: "ADJUSTMENT", code: "SAMPLE_TAKEN", description: "Quantity taken as a QC sample" },
  { category: "HOLD", code: "QC_INVESTIGATION", description: "QC investigation" },
  { category: "HOLD", code: "CUSTOMER_COMPLAINT", description: "Customer complaint" },
  { category: "HOLD", code: "DAMAGED_PACKAGING", description: "Damaged packaging" },
  { category: "HOLD", code: "MISSING_COA", description: "COA missing or incomplete" },
  { category: "HOLD", code: "LABEL_ERROR", description: "Label error" },
  { category: "HOLD", code: "RECALL", description: "Recall in progress" },
  { category: "REJECT", code: "OUT_OF_SPEC", description: "Out of specification" },
  { category: "REJECT", code: "CONTAMINATED", description: "Contaminated" },
  { category: "REJECT", code: "WRONG_PRODUCT", description: "Wrong product delivered" },
  { category: "COUNT", code: "COUNT_VARIANCE", description: "Cycle count variance" },
  { category: "UNPLANNED_RECEIPT", code: "NO_PO_YET", description: "Purchase order not yet raised" },
  { category: "UNPLANNED_RECEIPT", code: "SAMPLE_DELIVERY", description: "Supplier sample delivery" },
  { category: "UNPLANNED_RECEIPT", code: "CUSTOMER_RETURN", description: "Return from customer" },
  { category: "MOVE", code: "REORGANISE", description: "Warehouse reorganisation" },
  { category: "SCRAP", code: "EXPIRED", description: "Expired stock disposed" },
  { category: "SCRAP", code: "PROCESS_LOSS", description: "Process loss in production" },
  ...DEVIATION_REASONS.map((r) => ({ category: "DEVIATION" as const, ...r })),
];

type LocSpec = Omit<LocationDoc, "_id" | "siteId" | "createdAt" | "updatedAt" | "holdCount" | "active" | "blocked" | "sequence"> & { blocked?: boolean };

function loc(code: string, name: string, type: LocationType, zone: string, extra: Partial<LocSpec> = {}): LocSpec {
  const pickable = !["RECEIVING", "TANK", "FILLING", "REJECT", "RETENTION", "DISPATCH"].includes(type);
  return { code, name, type, zone, dgGroupsAllowed: [], maxLpns: null, capacityQty: null, pickable, ...extra };
}

function rack(prefix: string, zone: string, type: LocationType, aisles: string[], racks: number, levels: number, dg: DgGroup[] = []): LocSpec[] {
  const out: LocSpec[] = [];
  for (const aisle of aisles) {
    for (let r = 1; r <= racks; r++) {
      for (let l = 1; l <= levels; l++) {
        const rr = String(r).padStart(2, "0");
        out.push(
          loc(`${prefix}-${aisle}-${rr}-${l}`, `${zone} aisle ${aisle}, bay ${rr}, level ${l}`, type, zone, {
            aisle,
            rack: rr,
            level: String(l),
            maxLpns: 1,
            dgGroupsAllowed: dg,
          }),
        );
      }
    }
  }
  return out;
}

/** The full Dimbulah layout. */
export function pilotLayout(): LocSpec[] {
  const n = (i: number) => String(i).padStart(2, "0");
  return [
    loc("RCV-DOCK-01", "Receiving dock 1", "RECEIVING", "Receiving"),
    loc("RCV-DOCK-02", "Receiving dock 2", "RECEIVING", "Receiving"),
    ...[1, 2, 3, 4].map((i) => loc(`QUA-GEN-${n(i)}`, `Quarantine cage, general ${i}`, "QUARANTINE", "Quarantine", { maxLpns: 6 })),
    loc("QUA-ACID-01", "Quarantine bund, acids", "QUARANTINE", "Quarantine", { dgGroupsAllowed: ["ACID"], maxLpns: 4 }),
    loc("QUA-ALK-01", "Quarantine bund, alkalis", "QUARANTINE", "Quarantine", { dgGroupsAllowed: ["ALKALI"], maxLpns: 4 }),
    loc("QUA-OX-01", "Quarantine bay, oxidisers", "QUARANTINE", "Quarantine", { dgGroupsAllowed: ["OXIDISER"], maxLpns: 6 }),
    loc("QUA-TOX-01", "Quarantine bund, toxic", "QUARANTINE", "Quarantine", { dgGroupsAllowed: ["TOXIC"], maxLpns: 2 }),
    ...rack("RM", "Raw materials", "STORAGE", ["A", "B", "C"], 6, 3),
    ...[1, 2, 3, 4, 5, 6].map((i) => loc(`BULK-${n(i)}`, `Bulk floor ${i}`, "BULK", "Bulk floor", { maxLpns: 10 })),
    ...[1, 2, 3].map((i) => loc(`DGB-ACID-${n(i)}`, `Acid bund ${i}`, "DG_BUND", "DG store", { dgGroupsAllowed: ["ACID"], maxLpns: 4 })),
    ...[1, 2].map((i) => loc(`DGB-ALK-${n(i)}`, `Alkali bund ${i}`, "DG_BUND", "DG store", { dgGroupsAllowed: ["ALKALI"], maxLpns: 4 })),
    ...[1, 2, 3].map((i) => loc(`DGB-OX-${n(i)}`, `Oxidiser bay ${i}`, "DG_BUND", "DG store", { dgGroupsAllowed: ["OXIDISER"], maxLpns: 6 })),
    loc("DGB-TOX-01", "Toxic store", "DG_BUND", "DG store", { dgGroupsAllowed: ["TOXIC"], maxLpns: 4 }),
    loc("STG-PROD-01", "Production staging 1", "STAGING", "Production"),
    loc("STG-PROD-02", "Production staging 2", "STAGING", "Production"),
    ...[
      [1, 5000],
      [2, 5000],
      [3, 10000],
      [4, 10000],
      [5, 20000],
      [6, 20000],
    ].map(([i, cap]) => loc(`TNK-${n(i)}`, `Mixing tank ${i} (${cap.toLocaleString("en-AU")} L)`, "TANK", "Production", { capacityQty: cap })),
    loc("FIL-LINE-01", "Filling line 1", "FILLING", "Production"),
    ...rack("FG", "Finished goods", "FG", ["D", "E"], 5, 3),
    ...[1, 2, 3, 4].map((i) => loc(`FG-FLOOR-${n(i)}`, `Finished goods floor (IBCs) ${i}`, "FG", "Finished goods", { maxLpns: 8 })),
    loc("DSP-BAY-01", "Dispatch bay 1", "DISPATCH", "Dispatch"),
    loc("DSP-BAY-02", "Dispatch bay 2", "DISPATCH", "Dispatch"),
    loc("REJ-CAGE-01", "Reject cage", "REJECT", "Quarantine", { maxLpns: 20 }),
    loc("RET-STORE-01", "Retention sample store", "RETENTION", "QC lab"),
  ];
}

/** A small starter layout for the other sites, to be extended in Admin › Locations. */
export function starterLayout(): LocSpec[] {
  return [
    loc("RCV-DOCK-01", "Receiving dock", "RECEIVING", "Receiving"),
    loc("QUA-GEN-01", "Quarantine area", "QUARANTINE", "Quarantine", { maxLpns: 10 }),
    loc("QUA-DG-01", "Quarantine DG bund", "QUARANTINE", "Quarantine", { dgGroupsAllowed: ["ACID", "ALKALI", "OXIDISER", "TOXIC"], maxLpns: 4 }),
    ...rack("RM", "Raw materials", "STORAGE", ["A"], 4, 3),
    loc("DGB-ACID-01", "Acid bund", "DG_BUND", "DG store", { dgGroupsAllowed: ["ACID"], maxLpns: 4 }),
    loc("DGB-ALK-01", "Alkali bund", "DG_BUND", "DG store", { dgGroupsAllowed: ["ALKALI"], maxLpns: 4 }),
    loc("DGB-OX-01", "Oxidiser bay", "DG_BUND", "DG store", { dgGroupsAllowed: ["OXIDISER"], maxLpns: 4 }),
    loc("STG-PROD-01", "Production staging", "STAGING", "Production"),
    loc("TNK-01", "Mixing tank 1 (10,000 L)", "TANK", "Production", { capacityQty: 10000 }),
    loc("FIL-LINE-01", "Filling line", "FILLING", "Production"),
    loc("FG-FLOOR-01", "Finished goods floor", "FG", "Finished goods", { maxLpns: 20 }),
    loc("DSP-BAY-01", "Dispatch bay", "DISPATCH", "Dispatch"),
    loc("REJ-CAGE-01", "Reject cage", "REJECT", "Quarantine", { maxLpns: 10 }),
    loc("RET-STORE-01", "Retention sample store", "RETENTION", "QC lab"),
  ];
}

export async function insertLocations(db: Db, siteId: ObjectId, specs: LocSpec[]): Promise<number> {
  const c = col(db);
  const now = new Date();
  const max = await c.locations.find({ siteId }).sort({ sequence: -1 }).limit(1).next();
  let seq = (max?.sequence ?? 0) + 10;
  let created = 0;
  for (const s of specs) {
    const res = await c.locations.updateOne(
      { siteId, code: s.code },
      { $setOnInsert: { ...s, siteId, blocked: s.blocked ?? false, holdCount: 0, sequence: seq, active: true, createdAt: now, updatedAt: now } },
      { upsert: true },
    );
    if (res.upsertedCount) {
      created++;
      seq += 10;
    }
  }
  return created;
}

interface RawSeed {
  code: string;
  name: string;
  baseUom: Uom;
  specificGravity: number;
  dgGroup: DgGroup;
  dgClass: string | null;
  unNumber: string | null;
  packingGroup: string | null;
  dataFlags: string[];
  spec: { code: string; name: string; unit: string; kind: "NUMERIC" | "RANGE" | "TEXT"; target?: number; tolerancePct?: number; expectedText?: string }[];
}

export async function seedRawMaterials(db: Db): Promise<{ items: number; specs: number }> {
  const c = col(db);
  const now = new Date();
  let items = 0;
  let specs = 0;
  for (const r of rawMaterials as RawSeed[]) {
    const res = await c.items.findOneAndUpdate(
      { code: r.code },
      {
        $setOnInsert: {
          code: r.code,
          name: r.name,
          type: "RAW",
          baseUom: r.baseUom,
          specificGravity: r.specificGravity,
          financialCode: r.code.startsWith("TMP_") ? null : r.code,
          qcRequired: true,
          shelfLifeDays: 730,
          retestDays: null,
          dgGroup: r.dgGroup,
          dgClass: r.dgClass,
          unNumber: r.unNumber,
          packingGroup: r.packingGroup,
          storageNotes: null,
          reorderPoint: null,
          defaultContainerTypeId: null,
          dataFlags: r.dataFlags,
          active: true,
          createdAt: now,
          updatedAt: now,
        },
      },
      { upsert: true, returnDocument: "after", includeResultMetadata: true },
    );
    const item = res.value!;
    if (res.lastErrorObject?.upserted) items++;
    if (!(await c.qcSpecs.findOne({ itemId: item._id }))) {
      const parameters: SpecParameter[] = r.spec.map((p) => {
        if (p.kind === "RANGE") {
          const range = parseRange(p.expectedText);
          return { code: p.code, name: p.name, unit: p.unit, kind: "RANGE", lower: range?.lower ?? null, upper: range?.upper ?? null, expectedText: p.expectedText ?? null };
        }
        if (p.kind === "NUMERIC") return { code: p.code, name: p.name, unit: p.unit, kind: "NUMERIC", target: p.target ?? null, tolerancePct: p.tolerancePct ?? 20 };
        return { code: p.code, name: p.name, unit: p.unit, kind: "TEXT", expectedText: p.expectedText ?? null };
      });
      const spec: QcSpecDoc = {
        _id: new ObjectId(),
        itemId: item._id,
        itemCode: item.code,
        version: 1,
        status: "APPROVED",
        defaultTolerancePct: 20,
        parameters,
        effectiveFrom: now,
        approvedBy: null,
        notes: "Imported from RAW_DETAILS (QC-INC-AU-DB)",
        createdAt: now,
        updatedAt: now,
      };
      await c.qcSpecs.insertOne(spec);
      specs++;
    }
  }
  return { items, specs };
}

export async function seedBase(db: Db) {
  const c = col(db);
  const now = new Date();
  const report = { sites: 0, locations: 0, containerTypes: 0, reasonCodes: 0, items: 0, specs: 0 };

  for (const s of SITES) {
    const res = await c.sites.updateOne(
      { code: s.code },
      { $setOnInsert: { ...s, isPilot: s.isPilot ?? false, active: true, createdAt: now, updatedAt: now } },
      { upsert: true },
    );
    report.sites += res.upsertedCount;
  }
  const sites = await c.sites.find({}).toArray();
  for (const site of sites) {
    await c.settings.updateOne({ siteId: site._id }, { $setOnInsert: { siteId: site._id, ...DEFAULT_SETTINGS, updatedAt: now } }, { upsert: true });
    if (!(await c.locations.findOne({ siteId: site._id }))) {
      report.locations += await insertLocations(db, site._id, site.isPilot ? pilotLayout() : starterLayout());
    }
  }
  for (const ct of CONTAINER_TYPES) {
    const res = await c.containerTypes.updateOne(
      { code: ct.code },
      { $setOnInsert: { ...ct, tareKg: ct.tareKg ?? null, active: true, createdAt: now, updatedAt: now } },
      { upsert: true },
    );
    report.containerTypes += res.upsertedCount;
  }
  for (const rc of REASON_CODES) {
    const res = await c.reasonCodes.updateOne({ category: rc.category, code: rc.code }, { $setOnInsert: { ...rc, active: true } }, { upsert: true });
    report.reasonCodes += res.upsertedCount;
  }
  const raw = await seedRawMaterials(db);
  report.items = raw.items;
  report.specs = raw.specs;
  await c.migrations.updateOne({ _id: "seed:base" }, { $set: { appliedAt: now, description: `Base data: ${JSON.stringify(report)}` } }, { upsert: true });
  return report;
}
