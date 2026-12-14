/**
 * Collection definitions: a $jsonSchema validator and the indexes for every collection.
 * Applied by src/db/migrate.ts (idempotent: creates missing collections, re-applies validators
 * with collMod, and creates missing indexes).
 *
 * Validators use validationLevel "strict" and validationAction "error": a document that breaks
 * the rules is refused by the database itself, whatever code wrote it. They pin down the fields
 * the rest of the system relies on (identity, references, status enums, quantities >= 0) and
 * leave room for optional fields to be added without a migration.
 */
import type { IndexDescription } from "mongodb";
import {
  DG_GROUPS,
  HOLD_TARGETS,
  INSPECTION_TYPES,
  ITEM_TYPES,
  LOCATION_TYPES,
  LPN_STATUSES,
  MO_STATUSES,
  PO_STATUSES,
  QC_STATUSES,
  ROLES,
  SO_STATUSES,
  SUPPLIER_STATUSES,
  TASK_STATUSES,
  TASK_TYPES,
  TXN_TYPES,
  UOMS,
} from "./types";

type Schema = Record<string, unknown>;

const oid: Schema = { bsonType: "objectId" };
const date: Schema = { bsonType: "date" };
const bool: Schema = { bsonType: "bool" };
const num: Schema = { bsonType: ["double", "int", "long", "decimal"] };
const nonNeg: Schema = { ...num, minimum: 0 };
const str = (min = 1, max = 500): Schema => ({ bsonType: "string", minLength: min, maxLength: max });
const anyStr: Schema = { bsonType: "string", maxLength: 5000 };
const oneOf = (values: readonly string[]): Schema => ({ bsonType: "string", enum: [...values] });
const nullable = (s: Schema): Schema => {
  const types = Array.isArray(s.bsonType) ? s.bsonType : [s.bsonType];
  const out: Schema = { ...s, bsonType: [...types, "null"] };
  if (Array.isArray(s.enum)) out.enum = [...(s.enum as unknown[]), null];
  return out;
};
const arr = (items: Schema, extra: Schema = {}): Schema => ({ bsonType: "array", items, ...extra });
const obj = (required: string[], properties: Record<string, Schema>): Schema => ({
  bsonType: "object",
  required,
  properties,
});
const stamp = obj(["userId", "name", "at"], { userId: oid, name: str(1, 120), at: date });
const statusEvent = obj(["status", "at", "by"], { status: str(1, 40), at: date, by: str(1, 120), note: nullable(anyStr) });
const uom = oneOf(UOMS);

export interface CollectionDef {
  name: string;
  validator: Schema;
  indexes: IndexDescription[];
}

const v = (required: string[], properties: Record<string, Schema>): Schema => ({
  $jsonSchema: obj(["_id", ...required], { _id: properties._id ?? oid, ...properties }),
});

