/**
 * Master data: create and change sites, locations, items, specs, suppliers, customers,
 * container types, reason codes, recipes and site settings. Nothing here is ever hard-deleted:
 * records are deactivated, so history keeps pointing at them. Every change is audited.
 */
import { ObjectId } from "mongodb";
import { z } from "zod";
import { col } from "@/db/collections";
import { DG_GROUPS, ITEM_TYPES, LOCATION_TYPES, SUPPLIER_STATUSES, UOMS, type QcSpecDoc, type RecipeDoc } from "@/db/types";
import { audit, DEFAULT_SETTINGS, DomainError, notFound, requirePerm, stamp, type Ctx } from "./context";
import { can } from "@/lib/auth/permissions";
import { insertLocations, starterLayout } from "@/db/seed/base";

const id = z.string().refine((s) => ObjectId.isValid(s), "Invalid id");
const optText = (max = 500) => z.string().trim().max(max).nullish().transform((v) => (v ? v : null));
const upperCode = (re: RegExp, msg: string) => z.string().trim().toUpperCase().regex(re, msg);
const posNum = z.coerce.number().positive();
const optNum = z.preprocess((v) => (v === "" || v === undefined ? null : v), z.coerce.number().min(0).nullable());

const toOid = (s: string, what: string) => {
  if (!ObjectId.isValid(s)) throw notFound(what);
  return new ObjectId(s);
};

function dup(err: unknown, what: string): never {
  if ((err as { code?: number }).code === 11000) throw new DomainError("DUPLICATE", `${what} already exists`, 409);
  throw err;
}

// ---------------------------------------------------------------- sites & settings

export const siteSchema = z.object({
  code: upperCode(/^[A-Z]{2}-[A-Z0-9]{2,4}$/, "Site code like AU-DB"),
  shortCode: upperCode(/^[A-Z0-9]{3,6}$/, "Short code: 3 to 6 letters or numbers, e.g. AUDB"),
  name: z.string().trim().min(1).max(120),
  country: z.string().trim().min(2).max(80),
  region: z.string().trim().max(80).default(""),
  timezone: z.string().trim().min(3).max(60),
  address: optText(300),
  active: z.boolean().default(true),
  starterLayout: z.boolean().default(true),
});

export async function createSite(ctx: Ctx, input: z.input<typeof siteSchema>) {
  requirePerm(ctx, "master.manage");
  const d = siteSchema.parse(input);
  try {
    Intl.DateTimeFormat("en", { timeZone: d.timezone });
  } catch {
    throw new DomainError("BAD_TIMEZONE", `Unknown time zone ${d.timezone}`);
  }
  const now = new Date();
  const { starterLayout: withLayout, ...doc } = d;
  const _id = new ObjectId();
  try {
    await col(ctx.db).sites.insertOne({ _id, ...doc, address: doc.address ?? undefined, isPilot: false, createdAt: now, updatedAt: now });
  } catch (err) {
    dup(err, `Site ${d.code}`);
  }
  await col(ctx.db).settings.insertOne({ _id: new ObjectId(), siteId: _id, ...DEFAULT_SETTINGS, updatedAt: now });
  if (withLayout) await insertLocations(ctx.db, _id, starterLayout());
  await audit(ctx, { siteId: _id, action: "SITE_CREATED", entityType: "SITE", entityId: _id, entityCode: d.code, after: doc });
  return _id;
}

export async function updateSite(ctx: Ctx, siteId: string, input: Partial<z.input<typeof siteSchema>>) {
  requirePerm(ctx, "master.manage");
  const d = siteSchema.omit({ code: true, shortCode: true, starterLayout: true }).partial().parse(input);
  const res = await col(ctx.db).sites.findOneAndUpdate({ _id: toOid(siteId, "Site") }, { $set: { ...d, address: d.address ?? undefined, updatedAt: new Date() } });
  if (!res) throw notFound("Site");
  await audit(ctx, { siteId: res._id, action: "SITE_UPDATED", entityType: "SITE", entityId: res._id, entityCode: res.code, before: { name: res.name, active: res.active }, after: d });
}

