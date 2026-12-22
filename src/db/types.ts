/**
 * Document shapes for every collection in the `agri_wms` database.
 *
 * Conventions
 *  - `_id` is an ObjectId except where noted (sessions, throttle, counters use string keys).
 *  - Every operational document carries `siteId`.
 *  - Quantities are in the item's base unit of measure (kg, L or EA), rounded to 0.001.
 *  - Codes shown to people (LPN, lot, GRN, ...) are strings generated from `counters`.
 *  - References keep the ObjectId plus a small snapshot of display fields (code, name),
 *    so history stays readable even if master data changes later.
 */
import type { ObjectId } from "mongodb";

// ---------------------------------------------------------------------------
// Enumerations
// ---------------------------------------------------------------------------

export const ROLES = [
  "ADMIN",
  "SITE_MANAGER",
  "WAREHOUSE_OPERATOR",
  "QC_INSPECTOR",
  "QC_MANAGER",
  "PRODUCTION_OPERATOR",
  "PRODUCTION_SUPERVISOR",
  "VIEWER",
] as const;
export type Role = (typeof ROLES)[number];

export const UOMS = ["kg", "L", "EA"] as const;
export type Uom = (typeof UOMS)[number];

export const ITEM_TYPES = ["RAW", "PACKAGING", "BULK", "FG"] as const;
export type ItemType = (typeof ITEM_TYPES)[number];

/** Storage compatibility groups used for dangerous-goods segregation. */
export const DG_GROUPS = ["ACID", "ALKALI", "OXIDISER", "FLAMMABLE", "TOXIC", "GENERAL"] as const;
export type DgGroup = (typeof DG_GROUPS)[number];

export const LOCATION_TYPES = [
  "RECEIVING",
  "QUARANTINE",
  "STORAGE",
  "DG_BUND",
  "BULK",
  "STAGING",
  "TANK",
  "FILLING",
  "FG",
  "DISPATCH",
  "REJECT",
  "RETENTION",
] as const;
export type LocationType = (typeof LOCATION_TYPES)[number];

export const QC_STATUSES = ["QUARANTINE", "RELEASED", "REJECTED", "ON_HOLD", "EXPIRED"] as const;
export type QcStatus = (typeof QC_STATUSES)[number];

export const LPN_STATUSES = [
  "RECEIVED", // on the dock, not yet put away
  "STORED", // in a storage location, available subject to QC status
  "STAGED", // picked to production staging or dispatch
  "IN_PROCESS", // bulk contents of a tank during manufacture
  "CONSUMED", // fully used in production
  "SHIPPED",
  "EMPTY", // emptied by split/merge/adjustment
  "VOID", // created in error
] as const;
export type LpnStatus = (typeof LPN_STATUSES)[number];

export const PO_STATUSES = [
  "OPEN",
  "CONFIRMED",
  "IN_TRANSIT",
  "AT_PORT",
  "CUSTOMS",
  "ARRIVED",
  "PARTIALLY_RECEIVED",
  "RECEIVED",
  "CLOSED",
  "CANCELLED",
] as const;
export type PoStatus = (typeof PO_STATUSES)[number];

export const SUPPLIER_STATUSES = ["APPROVED", "CONDITIONAL", "PENDING", "BLOCKED"] as const;
export type SupplierStatus = (typeof SUPPLIER_STATUSES)[number];

export const TXN_TYPES = [
  "RECEIVE",
  "PUTAWAY",
  "MOVE",
  "PICK",
  "SPLIT",
  "MERGE",
  "CONSUME",
  "PRODUCE",
  "FILL",
  "SHIP",
  "ADJUST",
  "COUNT",
  "STATUS",
  "VOID",
] as const;
export type TxnType = (typeof TXN_TYPES)[number];