export const COLLECTIONS: CollectionDef[] = [
  // ------------------------------------------------------------------ master data
  {
    name: "sites",
    validator: v(["code", "shortCode", "name", "country", "timezone", "active", "createdAt", "updatedAt"], {
      code: { bsonType: "string", pattern: "^[A-Z]{2}-[A-Z0-9]{2,4}$" },
      shortCode: { bsonType: "string", pattern: "^[A-Z0-9]{3,6}$" },
      name: str(1, 120),
      country: str(2, 80),
      region: anyStr,
      timezone: str(3, 60),
      active: bool,
      isPilot: bool,
      createdAt: date,
      updatedAt: date,
    }),
    indexes: [
      { key: { code: 1 }, name: "code_unique", unique: true },
      { key: { shortCode: 1 }, name: "shortCode_unique", unique: true },
    ],
  },
  {
    name: "locations",
    validator: v(
      ["siteId", "code", "name", "type", "zone", "dgGroupsAllowed", "pickable", "blocked", "holdCount", "sequence", "active"],
      {
        siteId: oid,
        code: { bsonType: "string", pattern: "^[A-Z0-9][A-Z0-9-]{1,39}$" },
        name: str(1, 120),
        type: oneOf(LOCATION_TYPES),
        zone: str(1, 40),
        dgGroupsAllowed: arr(oneOf(DG_GROUPS)),
        maxLpns: nullable({ ...num, minimum: 1 }),
        capacityQty: nullable(nonNeg),
        pickable: bool,
        blocked: bool,
        holdCount: { ...num, minimum: 0 },
        sequence: num,
        active: bool,
      },
    ),
    indexes: [
      { key: { siteId: 1, code: 1 }, name: "site_code_unique", unique: true },
      { key: { siteId: 1, type: 1, active: 1, sequence: 1 }, name: "site_type_seq" },
      { key: { siteId: 1, zone: 1 }, name: "site_zone" },
    ],
  },
  {
    name: "items",
    validator: v(["code", "name", "type", "baseUom", "specificGravity", "qcRequired", "dgGroup", "dataFlags", "active"], {
      code: str(1, 60),
      name: str(1, 200),
      type: oneOf(ITEM_TYPES),
      baseUom: uom,
      specificGravity: { ...num, minimum: 0, exclusiveMinimum: true },
      qcRequired: bool,
      shelfLifeDays: nullable({ ...num, minimum: 0 }),
      retestDays: nullable({ ...num, minimum: 0 }),
      dgGroup: oneOf(DG_GROUPS),
      reorderPoint: nullable(nonNeg),
      packSize: nullable({ ...num, minimum: 0, exclusiveMinimum: true }),
      dataFlags: arr(anyStr),
      active: bool,
    }),
    indexes: [
      { key: { code: 1 }, name: "code_unique", unique: true },
      { key: { type: 1, active: 1, name: 1 }, name: "type_active_name" },
      { key: { name: "text", code: "text" }, name: "item_text" },
    ],
  },
  {
    name: "qc_specs",
    validator: v(["itemId", "itemCode", "version", "status", "defaultTolerancePct", "parameters", "effectiveFrom"], {
      itemId: oid,
      itemCode: str(1, 60),
      version: { ...num, minimum: 1 },
      status: oneOf(["DRAFT", "APPROVED", "SUPERSEDED"]),
      defaultTolerancePct: { ...num, minimum: 0, maximum: 100 },
      parameters: arr(
        obj(["code", "name", "unit", "kind"], {
          code: str(1, 40),
          name: str(1, 120),
          unit: { bsonType: "string", maxLength: 20 },
          kind: oneOf(["NUMERIC", "RANGE", "TEXT"]),
          target: nullable(num),
          tolerancePct: nullable(num),
          lower: nullable(num),
          upper: nullable(num),
          expectedText: nullable(anyStr),
        }),
      ),
      effectiveFrom: date,
    }),
    indexes: [
      { key: { itemId: 1, version: -1 }, name: "item_version_unique", unique: true },
      { key: { itemId: 1, status: 1 }, name: "item_status" },
    ],
  },
  {
    name: "suppliers",
    validator: v(["code", "name", "status", "coaRequired", "approvedItemIds", "active"], {
      code: str(1, 40),
      name: str(1, 200),
      status: oneOf(SUPPLIER_STATUSES),
      coaRequired: bool,
      approvedItemIds: arr(oid),
      active: bool,
    }),
    indexes: [
      { key: { code: 1 }, name: "code_unique", unique: true },
      { key: { name: 1 }, name: "name" },
    ],
  },
  {
    name: "customers",
    validator: v(["code", "name", "active"], { code: str(1, 40), name: str(1, 200), active: bool }),
    indexes: [{ key: { code: 1 }, name: "code_unique", unique: true }],
  },
  {
    name: "container_types",
    validator: v(["code", "name", "capacity", "uom", "isBulk", "active"], {
      code: { bsonType: "string", pattern: "^[A-Z0-9_]{2,20}$" },
      name: str(1, 120),
      capacity: { ...num, minimum: 0, exclusiveMinimum: true },
      uom,
      isBulk: bool,
      active: bool,
    }),
    indexes: [{ key: { code: 1 }, name: "code_unique", unique: true }],
  },
  {
    name: "recipes",
    validator: v(["code", "name", "productItemId", "version", "status", "batchSize", "batchUom", "components", "checks"], {
      code: str(1, 60),
      name: str(1, 200),
      productItemId: oid,
      version: { ...num, minimum: 1 },
      status: oneOf(["DRAFT", "APPROVED", "SUPERSEDED"]),
      batchSize: { ...num, minimum: 0, exclusiveMinimum: true },
      batchUom: uom,
      components: arr(
        obj(["seq", "itemId", "itemCode", "qty", "uom", "tolerancePct"], {
          seq: num,
          itemId: oid,
          itemCode: str(1, 60),
          qty: { ...num, minimum: 0, exclusiveMinimum: true },
          uom,
          tolerancePct: { ...num, minimum: 0, maximum: 100 },
        }),
        { minItems: 1 },
      ),
      checks: arr(obj(["code", "name"], { code: str(1, 40), name: str(1, 120) })),
    }),
    indexes: [
      { key: { code: 1, version: -1 }, name: "code_version_unique", unique: true },
      { key: { productItemId: 1, status: 1 }, name: "product_status" },
    ],
  },
  {
    name: "reason_codes",
    validator: v(["category", "code", "description", "active"], {
      category: oneOf(["ADJUSTMENT", "HOLD", "REJECT", "COUNT", "UNPLANNED_RECEIPT", "MOVE", "SCRAP", "DEVIATION"]),
      code: str(1, 40),
      description: str(1, 200),
      active: bool,
    }),
    indexes: [{ key: { category: 1, code: 1 }, name: "category_code_unique", unique: true }],
  },
  {
    name: "settings",
    validator: v(
      [
        "siteId",
        "overReceiptTolerancePct",
        "separateReleaser",
        "enforceQuarantineZone",
        "allowLotSubstitution",
        "adjustmentApprovalPct",
        "retentionYears",
        "expiryWarningDays",
        "consumeTolerancePct",
      ],
      {
        siteId: oid,
        overReceiptTolerancePct: { ...num, minimum: 0, maximum: 100 },
        separateReleaser: bool,
        enforceQuarantineZone: bool,
        allowLotSubstitution: bool,
        adjustmentApprovalPct: { ...num, minimum: 0, maximum: 100 },
        retentionYears: { ...num, minimum: 1, maximum: 30 },
        expiryWarningDays: { ...num, minimum: 0 },
        consumeTolerancePct: { ...num, minimum: 0, maximum: 100 },
      },
    ),
    indexes: [{ key: { siteId: 1 }, name: "site_unique", unique: true }],
  },

  // ------------------------------------------------------------------ inbound
  {
    name: "purchase_orders",
    validator: v(
      ["siteId", "poNumber", "supplierId", "supplierName", "status", "orderDate", "lines", "milestones", "source", "version"],
      {
        siteId: oid,
        poNumber: str(1, 60),
        supplierId: oid,
        supplierName: str(1, 200),
        status: oneOf(PO_STATUSES),
        orderDate: date,
        eta: nullable(date),
        etd: nullable(date),
        shippingMode: nullable(oneOf(["SEA", "AIR", "ROAD", "RAIL"])),
        lines: arr(
          obj(["lineNo", "itemId", "itemCode", "qtyOrdered", "uom", "qtyReceived", "qtyRejected", "status"], {
            lineNo: { ...num, minimum: 1 },
            itemId: oid,
            itemCode: str(1, 60),
            qtyOrdered: { ...num, minimum: 0, exclusiveMinimum: true },
            uom,
            qtyReceived: nonNeg,
            qtyRejected: nonNeg,
            status: oneOf(["OPEN", "PARTIAL", "RECEIVED", "CLOSED", "CANCELLED"]),
          }),
          { minItems: 1 },
        ),
        milestones: arr(obj(["type", "at", "by"], { type: str(1, 40), at: date, by: str(1, 120) })),
        source: oneOf(["MANUAL", "IMPORT"]),
        version: { ...num, minimum: 0 },
      },
    ),
    indexes: [
      { key: { siteId: 1, poNumber: 1 }, name: "site_po_unique", unique: true },
      { key: { siteId: 1, status: 1, eta: 1 }, name: "site_status_eta" },
      { key: { supplierId: 1, orderDate: -1 }, name: "supplier_date" },
      { key: { "lines.itemId": 1 }, name: "line_item" },
    ],
  },
  {
    name: "inbound_shipments",
    validator: v(["siteId", "code", "mode", "status", "poIds", "events"], {
      siteId: oid,
      code: str(1, 60),
      mode: oneOf(["SEA", "AIR", "ROAD", "RAIL"]),
      status: oneOf(["BOOKED", "IN_TRANSIT", "AT_PORT", "CUSTOMS", "ARRIVED"]),
      poIds: arr(oid),
      events: arr(obj(["type", "at", "by"], { type: str(1, 40), at: date, by: str(1, 120) })),
    }),
    indexes: [
      { key: { siteId: 1, code: 1 }, name: "site_code_unique", unique: true },
      { key: { siteId: 1, status: 1, eta: 1 }, name: "site_status_eta" },
      { key: { poIds: 1 }, name: "po" },
    ],
  },
  {
    name: "receipts",
    validator: v(["siteId", "code", "supplierId", "deliveryNote", "checks", "lines", "receivedBy", "createdAt"], {
      siteId: oid,
      code: str(1, 40),
      poId: nullable(oid),
      supplierId: oid,
      deliveryNote: str(1, 120),
      checks: obj(["deliveryNoteMatch", "productMatch", "supplierMatch"], {
        deliveryNoteMatch: bool,
        productMatch: bool,
        supplierMatch: bool,
      }),
      lines: arr(
        obj(["lineNo", "itemId", "lotId", "lotCode", "supplierBatch", "qty", "uom", "lpnIds"], {
          lineNo: num,
          itemId: oid,
          lotId: oid,
          lotCode: str(1, 60),
          supplierBatch: str(1, 120),
          qty: { ...num, minimum: 0, exclusiveMinimum: true },
          uom,
          lpnIds: arr(oid, { minItems: 1 }),
        }),
        { minItems: 1 },
      ),
      receivedBy: stamp,
      createdAt: date,
    }),
    indexes: [
      { key: { siteId: 1, code: 1 }, name: "site_code_unique", unique: true },
      { key: { siteId: 1, createdAt: -1 }, name: "site_date" },
      { key: { poId: 1 }, name: "po" },
    ],
  },

  // ------------------------------------------------------------------ inventory
  {
    name: "lots",
    validator: v(
      [
        "siteId",
        "code",
        "itemId",
        "itemCode",
        "itemType",
        "origin",
        "receivedAt",
        "qcStatus",
        "coaReceived",
        "holdCount",
        "qtyReceived",
        "uom",
        "statusHistory",
        "version",
      ],
      {
        siteId: oid,
        code: str(1, 60),
        itemId: oid,
        itemCode: str(1, 60),
        itemType: oneOf(ITEM_TYPES),
        origin: oneOf(["RECEIPT", "PRODUCTION"]),
        supplierBatch: nullable(str(1, 120)),
        expiryDate: nullable(date),
        retestDate: nullable(date),
        receivedAt: date,
        qcStatus: oneOf(QC_STATUSES),
        coaReceived: bool,
        holdCount: { ...num, minimum: 0 },
        qtyReceived: nonNeg,
        uom,
        statusHistory: arr(statusEvent),
        version: { ...num, minimum: 0 },
      },
    ),
    indexes: [
      { key: { siteId: 1, itemId: 1, code: 1 }, name: "site_item_code_unique", unique: true },
      { key: { siteId: 1, code: 1 }, name: "site_code" },
      // FEFO allocation: released lots of an item, earliest expiry first.
      { key: { siteId: 1, itemId: 1, qcStatus: 1, expiryDate: 1, receivedAt: 1 }, name: "fefo" },
      { key: { siteId: 1, qcStatus: 1, receivedAt: 1 }, name: "site_qc_queue" },
      { key: { supplierBatch: 1 }, name: "supplier_batch" },
      { key: { poId: 1 }, name: "po" },
      { key: { productionOrderId: 1 }, name: "production_order", sparse: true },
    ],
  },
  {
    name: "lpns",
    validator: v(
      [
        "siteId",
        "code",
        "itemId",
        "itemCode",
        "lotId",
        "lotCode",
        "qty",
        "uom",
        "allocatedQty",
        "locationId",
        "locationCode",
        "status",
        "qcStatus",
        "holdCount",
        "source",
        "version",
      ],
      {
        siteId: oid,
        code: { bsonType: "string", pattern: "^LPN-[A-Z0-9]{3,6}-[0-9]{8}$" },
        itemId: oid,
        lotId: oid,
        lotCode: str(1, 60),
        qty: nonNeg,
        uom,
        allocatedQty: nonNeg,
        locationId: oid,
        locationCode: str(1, 40),
        status: oneOf(LPN_STATUSES),
        qcStatus: oneOf(QC_STATUSES),
        holdCount: { ...num, minimum: 0 },
        parentLpnId: nullable(oid),
        source: oneOf(["RECEIPT", "PRODUCTION", "FILL", "SPLIT"]),
        version: { ...num, minimum: 0 },
      },
    ),
    indexes: [
      { key: { code: 1 }, name: "code_unique", unique: true },
      { key: { siteId: 1, itemId: 1, status: 1, qcStatus: 1 }, name: "site_item_status" },
      { key: { siteId: 1, locationId: 1, status: 1 }, name: "site_location" },
      { key: { lotId: 1, status: 1 }, name: "lot_status" },
      { key: { parentLpnId: 1 }, name: "parent", sparse: true },
    ],
  },
  {
    name: "inventory_transactions",
    validator: v(["siteId", "type", "qtyDelta", "userId", "userName", "at"], {
      siteId: oid,
      type: oneOf(TXN_TYPES),
      lpnId: nullable(oid),
      lotId: nullable(oid),
      qtyDelta: num,
      qtyAfter: nullable(num),
      userId: oid,
      userName: str(1, 120),
      at: date,
    }),
    indexes: [
      { key: { lpnId: 1, at: -1 }, name: "lpn_time" },
      { key: { lotId: 1, at: -1 }, name: "lot_time" },
      { key: { siteId: 1, at: -1 }, name: "site_time" },
      { key: { siteId: 1, type: 1, at: -1 }, name: "site_type_time" },
      { key: { refId: 1 }, name: "ref", sparse: true },
    ],
  },
  {
    name: "holds",
    validator: v(["siteId", "targetType", "targetId", "targetCode", "reasonCode", "status", "placedBy"], {
      siteId: oid,
      targetType: oneOf(HOLD_TARGETS),
      targetId: oid,
      targetCode: str(1, 60),
      reasonCode: str(1, 40),
      status: oneOf(["ACTIVE", "RELEASED"]),
      placedBy: stamp,
      releasedBy: nullable(stamp),
    }),
    indexes: [
      { key: { siteId: 1, status: 1, createdAt: -1 }, name: "site_status" },
      { key: { targetId: 1, status: 1 }, name: "target_status" },
    ],
  },
  {
    name: "tasks",
    validator: v(["siteId", "code", "type", "status", "priority", "qtyDone"], {
      siteId: oid,
      code: str(1, 40),
      type: oneOf(TASK_TYPES),
      status: oneOf(TASK_STATUSES),
      priority: { ...num, minimum: 1, maximum: 5 },
      qty: nullable(nonNeg),
      qtyDone: nonNeg,
    }),
    indexes: [
      { key: { siteId: 1, code: 1 }, name: "site_code_unique", unique: true },
      { key: { siteId: 1, status: 1, type: 1, priority: 1, createdAt: 1 }, name: "site_queue" },
      { key: { refId: 1, status: 1 }, name: "ref_status" },
      { key: { lpnId: 1, status: 1 }, name: "lpn_status" },
    ],
  },
  {
    name: "cycle_counts",
    validator: v(["siteId", "code", "status", "blind", "locationIds", "lines", "createdBy"], {
      siteId: oid,
      code: str(1, 40),
      status: oneOf(["OPEN", "COUNTED", "APPROVED", "CANCELLED"]),
      blind: bool,
      locationIds: arr(oid),
      lines: arr(obj(["locationId", "locationCode", "expectedQty"], { locationId: oid, expectedQty: nonNeg })),
      createdBy: stamp,
    }),
    indexes: [
      { key: { siteId: 1, code: 1 }, name: "site_code_unique", unique: true },
      { key: { siteId: 1, status: 1 }, name: "site_status" },
    ],
  },

  // ------------------------------------------------------------------ quality
  {
    name: "qc_inspections",
    validator: v(
      ["siteId", "code", "type", "status", "lotId", "lotCode", "itemId", "itemCode", "delivery", "packaging", "results", "outcome", "failures", "version"],
      {
        siteId: oid,
        code: str(1, 40),
        type: oneOf(INSPECTION_TYPES),
        status: oneOf(["PENDING", "IN_PROGRESS", "COMPLETED"]),
        lotId: oid,
        itemId: oid,
        qty: nonNeg,
        delivery: { bsonType: "object" },
        packaging: { bsonType: "object" },
        results: arr(
          obj(["code", "name", "kind"], {
            code: str(1, 40),
            name: str(1, 120),
            kind: oneOf(["NUMERIC", "RANGE", "TEXT"]),
            pass: nullable(bool),
          }),
        ),
        outcome: oneOf(["PASS", "FAIL", "INCOMPLETE"]),
        failures: arr(anyStr),
        decision: nullable(oneOf(["RELEASED", "REJECTED", "ON_HOLD"])),
        version: { ...num, minimum: 0 },
      },
    ),
    indexes: [
      { key: { siteId: 1, code: 1 }, name: "site_code_unique", unique: true },
      { key: { siteId: 1, status: 1, createdAt: 1 }, name: "site_queue" },
      { key: { lotId: 1 }, name: "lot" },
    ],
  },
  {
    name: "qc_samples",
    validator: v(["siteId", "code", "type", "stage", "lotId", "lotCode", "itemId", "amount", "unit", "takenBy", "retainUntil", "createdAt"], {
      siteId: oid,
      code: str(1, 40),
      type: oneOf(["RETENTION", "TEST"]),
      stage: oneOf(["INCOMING", "PRODUCTION", "FG"]),
      lotId: oid,
      itemId: oid,
      amount: { ...num, minimum: 0, exclusiveMinimum: true },
      unit: str(1, 10),
      takenBy: stamp,
      retainUntil: date,
      disposedAt: nullable(date),
      createdAt: date,
    }),
    indexes: [
      { key: { siteId: 1, code: 1 }, name: "site_code_unique", unique: true },
      { key: { lotId: 1 }, name: "lot" },
      { key: { siteId: 1, disposedAt: 1, retainUntil: 1 }, name: "site_retention_due" },
    ],
  },
  {
    name: "attachments",
    validator: v(["siteId", "kind", "entityType", "entityId", "fileName", "contentType", "size", "url", "uploadedBy", "createdAt"], {
      siteId: oid,
      kind: oneOf(["COA", "PHOTO", "DOCUMENT"]),
      entityType: oneOf(["LOT", "INSPECTION", "RECEIPT", "SHIPMENT", "PRODUCTION_ORDER"]),
      entityId: oid,
      fileName: str(1, 255),
      contentType: str(1, 120),
      size: { ...num, minimum: 0, maximum: 25 * 1024 * 1024 },
      url: str(1, 2000),
      uploadedBy: stamp,
      createdAt: date,
    }),
    indexes: [{ key: { entityType: 1, entityId: 1 }, name: "entity" }],
  },

  // ------------------------------------------------------------------ production
  {
    name: "production_orders",
    validator: v(
      [
        "siteId",
        "code",
        "status",
        "recipeId",
        "recipeVersion",
        "productItemId",
        "plannedQty",
        "uom",
        "tankLocationId",
        "stagingLocationId",
        "plannedDate",
        "lines",
        "checks",
        "fills",
        "events",
        "createdBy",
        "version",
      ],
      {
        siteId: oid,
        code: str(1, 40),
        status: oneOf(MO_STATUSES),
        recipeId: oid,
        recipeVersion: { ...num, minimum: 1 },
        productItemId: oid,
        plannedQty: { ...num, minimum: 0, exclusiveMinimum: true },
        uom,
        tankLocationId: oid,
        stagingLocationId: oid,
        plannedDate: date,
        lines: arr(
          obj(["seq", "itemId", "itemCode", "requiredQty", "uom", "allocatedQty", "pickedQty", "consumedQty"], {
            itemId: oid,
            requiredQty: nonNeg,
            allocatedQty: nonNeg,
            pickedQty: nonNeg,
            consumedQty: nonNeg,
          }),
          { minItems: 1 },
        ),
        checks: arr({ bsonType: "object" }),
        fills: arr({ bsonType: "object" }),
        events: arr(statusEvent),
        createdBy: stamp,
        version: { ...num, minimum: 0 },
      },
    ),
    indexes: [
      { key: { siteId: 1, code: 1 }, name: "site_code_unique", unique: true },
      { key: { siteId: 1, status: 1, plannedDate: 1 }, name: "site_status_date" },
      { key: { tankLocationId: 1, status: 1 }, name: "tank_status" },
      { key: { bulkLotId: 1 }, name: "bulk_lot", sparse: true },
    ],
  },
  {
    name: "genealogy",
    validator: v(["siteId", "inputLotId", "inputLotCode", "outputLotId", "outputLotCode", "qty", "uom", "kind", "refType", "refId", "at"], {
      siteId: oid,
      inputLotId: oid,
      outputLotId: oid,
      inputLpnId: nullable(oid),
      outputLpnId: nullable(oid),
      qty: nonNeg,
      uom,
      kind: oneOf(["CONSUME", "FILL"]),
      refType: oneOf(["PRODUCTION_ORDER"]),
      refId: oid,
      at: date,
    }),
    indexes: [
      { key: { inputLotId: 1 }, name: "input_lot" },
      { key: { outputLotId: 1 }, name: "output_lot" },
      { key: { inputLpnId: 1 }, name: "input_lpn", sparse: true },
      { key: { outputLpnId: 1 }, name: "output_lpn", sparse: true },
      { key: { refId: 1 }, name: "ref" },
    ],
  },

  // ------------------------------------------------------------------ outbound
  {
    name: "sales_orders",
    validator: v(["siteId", "code", "customerId", "customerName", "status", "lines", "createdBy", "version"], {
      siteId: oid,
      code: str(1, 40),
      customerId: oid,
      status: oneOf(SO_STATUSES),
      lines: arr(
        obj(["lineNo", "itemId", "itemCode", "qty", "uom", "allocatedQty", "pickedQty", "shippedQty"], {
          itemId: oid,
          qty: { ...num, minimum: 0, exclusiveMinimum: true },
          allocatedQty: nonNeg,
          pickedQty: nonNeg,
          shippedQty: nonNeg,
        }),
        { minItems: 1 },
      ),
      createdBy: stamp,
      version: { ...num, minimum: 0 },
    }),
    indexes: [
      { key: { siteId: 1, code: 1 }, name: "site_code_unique", unique: true },
      { key: { siteId: 1, status: 1, requiredDate: 1 }, name: "site_status_date" },
      { key: { customerId: 1 }, name: "customer" },
    ],
  },
  {
    name: "shipments",
    validator: v(["siteId", "code", "salesOrderId", "customerId", "customerName", "lpns", "checklist", "approvedBy", "shippedBy", "shippedAt"], {
      siteId: oid,
      code: str(1, 40),
      salesOrderId: oid,
      customerId: oid,
      lpns: arr(obj(["lpnId", "lpnCode", "lotId", "lotCode", "qty"], { lpnId: oid, lotId: oid, qty: nonNeg }), { minItems: 1 }),
      checklist: { bsonType: "object" },
      approvedBy: stamp,
      shippedBy: stamp,
      shippedAt: date,
    }),
    indexes: [
      { key: { siteId: 1, code: 1 }, name: "site_code_unique", unique: true },
      { key: { "lpns.lotId": 1 }, name: "lot" },
      { key: { "lpns.lpnId": 1 }, name: "lpn" },
      { key: { customerId: 1, shippedAt: -1 }, name: "customer_date" },
    ],
  },

  // ------------------------------------------------------------------ system
  {
    name: "users",
    validator: v(["username", "name", "role", "siteIds", "allSites", "passwordHash", "mustChangePassword", "active"], {
      username: { bsonType: "string", pattern: "^[a-z0-9][a-z0-9._-]{2,39}$" },
      name: str(1, 120),
      role: oneOf(ROLES),
      siteIds: arr(oid),
      allSites: bool,
      passwordHash: { bsonType: "string", pattern: "^scrypt\\$" },
      mustChangePassword: bool,
      active: bool,
    }),
    indexes: [{ key: { username: 1 }, name: "username_unique", unique: true }],
  },
  {
    name: "sessions",
    validator: v(["userId", "createdAt", "expiresAt", "lastSeenAt"], {
      _id: { bsonType: "string", minLength: 64, maxLength: 64 },
      userId: oid,
      siteId: nullable(oid),
      createdAt: date,
      expiresAt: date,
      lastSeenAt: date,
    }),
    indexes: [
      { key: { userId: 1 }, name: "user" },
      { key: { expiresAt: 1 }, name: "expiry_ttl", expireAfterSeconds: 0 },
    ],
  },
  {
    name: "throttle",
    validator: v(["count", "expiresAt"], { _id: str(1, 200), count: num, expiresAt: date }),
    indexes: [{ key: { expiresAt: 1 }, name: "expiry_ttl", expireAfterSeconds: 0 }],
  },
  {
    name: "audit_logs",
    validator: v(["action", "entityType", "userName", "at"], {
      siteId: nullable(oid),
      action: str(1, 80),
      entityType: str(1, 60),
      entityId: nullable(oid),
      userName: str(1, 120),
      at: date,
    }),
    indexes: [
      { key: { siteId: 1, at: -1 }, name: "site_time" },
      { key: { siteId: 1, action: 1, at: -1 }, name: "site_action_time" },
      { key: { entityId: 1, at: -1 }, name: "entity_time" },
      { key: { userId: 1, at: -1 }, name: "user_time" },
    ],
  },
  {
    name: "counters",
    validator: v(["seq"], { _id: str(1, 80), seq: { ...num, minimum: 0 } }),
    indexes: [],
  },
  {
    name: "migrations",
    validator: v(["appliedAt", "description"], { _id: str(1, 80), appliedAt: date, description: anyStr }),
    indexes: [],
  },
  {
    name: "print_jobs",
    validator: v(["siteId", "labelType", "codes", "format", "reprint", "userName", "at"], {
      siteId: oid,
      labelType: oneOf(["LPN", "LOCATION", "SAMPLE", "FG", "RELEASED", "LOT"]),
      codes: arr(str(1, 80), { minItems: 1 }),
      format: oneOf(["HTML", "ZPL"]),
      reprint: bool,
      userName: str(1, 120),
      at: date,
    }),
    indexes: [
      { key: { siteId: 1, at: -1 }, name: "site_time" },
      { key: { codes: 1 }, name: "codes" },
    ],
  },
];