export const settingsSchema = z.object({
  overReceiptTolerancePct: z.coerce.number().min(0).max(100),
  separateReleaser: z.boolean(),
  enforceQuarantineZone: z.boolean(),
  allowLotSubstitution: z.boolean(),
  adjustmentApprovalPct: z.coerce.number().min(0).max(100),
  retentionYears: z.coerce.number().int().min(1).max(30),
  expiryWarningDays: z.coerce.number().int().min(0).max(3650),
  consumeTolerancePct: z.coerce.number().min(0).max(100),
});

export async function updateSettings(ctx: Ctx, input: Partial<z.input<typeof settingsSchema>>) {
  requirePerm(ctx, "master.manage");
  const d = settingsSchema.partial().parse(input);
  const before = await col(ctx.db).settings.findOne({ siteId: ctx.site._id });
  await col(ctx.db).settings.updateOne(
    { siteId: ctx.site._id },
    { $set: { ...d, updatedAt: new Date() }, $setOnInsert: { ...Object.fromEntries(Object.entries(DEFAULT_SETTINGS).filter(([k]) => !(k in d))) } },
    { upsert: true },
  );
  await audit(ctx, { action: "SETTINGS_UPDATED", entityType: "SETTINGS", entityCode: ctx.site.code, before, after: d });
}

// ---------------------------------------------------------------- locations

export const locationSchema = z.object({
  code: upperCode(/^[A-Z0-9][A-Z0-9-]{1,39}$/, "Location codes: capitals, numbers and dashes, e.g. RM-A-01-1"),
  name: z.string().trim().min(1).max(120),
  type: z.enum(LOCATION_TYPES),
  zone: z.string().trim().min(1).max(40),
  aisle: optText(10),
  rack: optText(10),
  level: optText(10),
  dgGroupsAllowed: z.array(z.enum(DG_GROUPS)).default([]),
  maxLpns: z.preprocess((v) => (v === "" || v === undefined ? null : v), z.coerce.number().int().min(1).nullable()),
  capacityQty: optNum,
  pickable: z.boolean().optional(),
  blocked: z.boolean().default(false),
  active: z.boolean().default(true),
});

const defaultPickable = (type: string) => !["RECEIVING", "TANK", "FILLING", "REJECT", "RETENTION", "DISPATCH"].includes(type);

export async function createLocation(ctx: Ctx, input: z.input<typeof locationSchema>) {
  requirePerm(ctx, "master.manage");
  const d = locationSchema.parse(input);
  const n = await insertLocations(ctx.db, ctx.site._id, [
    { ...d, aisle: d.aisle ?? undefined, rack: d.rack ?? undefined, level: d.level ?? undefined, pickable: d.pickable ?? defaultPickable(d.type) },
  ]);
  if (!n) throw new DomainError("DUPLICATE", `Location ${d.code} already exists`, 409);
  await audit(ctx, { action: "LOCATION_CREATED", entityType: "LOCATION", entityCode: d.code, after: d });
}

export async function updateLocation(ctx: Ctx, locId: string, input: Partial<z.input<typeof locationSchema>>) {
  requirePerm(ctx, "master.manage");
  const d = locationSchema.omit({ code: true }).partial().parse(input);
  const c = col(ctx.db);
  const loc = await c.locations.findOne({ _id: toOid(locId, "Location"), siteId: ctx.site._id });
  if (!loc) throw notFound("Location");
  if (d.active === false && (await c.lpns.countDocuments({ locationId: loc._id, status: { $in: ["RECEIVED", "STORED", "STAGED", "IN_PROCESS"] } }))) {
    throw new DomainError("NOT_EMPTY", `${loc.code} still holds stock. Move it out first.`, 409);
  }
  const set = Object.fromEntries(Object.entries({ ...d, aisle: d.aisle ?? undefined, rack: d.rack ?? undefined, level: d.level ?? undefined }).filter(([, v]) => v !== undefined));
  await c.locations.updateOne({ _id: loc._id }, { $set: { ...set, updatedAt: new Date() } });
  await audit(ctx, { action: "LOCATION_UPDATED", entityType: "LOCATION", entityId: loc._id, entityCode: loc.code, before: { blocked: loc.blocked, active: loc.active, type: loc.type }, after: d });
}