export const TASK_TYPES = ["PUTAWAY", "PICK", "MOVE", "COUNT", "REPLENISH"] as const;
export type TaskType = (typeof TASK_TYPES)[number];
export const TASK_STATUSES = ["OPEN", "IN_PROGRESS", "DONE", "CANCELLED"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const INSPECTION_TYPES = ["INCOMING", "IN_PROCESS", "FG", "DISPATCH"] as const;
export type InspectionType = (typeof INSPECTION_TYPES)[number];

export const MO_STATUSES = [
  "PLANNED",
  "RELEASED",
  "IN_PROGRESS",
  "MIXED",
  "VERIFIED",
  "FILLING",
  "COMPLETED",
  "CANCELLED",
] as const;
export type MoStatus = (typeof MO_STATUSES)[number];

export const SO_STATUSES = ["OPEN", "ALLOCATED", "PICKING", "PICKED", "SHIPPED", "CANCELLED"] as const;
export type SoStatus = (typeof SO_STATUSES)[number];

export const HOLD_TARGETS = ["LOT", "LPN", "LOCATION"] as const;
export type HoldTarget = (typeof HOLD_TARGETS)[number];

// ---------------------------------------------------------------------------
// Shared fragments
// ---------------------------------------------------------------------------

/** Who did something and when; the name is a snapshot for readable history. */
export interface Stamp {
  userId: ObjectId;
  name: string;
  at: Date;
}

export interface StatusEvent {
  status: string;
  at: Date;
  by: string; // user name snapshot
  note?: string;
}

// ---------------------------------------------------------------------------
// Master data
// ---------------------------------------------------------------------------

export interface SiteDoc {
  _id: ObjectId;
  code: string; // AU-DB
  shortCode: string; // AUDB (used inside generated numbers)
  name: string;
  country: string;
  region: string;
  timezone: string;
  address?: string;
  active: boolean;
  isPilot?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface LocationDoc {
  _id: ObjectId;
  siteId: ObjectId;
  code: string; // unique per site, printed as barcode
  name: string;
  type: LocationType;
  zone: string;
  aisle?: string;
  rack?: string;
  level?: string;
  bin?: string;
  /** Empty = general goods only. Otherwise the DG groups allowed here. */
  dgGroupsAllowed: DgGroup[];
  maxLpns?: number | null;
  capacityQty?: number | null; // tanks: litres
  pickable: boolean;
  blocked: boolean;
  holdCount: number;
  sequence: number; // walk order
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface SpecParameter {
  code: string; // N, P, K, Ca, PH_1PCT, COLOUR_AS_RECEIVED, SG ...
  name: string;
  unit: string;
  kind: "NUMERIC" | "RANGE" | "TEXT";
  target?: number | null;
  tolerancePct?: number | null;
  lower?: number | null;
  upper?: number | null;
  expectedText?: string | null;
}

export interface ItemDoc {
  _id: ObjectId;
  code: string; // system code (e.g. AUS_0160); unique
  name: string;
  type: ItemType;
  baseUom: Uom;
  specificGravity: number; // kg per L; 1 for solids
  financialCode?: string | null;
  qcRequired: boolean;
  shelfLifeDays?: number | null;
  retestDays?: number | null;
  dgGroup: DgGroup;
  dgClass?: string | null;
  unNumber?: string | null;
  packingGroup?: string | null;
  storageNotes?: string | null;
  reorderPoint?: number | null;
  defaultContainerTypeId?: ObjectId | null;
  // Finished goods
  bulkItemId?: ObjectId | null;
  containerTypeId?: ObjectId | null;
  packSize?: number | null; // per container, in base UOM
  unitsPerPallet?: number | null;
  /** Data quality issues found on import, for cleanup. */
  dataFlags: string[];
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface QcSpecDoc {
  _id: ObjectId;
  itemId: ObjectId;
  itemCode: string;
  version: number;
  status: "DRAFT" | "APPROVED" | "SUPERSEDED";
  defaultTolerancePct: number;
  parameters: SpecParameter[];
  effectiveFrom: Date;
  approvedBy?: Stamp | null;
  notes?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface SupplierDoc {
  _id: ObjectId;
  code: string;
  name: string;
  country?: string;
  status: SupplierStatus;
  qualifiedAt?: Date | null;
  coaRequired: boolean;
  approvedItemIds: ObjectId[];
  contact?: { name?: string; email?: string; phone?: string };
  notes?: string;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface CustomerDoc {
  _id: ObjectId;
  code: string;
  name: string;
  country?: string;
  address?: string;
  contact?: { name?: string; email?: string; phone?: string };
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface ContainerTypeDoc {
  _id: ObjectId;
  code: string; // CAN20L
  name: string;
  capacity: number;
  uom: Uom;
  tareKg?: number | null;
  isBulk: boolean;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface RecipeComponent {
  seq: number;
  itemId: ObjectId;
  itemCode: string;
  itemName: string;
  qty: number; // per batchSize, in the component's base UOM
  uom: Uom;
  tolerancePct: number;
  notes?: string;
}

export interface InProcessCheckSpec {
  code: string;
  name: string;
  unit: string;
  lower?: number | null;
  upper?: number | null;
  expectedText?: string | null;
}

export interface RecipeDoc {
  _id: ObjectId;
  code: string;
  name: string;
  productItemId: ObjectId; // BULK item produced
  productItemCode: string;
  version: number;
  status: "DRAFT" | "APPROVED" | "SUPERSEDED";
  batchSize: number;
  batchUom: Uom;
  components: RecipeComponent[];
  checks: InProcessCheckSpec[];
  instructions?: string;
  approvedBy?: Stamp | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ReasonCodeDoc {
  _id: ObjectId;
  category: "ADJUSTMENT" | "HOLD" | "REJECT" | "COUNT" | "UNPLANNED_RECEIPT" | "MOVE" | "SCRAP" | "DEVIATION";
  code: string;
  description: string;
  active: boolean;
}

export interface SettingsDoc {
  _id: ObjectId;
  siteId: ObjectId;
  overReceiptTolerancePct: number;
  separateReleaser: boolean;
  enforceQuarantineZone: boolean;
  allowLotSubstitution: boolean;
  adjustmentApprovalPct: number;
  retentionYears: number;
  expiryWarningDays: number;
  consumeTolerancePct: number;
  updatedAt: Date;
}

// ---------------------------------------------------------------------------
// Inbound
// ---------------------------------------------------------------------------

export interface PoLine {
  lineNo: number;
  itemId: ObjectId;
  itemCode: string;
  itemName: string;
  qtyOrdered: number;
  uom: Uom;
  qtyReceived: number;
  qtyRejected: number;
  status: "OPEN" | "PARTIAL" | "RECEIVED" | "CLOSED" | "CANCELLED";
}

export interface PoMilestone {
  type: string; // ORDERED, CONFIRMED, SHIPPED, AT_PORT, CUSTOMS_CLEARED, ARRIVED, RECEIVED, NOTE
  at: Date;
  by: string;
  note?: string;
}

export interface PurchaseOrderDoc {
  _id: ObjectId;
  siteId: ObjectId;
  poNumber: string;
  supplierId: ObjectId;
  supplierCode: string;
  supplierName: string;
  status: PoStatus;
  orderDate: Date;
  eta?: Date | null;
  etd?: Date | null;
  incoterms?: string | null;
  originCountry?: string | null;
  shippingMode?: "SEA" | "AIR" | "ROAD" | "RAIL" | null;
  shipmentId?: ObjectId | null;
  reference?: string | null;
  notes?: string | null;
  lines: PoLine[];
  milestones: PoMilestone[];
  source: "MANUAL" | "IMPORT";
  createdBy: Stamp;
  createdAt: Date;
  updatedAt: Date;
  version: number;
}

export interface InboundShipmentDoc {
  _id: ObjectId;
  siteId: ObjectId;
  code: string;
  mode: "SEA" | "AIR" | "ROAD" | "RAIL";
  carrier?: string | null;
  vessel?: string | null;
  containerNo?: string | null;
  billOfLading?: string | null;
  etd?: Date | null;
  eta?: Date | null;
  status: "BOOKED" | "IN_TRANSIT" | "AT_PORT" | "CUSTOMS" | "ARRIVED";
  poIds: ObjectId[];
  events: PoMilestone[];
  createdAt: Date;
  updatedAt: Date;
}

export interface ReceiptLine {
  lineNo: number;
  poLineNo?: number | null;
  itemId: ObjectId;
  itemCode: string;
  itemName: string;
  lotId: ObjectId;
  lotCode: string;
  supplierBatch: string;
  qty: number;
  uom: Uom;
  lpnIds: ObjectId[];
  coaReceived: boolean;
}

export interface ReceiptDoc {
  _id: ObjectId;
  siteId: ObjectId;
  code: string; // GRN-AUDB-000001
  poId?: ObjectId | null;
  poNumber?: string | null;
  supplierId: ObjectId;
  supplierName: string;
  deliveryNote: string;
  vehicleRef?: string | null;
  containerNo?: string | null;
  checks: { deliveryNoteMatch: boolean; productMatch: boolean; supplierMatch: boolean };
  unplannedReason?: string | null;
  lines: ReceiptLine[];
  notes?: string | null;
  receivedBy: Stamp;
  createdAt: Date;
}

// ---------------------------------------------------------------------------
// Inventory
// ---------------------------------------------------------------------------

export interface LotDoc {
  _id: ObjectId;
  siteId: ObjectId;
  code: string; // internal AT batch
  itemId: ObjectId;
  itemCode: string;
  itemName: string;
  itemType: ItemType;
  origin: "RECEIPT" | "PRODUCTION";
  supplierId?: ObjectId | null;
  supplierName?: string | null;
  supplierBatch?: string | null;
  poId?: ObjectId | null;
  poNumber?: string | null;
  receiptId?: ObjectId | null;
  productionOrderId?: ObjectId | null;
  mfgDate?: Date | null;
  expiryDate?: Date | null;
  retestDate?: Date | null;
  receivedAt: Date;
  qcStatus: QcStatus;
  qcInspectionId?: ObjectId | null;
  coaReceived: boolean;
  holdCount: number;
  qtyReceived: number; // or produced
  uom: Uom;
  statusHistory: StatusEvent[];
  createdAt: Date;
  updatedAt: Date;
  version: number;
}

export interface LpnReservation {
  refType: "PRODUCTION_ORDER";
  refId: ObjectId;
  refCode: string;
  qty: number;
}

export interface LpnDoc {
  _id: ObjectId;
  siteId: ObjectId;
  code: string; // LPN-AUDB-00001234
  itemId: ObjectId;
  itemCode: string;
  itemName: string;
  itemType: ItemType;
  lotId: ObjectId;
  lotCode: string;
  qty: number;
  uom: Uom;
  allocatedQty: number;
  containerTypeId?: ObjectId | null;
  containerCode?: string | null;
  units?: number | null; // e.g. 40 bags or 48 cans on this pallet
  locationId: ObjectId;
  locationCode: string;
  status: LpnStatus;
  /** Copy of the lot's QC status, kept in step in the same transaction. */
  qcStatus: QcStatus;
  holdCount: number;
  parentLpnId?: ObjectId | null;
  /** Set while the LPN is picked and staged for one order. */
  reservedFor?: { refType: "PRODUCTION_ORDER" | "SALES_ORDER"; refId: ObjectId; refCode: string } | null;
  /**
   * Production orders a staged whole pallet is held for, and how much of it each still needs.
   * The pallet keeps its LPN; each order takes its own quantity at the tank. allocatedQty is the
   * total of these plus any allocation for picks not yet made.
   */
  reservations?: LpnReservation[] | null;
  /** Bag numbers (from the bag labels) already added to a tank. */
  bagsUsed?: number[] | null;
  source: "RECEIPT" | "PRODUCTION" | "FILL" | "SPLIT";
  sourceRefId?: ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
  version: number;
}

export interface InventoryTxnDoc {
  _id: ObjectId;
  siteId: ObjectId;
  type: TxnType;
  lpnId?: ObjectId | null;
  lpnCode?: string | null;
  lotId?: ObjectId | null;
  lotCode?: string | null;
  itemId?: ObjectId | null;
  itemCode?: string | null;
  qtyDelta: number; // signed change in LPN quantity
  qtyAfter?: number | null;
  uom?: Uom | null;
  fromLocationId?: ObjectId | null;
  fromLocationCode?: string | null;
  toLocationId?: ObjectId | null;
  toLocationCode?: string | null;
  statusFrom?: string | null;
  statusTo?: string | null;
  reasonCode?: string | null;
  refType?: string | null;
  refId?: ObjectId | null;
  refCode?: string | null;
  note?: string | null;
  userId: ObjectId;
  userName: string;
  at: Date;
}

export interface HoldDoc {
  _id: ObjectId;
  siteId: ObjectId;
  targetType: HoldTarget;
  targetId: ObjectId;
  targetCode: string;
  reasonCode: string;
  note?: string | null;
  status: "ACTIVE" | "RELEASED";
  placedBy: Stamp;
  releasedBy?: Stamp | null;
  releaseNote?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface TaskDoc {
  _id: ObjectId;
  siteId: ObjectId;
  code: string;
  type: TaskType;
  status: TaskStatus;
  priority: number; // 1 high .. 5 low
  refType?: "RECEIPT" | "PRODUCTION_ORDER" | "SALES_ORDER" | "QC" | "COUNT" | null;
  refId?: ObjectId | null;
  refCode?: string | null;
  refLineNo?: number | null;
  itemId?: ObjectId | null;
  itemCode?: string | null;
  itemName?: string | null;
  lotId?: ObjectId | null;
  lotCode?: string | null;
  lpnId?: ObjectId | null;
  lpnCode?: string | null;
  qty?: number | null;
  qtyDone: number;
  uom?: Uom | null;
  fromLocationId?: ObjectId | null;
  fromLocationCode?: string | null;
  toLocationId?: ObjectId | null;
  toLocationCode?: string | null;
  assignedTo?: string | null;
  completedBy?: Stamp | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CountLine {
  locationId: ObjectId;
  locationCode: string;
  lpnId?: ObjectId | null;
  lpnCode?: string | null;
  itemCode?: string | null;
  lotCode?: string | null;
  expectedQty: number;
  countedQty?: number | null;
  found?: boolean | null;
  unexpected?: boolean;
  countedBy?: string | null;
  countedAt?: Date | null;
}

export interface CycleCountDoc {
  _id: ObjectId;
  siteId: ObjectId;
  code: string;
  status: "OPEN" | "COUNTED" | "APPROVED" | "CANCELLED";
  blind: boolean;
  locationIds: ObjectId[];
  lines: CountLine[];
  createdBy: Stamp;
  approvedBy?: Stamp | null;
  createdAt: Date;
  updatedAt: Date;
}

// ---------------------------------------------------------------------------
// Quality
// ---------------------------------------------------------------------------

export interface InspectionResult {
  code: string;
  name: string;
  unit: string;
  kind: "NUMERIC" | "RANGE" | "TEXT";
  target?: number | null;
  lower?: number | null;
  upper?: number | null;
  expectedText?: string | null;
  coaValue?: number | null;
  measuredValue?: number | null;
  observedText?: string | null;
  /** For TEXT checks the inspector answers whether it matches. */
  matches?: boolean | null;
  pass: boolean | null;
}

export interface InspectionDoc {
  _id: ObjectId;
  siteId: ObjectId;
  code: string; // QCI-AUDB-000001
  type: InspectionType;
  status: "PENDING" | "IN_PROGRESS" | "COMPLETED";
  lotId: ObjectId;
  lotCode: string;
  itemId: ObjectId;
  itemCode: string;
  itemName: string;
  supplierName?: string | null;
  supplierBatch?: string | null;
  poNumber?: string | null;
  receiptCode?: string | null;
  productionOrderId?: ObjectId | null;
  qty: number;
  uom: Uom;
  specId?: ObjectId | null;
  specVersion?: number | null;
  delivery: {
    deliveryNoteMatch: boolean | null;
    productMatch: boolean | null;
    supplierMatch: boolean | null;
  };
  packaging: {
    tearsHolesLeaks: boolean | null;
    moistureDamage: boolean | null;
    contamination: boolean | null;
    photoTaken: boolean | null;
  };
  results: InspectionResult[];
  sampleId?: ObjectId | null;
  sampleCode?: string | null;
  comments?: string | null;
  outcome: "PASS" | "FAIL" | "INCOMPLETE";
  failures: string[];
  decision?: "RELEASED" | "REJECTED" | "ON_HOLD" | null;
  concessionReason?: string | null;
  inspectedBy?: Stamp | null;
  decidedBy?: (Stamp & { signature: "PASSWORD" }) | null;
  attachmentIds: ObjectId[];
  createdAt: Date;
  updatedAt: Date;
  version: number;
}

export interface SampleDoc {
  _id: ObjectId;
  siteId: ObjectId;
  code: string; // INC_AU_DB_0001
  type: "RETENTION" | "TEST";
  stage: "INCOMING" | "PRODUCTION" | "FG";
  lotId: ObjectId;
  lotCode: string;
  itemId: ObjectId;
  itemCode: string;
  itemName: string;
  financialCode?: string | null;
  supplierName?: string | null;
  supplierBatch?: string | null;
  poNumber?: string | null;
  amount: number;
  unit: string;
  locationId?: ObjectId | null;
  locationCode?: string | null;
  takenBy: Stamp;
  retainUntil: Date;
  disposedAt?: Date | null;
  disposedBy?: string | null;
  createdAt: Date;
}

export interface AttachmentDoc {
  _id: ObjectId;
  siteId: ObjectId;
  kind: "COA" | "PHOTO" | "DOCUMENT";
  entityType: "LOT" | "INSPECTION" | "RECEIPT" | "SHIPMENT" | "PRODUCTION_ORDER";
  entityId: ObjectId;
  fileName: string;
  contentType: string;
  size: number;
  url: string;
  uploadedBy: Stamp;
  createdAt: Date;
}

// ---------------------------------------------------------------------------
// Production
// ---------------------------------------------------------------------------

export interface MoLine {
  seq: number;
  itemId: ObjectId;
  itemCode: string;
  itemName: string;
  requiredQty: number;
  uom: Uom;
  tolerancePct: number;
  allocatedQty: number;
  pickedQty: number;
  consumedQty: number;
}

export interface MoCheckResult {
  code: string;
  name: string;
  unit: string;
  lower?: number | null;
  upper?: number | null;
  expectedText?: string | null;
  value?: number | null;
  text?: string | null;
  pass: boolean | null;
  by?: string | null;
  at?: Date | null;
}

export interface MoFill {
  at: Date;
  by: string;
  fgItemId: ObjectId;
  fgItemCode: string;
  containerCode: string;
  units: number;
  qty: number;
  lotId: ObjectId;
  lpnIds: ObjectId[];
}

export interface MoDeviation {
  at: Date;
  stage: "SIGN_OFF" | "VERIFY";
  reasonCode: string;
  reasonText: string;
  note: string;
  /** What was let through, as shown at the time ("pH 5.4, spec 5.5 to 6.5"). */
  items: string[];
  /** Codes of failed checks this deviation accepted. */
  checkCodes: string[];
  fourEyesWaived: boolean;
  approvedBy: Stamp;
  recordedBy: Stamp;
}

export interface ProductionOrderDoc {
  _id: ObjectId;
  siteId: ObjectId;
  code: string; // MO-AUDB-000001
  status: MoStatus;
  recipeId: ObjectId;
  recipeCode: string;
  recipeVersion: number;
  productItemId: ObjectId;
  productItemCode: string;
  productItemName: string;
  plannedQty: number;
  uom: Uom;
  tankLocationId: ObjectId;
  tankCode: string;
  stagingLocationId: ObjectId;
  stagingCode: string;
  plannedDate: Date;
  lines: MoLine[];
  shortages: { itemCode: string; short: number; uom: Uom }[];
  checks: MoCheckResult[];
  bulkLotId?: ObjectId | null;
  bulkLotCode?: string | null;
  bulkLpnId?: ObjectId | null;
  actualQty?: number | null;
  operatorSignOff?: Stamp | null;
  supervisorVerification?: Stamp | null;
  /** Steps a supervisor let through although something was missing or out of spec. */
  deviations?: MoDeviation[];
  fills: MoFill[];
  events: StatusEvent[];
  notes?: string | null;
  createdBy: Stamp;
  createdAt: Date;
  updatedAt: Date;
  version: number;
}

export interface GenealogyDoc {
  _id: ObjectId;
  siteId: ObjectId;
  inputLotId: ObjectId;
  inputLotCode: string;
  inputLpnId?: ObjectId | null;
  inputLpnCode?: string | null;
  inputItemCode: string;
  outputLotId: ObjectId;
  outputLotCode: string;
  outputLpnId?: ObjectId | null;
  outputLpnCode?: string | null;
  outputItemCode: string;
  qty: number;
  uom: Uom;
  kind: "CONSUME" | "FILL";
  refType: "PRODUCTION_ORDER";
  refId: ObjectId;
  refCode: string;
  at: Date;
}

// ---------------------------------------------------------------------------
// Outbound
// ---------------------------------------------------------------------------

export interface SoLine {
  lineNo: number;
  itemId: ObjectId;
  itemCode: string;
  itemName: string;
  qty: number;
  uom: Uom;
  allocatedQty: number;
  pickedQty: number;
  shippedQty: number;
}

export interface SalesOrderDoc {
  _id: ObjectId;
  siteId: ObjectId;
  code: string;
  customerId: ObjectId;
  customerName: string;
  customerRef?: string | null;
  requiredDate?: Date | null;
  status: SoStatus;
  lines: SoLine[];
  dispatchLocationId?: ObjectId | null;
  createdBy: Stamp;
  createdAt: Date;
  updatedAt: Date;
  version: number;
}

export interface ShipmentLpn {
  lpnId: ObjectId;
  lpnCode: string;
  itemId: ObjectId;
  itemCode: string;
  lotId: ObjectId;
  lotCode: string;
  qty: number;
  uom: Uom;
}

export interface ShipmentDoc {
  _id: ObjectId;
  siteId: ObjectId;
  code: string;
  salesOrderId: ObjectId;
  salesOrderCode: string;
  customerId: ObjectId;
  customerName: string;
  carrier?: string | null;
  vehicleRef?: string | null;
  lpns: ShipmentLpn[];
  checklist: Record<string, boolean>;
  approvedBy: Stamp;
  shippedBy: Stamp;
  shippedAt: Date;
  createdAt: Date;
}

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

export interface UserDoc {
  _id: ObjectId;
  username: string;
  name: string;
  email?: string | null;
  role: Role;
  /** Empty with allSites=true means every site. */
  siteIds: ObjectId[];
  allSites: boolean;
  defaultSiteId?: ObjectId | null;
  passwordHash: string;
  mustChangePassword: boolean;
  active: boolean;
  pending?: boolean;
  createdAt: Date;
  updatedAt: Date;
  lastLoginAt: Date | null;
}

export interface SessionDoc {
  _id: string; // sha256(token)
  userId: ObjectId;
  siteId?: ObjectId | null;
  createdAt: Date;
  expiresAt: Date;
  lastSeenAt: Date;
}

export interface ThrottleDoc {
  _id: string;
  count: number;
  expiresAt: Date;
}

export interface AuditDoc {
  _id: ObjectId;
  siteId?: ObjectId | null;
  action: string;
  entityType: string;
  entityId?: ObjectId | null;
  entityCode?: string | null;
  userId?: ObjectId | null;
  userName: string;
  ip?: string | null;
  before?: unknown;
  after?: unknown;
  details?: Record<string, unknown> | null;
  at: Date;
}

export interface CounterDoc {
  _id: string; // e.g. "LPN:AUDB"
  seq: number;
}

export interface MigrationDoc {
  _id: string; // migration id
  appliedAt: Date;
  description: string;
}

export interface PrintJobDoc {
  _id: ObjectId;
  siteId: ObjectId;
  labelType: "LPN" | "LOCATION" | "SAMPLE" | "FG" | "RELEASED" | "LOT";
  codes: string[];
  format: "HTML" | "ZPL";
  reprint: boolean;
  userName: string;
  at: Date;
}