export const generatorSchema = z.object({
  prefix: upperCode(/^[A-Z0-9]{1,8}$/, "Prefix: up to 8 capitals or numbers, e.g. RM"),
  zone: z.string().trim().min(1).max(40),
  type: z.enum(LOCATION_TYPES),
  aisles: z.string().trim().toUpperCase().min(1).max(60), // "A,B,C" or "A-D"
  racks: z.coerce.number().int().min(1).max(99),
  levels: z.coerce.number().int().min(1).max(9),
  maxLpns: z.coerce.number().int().min(1).max(99).default(1),
  dgGroupsAllowed: z.array(z.enum(DG_GROUPS)).default([]),
});

export function expandAisles(spec: string): string[] {
  const out: string[] = [];
  for (const part of spec.split(/[,\s]+/).filter(Boolean)) {
    const m = part.match(/^([A-Z0-9])-([A-Z0-9])$/);
    if (m) {
      for (let ch = m[1].charCodeAt(0); ch <= m[2].charCodeAt(0); ch++) out.push(String.fromCharCode(ch));
    } else out.push(part);
  }
  return [...new Set(out)];
}

/** Bulk-creates rack locations PREFIX-AISLE-BAY-LEVEL, e.g. RM-A-01-1. Existing codes are skipped. */
export async function generateLocations(ctx: Ctx, input: z.input<typeof generatorSchema>) {
  requirePerm(ctx, "master.manage");
  const d = generatorSchema.parse(input);
  const aisles = expandAisles(d.aisles);
  if (aisles.length * d.racks * d.levels > 2000) throw new DomainError("TOO_MANY", "That would create more than 2,000 locations at once");
  const specs = [];
  for (const a of aisles)
    for (let r = 1; r <= d.racks; r++)
      for (let l = 1; l <= d.levels; l++) {
        const rr = String(r).padStart(2, "0");
        specs.push({
          code: `${d.prefix}-${a}-${rr}-${l}`,
          name: `${d.zone} aisle ${a}, bay ${rr}, level ${l}`,
          type: d.type,
          zone: d.zone,
          aisle: a,
          rack: rr,
          level: String(l),
          dgGroupsAllowed: d.dgGroupsAllowed,
          maxLpns: d.maxLpns,
          capacityQty: null,
          pickable: defaultPickable(d.type),
        });
      }
  const created = await insertLocations(ctx.db, ctx.site._id, specs);
  await audit(ctx, { action: "LOCATIONS_GENERATED", entityType: "LOCATION", details: { prefix: d.prefix, aisles, racks: d.racks, levels: d.levels, created } });
  return { created, skipped: specs.length - created, codes: specs.map((s) => s.code) };
}

// ---------------------------------------------------------------- items

export const itemSchema = z.object({
  code: z.string().trim().min(1).max(60),
  name: z.string().trim().min(1).max(200),
  type: z.enum(ITEM_TYPES),
  baseUom: z.enum(UOMS),
  specificGravity: posNum.default(1),
  financialCode: optText(60),
  qcRequired: z.boolean().default(true),
  shelfLifeDays: optNum,
  retestDays: optNum,
  dgGroup: z.enum(DG_GROUPS).default("GENERAL"),
  dgClass: optText(10),
  unNumber: optText(10),
  packingGroup: optText(5),
  storageNotes: optText(500),
  reorderPoint: optNum,
  bulkItemId: id.nullish(),
  containerTypeId: id.nullish(),
  packSize: z.preprocess((v) => (v === "" || v === undefined ? null : v), z.coerce.number().positive().nullable()).optional(),
  unitsPerPallet: optNum.optional(),
  active: z.boolean().default(true),
  clearFlags: z.boolean().optional(),
});

function itemFields(d: Partial<z.output<typeof itemSchema>>) {
  const { clearFlags, bulkItemId, containerTypeId, ...rest } = d;
  void clearFlags;
  const out: Record<string, unknown> = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
  if (bulkItemId !== undefined) out.bulkItemId = bulkItemId ? new ObjectId(bulkItemId) : null;
  if (containerTypeId !== undefined) {
    out.containerTypeId = containerTypeId ? new ObjectId(containerTypeId) : null;
    out.defaultContainerTypeId = out.containerTypeId;
  }
  return out;
}

export async function createItem(ctx: Ctx, input: z.input<typeof itemSchema>) {
  requirePerm(ctx, "master.manage");
  const d = itemSchema.parse(input);
  if (d.type === "FG" && (!d.bulkItemId || !d.packSize)) throw new DomainError("FG_FIELDS", "A finished product needs the bulk product it is filled from, and its pack size");
  const now = new Date();
  const _id = new ObjectId();
  try {
    await col(ctx.db).items.insertOne({ _id, ...(itemFields(d) as object), dataFlags: [], createdAt: now, updatedAt: now } as never);
  } catch (err) {
    dup(err, `Item ${d.code}`);
  }
  await audit(ctx, { siteId: null, action: "ITEM_CREATED", entityType: "ITEM", entityId: _id, entityCode: d.code, after: d });
  return _id;
}

export async function updateItem(ctx: Ctx, itemId: string, input: Partial<z.input<typeof itemSchema>>) {
  requirePerm(ctx, "master.manage");
  const d = itemSchema.omit({ code: true }).partial().parse(input);
  const c = col(ctx.db);
  const item = await c.items.findOne({ _id: toOid(itemId, "Item") });
  if (!item) throw notFound("Item");
  if (d.baseUom && d.baseUom !== item.baseUom && (await c.lots.findOne({ itemId: item._id }))) {
    throw new DomainError("UOM_LOCKED", "The unit cannot change once stock has been received. Create a new item instead.", 409);
  }
  const set = itemFields(d);
  if (d.clearFlags) set.dataFlags = [];
  await c.items.updateOne({ _id: item._id }, { $set: { ...set, updatedAt: new Date() } });
  await audit(ctx, {
    siteId: null,
    action: "ITEM_UPDATED",
    entityType: "ITEM",
    entityId: item._id,
    entityCode: item.code,
    before: Object.fromEntries(Object.keys(set).map((k) => [k, (item as unknown as Record<string, unknown>)[k]])),
    after: set,
  });
}

// ---------------------------------------------------------------- QC specs (versioned)

export const specParamSchema = z.object({
  code: z.string().trim().min(1).max(40),
  name: z.string().trim().min(1).max(120),
  unit: z.string().trim().max(20).default(""),
  kind: z.enum(["NUMERIC", "RANGE", "TEXT"]),
  target: optNum.optional(),
  tolerancePct: optNum.optional(),
  lower: z.preprocess((v) => (v === "" || v === undefined ? null : v), z.coerce.number().nullable()).optional(),
  upper: z.preprocess((v) => (v === "" || v === undefined ? null : v), z.coerce.number().nullable()).optional(),
  expectedText: optText(200).optional(),
});

export const specSchema = z.object({
  defaultTolerancePct: z.coerce.number().min(0).max(100).default(20),
  parameters: z.array(specParamSchema).min(1, "Add at least one parameter"),
  notes: optText(500),
});

/** Saves a new DRAFT version, or updates the current draft. */
export async function saveSpecDraft(ctx: Ctx, itemId: string, input: z.input<typeof specSchema>): Promise<QcSpecDoc> {
  requirePerm(ctx, "spec.manage");
  const d = specSchema.parse(input);
  const c = col(ctx.db);
  const item = await c.items.findOne({ _id: toOid(itemId, "Item") });
  if (!item) throw notFound("Item");
  for (const p of d.parameters) {
    if (p.kind === "NUMERIC" && p.target == null) throw new DomainError("SPEC", `${p.name}: enter the target value`);
    if (p.kind === "RANGE" && (p.lower == null || p.upper == null)) throw new DomainError("SPEC", `${p.name}: enter the lower and upper limits`);
    if (p.kind === "TEXT" && !p.expectedText) throw new DomainError("SPEC", `${p.name}: enter the expected result`);
  }
  const latest = await c.qcSpecs.findOne({ itemId: item._id }, { sort: { version: -1 } });
  const now = new Date();
  const parameters = d.parameters.map((p) => ({ ...p, target: p.target ?? null, tolerancePct: p.tolerancePct ?? null, lower: p.lower ?? null, upper: p.upper ?? null, expectedText: p.expectedText ?? null }));
  if (latest?.status === "DRAFT") {
    await c.qcSpecs.updateOne({ _id: latest._id }, { $set: { parameters, defaultTolerancePct: d.defaultTolerancePct, notes: d.notes ?? undefined, updatedAt: now } });
    await audit(ctx, { siteId: null, action: "SPEC_DRAFT_SAVED", entityType: "SPEC", entityId: latest._id, entityCode: `${item.code} v${latest.version}` });
    return (await c.qcSpecs.findOne({ _id: latest._id }))!;
  }
  const doc: QcSpecDoc = {
    _id: new ObjectId(),
    itemId: item._id,
    itemCode: item.code,
    version: (latest?.version ?? 0) + 1,
    status: "DRAFT",
    defaultTolerancePct: d.defaultTolerancePct,
    parameters,
    effectiveFrom: now,
    approvedBy: null,
    notes: d.notes ?? undefined,
    createdAt: now,
    updatedAt: now,
  };
  await c.qcSpecs.insertOne(doc);
  await audit(ctx, { siteId: null, action: "SPEC_DRAFT_CREATED", entityType: "SPEC", entityId: doc._id, entityCode: `${item.code} v${doc.version}` });
  return doc;
}

/** Approves the draft. The previous approved version is superseded; open inspections keep the version they started with. */
export async function approveSpec(ctx: Ctx, specId: string) {
  requirePerm(ctx, "spec.manage");
  const c = col(ctx.db);
  const spec = await c.qcSpecs.findOne({ _id: toOid(specId, "Spec") });
  if (!spec) throw notFound("Spec");
  if (spec.status !== "DRAFT") throw new DomainError("SPEC_STATE", "Only a draft can be approved");
  const now = new Date();
  await c.qcSpecs.updateMany({ itemId: spec.itemId, status: "APPROVED" }, { $set: { status: "SUPERSEDED", updatedAt: now } });
  await c.qcSpecs.updateOne({ _id: spec._id }, { $set: { status: "APPROVED", approvedBy: stamp(ctx, now), effectiveFrom: now, updatedAt: now } });
  await audit(ctx, { siteId: null, action: "SPEC_APPROVED", entityType: "SPEC", entityId: spec._id, entityCode: `${spec.itemCode} v${spec.version}` });
}

// ---------------------------------------------------------------- partners & reference data

const contact = z.object({ name: optText(120), email: optText(200), phone: optText(60) }).partial().nullish();

export const supplierSchema = z.object({
  code: upperCode(/^[A-Z0-9][A-Z0-9_-]{0,39}$/, "Supplier code: capitals, numbers, dashes"),
  name: z.string().trim().min(1).max(200),
  country: optText(80),
  status: z.enum(SUPPLIER_STATUSES).default("PENDING"),
  coaRequired: z.boolean().default(true),
  approvedItemIds: z.array(id).default([]),
  contact,
  notes: optText(1000),
  active: z.boolean().default(true),
});

export const customerSchema = z.object({
  code: upperCode(/^[A-Z0-9][A-Z0-9_-]{0,39}$/, "Customer code: capitals, numbers, dashes"),
  name: z.string().trim().min(1).max(200),
  country: optText(80),
  address: optText(300),
  contact,
  active: z.boolean().default(true),
});

export const containerTypeSchema = z.object({
  code: upperCode(/^[A-Z0-9_]{2,20}$/, "Code: capitals, numbers, underscores, e.g. CAN20L"),
  name: z.string().trim().min(1).max(120),
  capacity: posNum,
  uom: z.enum(UOMS),
  tareKg: optNum,
  isBulk: z.boolean().default(false),
  active: z.boolean().default(true),
});

export const reasonCodeSchema = z.object({
  category: z.enum(["ADJUSTMENT", "HOLD", "REJECT", "COUNT", "UNPLANNED_RECEIPT", "MOVE", "SCRAP", "DEVIATION"]),
  code: upperCode(/^[A-Z0-9_]{2,40}$/, "Code: capitals, numbers, underscores"),
  description: z.string().trim().min(1).max(200),
  active: z.boolean().default(true),
});

type Simple = "suppliers" | "customers" | "containerTypes" | "reasonCodes";
const SIMPLE: Record<Simple, { schema: z.ZodObject; label: string; key: string[] }> = {
  suppliers: { schema: supplierSchema, label: "Supplier", key: ["code"] },
  customers: { schema: customerSchema, label: "Customer", key: ["code"] },
  containerTypes: { schema: containerTypeSchema, label: "Container type", key: ["code"] },
  reasonCodes: { schema: reasonCodeSchema, label: "Reason code", key: ["category", "code"] },
};

function normalise(kind: Simple, d: Record<string, unknown>) {
  const out = { ...d };
  if (kind === "suppliers" && Array.isArray(out.approvedItemIds)) out.approvedItemIds = (out.approvedItemIds as string[]).map((s) => new ObjectId(s));
  if (kind === "suppliers" && out.status === "APPROVED") out.qualifiedAt = new Date();
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

export async function createSimple(ctx: Ctx, kind: Simple, input: Record<string, unknown>) {
  requirePerm(ctx, "master.manage");
  const cfg = SIMPLE[kind];
  const d = normalise(kind, cfg.schema.parse(input) as Record<string, unknown>);
  const now = new Date();
  const _id = new ObjectId();
  const doc = kind === "reasonCodes" ? { _id, ...d } : { _id, ...d, createdAt: now, updatedAt: now };
  try {
    await (col(ctx.db)[kind] as unknown as { insertOne: (d: unknown) => Promise<unknown> }).insertOne(doc);
  } catch (err) {
    dup(err, `${cfg.label} ${String(d.code)}`);
  }
  await audit(ctx, { siteId: null, action: `${cfg.label.toUpperCase().replace(/ /g, "_")}_CREATED`, entityType: kind.toUpperCase(), entityId: _id, entityCode: String(d.code), after: d });
  return _id;
}

export async function updateSimple(ctx: Ctx, kind: Simple, docId: string, input: Record<string, unknown>) {
  requirePerm(ctx, "master.manage");
  const cfg = SIMPLE[kind];
  const omit = Object.fromEntries(cfg.key.map((k) => [k, true])) as Record<string, true>;
  const d = normalise(kind, cfg.schema.omit(omit).partial().parse(input) as Record<string, unknown>);
  // A partial parse still applies defaults; only keep what was sent.
  for (const k of Object.keys(d)) if (!(k in input)) delete d[k];
  const collection = col(ctx.db)[kind] as unknown as {
    findOneAndUpdate: (f: unknown, u: unknown) => Promise<Record<string, unknown> | null>;
  };
  const before = await collection.findOneAndUpdate({ _id: toOid(docId, cfg.label) }, { $set: kind === "reasonCodes" ? d : { ...d, updatedAt: new Date() } });
  if (!before) throw notFound(cfg.label);
  if (kind === "suppliers" && d.status === "BLOCKED" && before.status !== "BLOCKED") {
    // Blocking a supplier stops new orders and receipts; say so on its open POs.
    await col(ctx.db).purchaseOrders.updateMany(
      { supplierId: before._id as ObjectId, status: { $nin: ["RECEIVED", "CLOSED", "CANCELLED"] } },
      { $push: { milestones: { type: "NOTE", at: new Date(), by: ctx.user.name, note: "Supplier blocked: do not receive" } } },
    );
  }
  await audit(ctx, {
    siteId: null,
    action: `${cfg.label.toUpperCase().replace(/ /g, "_")}_UPDATED`,
    entityType: kind.toUpperCase(),
    entityId: before._id as ObjectId,
    entityCode: String(before.code),
    before: Object.fromEntries(Object.keys(d).map((k) => [k, before[k]])),
    after: d,
  });
}

// ---------------------------------------------------------------- recipes (versioned)

export const recipeSchema = z.object({
  code: upperCode(/^[A-Z0-9][A-Z0-9_-]{1,59}$/, "Recipe code: capitals, numbers, dashes"),
  name: z.string().trim().min(1).max(200),
  productItemId: id,
  batchSize: posNum,
  batchUom: z.enum(UOMS),
  components: z
    .array(z.object({ itemId: id, qty: posNum, tolerancePct: z.coerce.number().min(0).max(100).default(2), notes: optText(300) }))
    .min(1, "Add at least one component"),
  checks: z
    .array(
      z.object({
        code: z.string().trim().min(1).max(40),
        name: z.string().trim().min(1).max(120),
        unit: z.string().trim().max(20).default(""),
        lower: z.preprocess((v) => (v === "" || v === undefined ? null : v), z.coerce.number().nullable()),
        upper: z.preprocess((v) => (v === "" || v === undefined ? null : v), z.coerce.number().nullable()),
        expectedText: optText(200),
      }),
    )
    .default([]),
  instructions: optText(4000),
});

export async function saveRecipeDraft(ctx: Ctx, input: z.input<typeof recipeSchema>): Promise<RecipeDoc> {
  if (!can(ctx.user.role, "production.plan") && !can(ctx.user.role, "master.manage")) requirePerm(ctx, "production.plan");
  const d = recipeSchema.parse(input);
  const c = col(ctx.db);
  const product = await c.items.findOne({ _id: new ObjectId(d.productItemId) });
  if (!product || product.type !== "BULK") throw new DomainError("NOT_BULK", "The product of a recipe must be a BULK item");
  const items = await c.items.find({ _id: { $in: d.components.map((x) => new ObjectId(x.itemId)) } }).toArray();
  const components = d.components.map((x, i) => {
    const it = items.find((t) => t._id.equals(new ObjectId(x.itemId)));
    if (!it) throw notFound(`Component ${i + 1}`);
    if (it._id.equals(product._id)) throw new DomainError("CIRCULAR", "A recipe cannot use its own product");
    return { seq: (i + 1) * 10, itemId: it._id, itemCode: it.code, itemName: it.name, qty: x.qty, uom: it.baseUom, tolerancePct: x.tolerancePct, notes: x.notes ?? undefined };
  });
  const latest = await c.recipes.findOne({ code: d.code }, { sort: { version: -1 } });
  const now = new Date();
  const body = { name: d.name, productItemId: product._id, productItemCode: product.code, batchSize: d.batchSize, batchUom: d.batchUom, components, checks: d.checks, instructions: d.instructions ?? undefined, updatedAt: now };
  if (latest?.status === "DRAFT") {
    await c.recipes.updateOne({ _id: latest._id }, { $set: body });
    await audit(ctx, { siteId: null, action: "RECIPE_DRAFT_SAVED", entityType: "RECIPE", entityId: latest._id, entityCode: `${d.code} v${latest.version}` });
    return (await c.recipes.findOne({ _id: latest._id }))!;
  }
  const doc: RecipeDoc = { _id: new ObjectId(), code: d.code, version: (latest?.version ?? 0) + 1, status: "DRAFT", approvedBy: null, createdAt: now, ...body };
  await c.recipes.insertOne(doc);
  await audit(ctx, { siteId: null, action: "RECIPE_DRAFT_CREATED", entityType: "RECIPE", entityId: doc._id, entityCode: `${d.code} v${doc.version}` });
  return doc;
}

export async function approveRecipe(ctx: Ctx, recipeId: string) {
  requirePerm(ctx, "production.verify");
  const c = col(ctx.db);
  const r = await c.recipes.findOne({ _id: toOid(recipeId, "Recipe") });
  if (!r) throw notFound("Recipe");
  if (r.status !== "DRAFT") throw new DomainError("RECIPE_STATE", "Only a draft can be approved");
  const now = new Date();
  await c.recipes.updateMany({ code: r.code, status: "APPROVED" }, { $set: { status: "SUPERSEDED", updatedAt: now } });
  await c.recipes.updateOne({ _id: r._id }, { $set: { status: "APPROVED", approvedBy: stamp(ctx, now), updatedAt: now } });
  await audit(ctx, { siteId: null, action: "RECIPE_APPROVED", entityType: "RECIPE", entityId: r._id, entityCode: `${r.code} v${r.version}` });
}
