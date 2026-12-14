import "server-only";
import { ObjectId } from "mongodb";
import { col } from "@/db/collections";
import type { PrintJobDoc } from "@/db/types";
import type { Ctx } from "@/domain/context";
import { bagQty, bagsOnPallet } from "@/domain/bags";
import { bagLabels, locationLabel, lpnLabel, releasedLabel, sampleLabel, type LabelModel } from "@/domain/labels";

const oid = (s: string | null) => (s && ObjectId.isValid(s) ? new ObjectId(s) : null);
const MAX = 500;

/**
 * Turns a print request (?receipt=, ?lpn=, ?lot=, ?mo=, ?sample=, ?location=, ?locations=ZONE|ALL,
 * ?released=lotId, ?bags=LPN codes, ?receiptBags=receiptId) into label models for this site.
 */
export async function loadLabels(ctx: Ctx, q: URLSearchParams): Promise<{ type: PrintJobDoc["labelType"]; labels: LabelModel[] }> {
  const c = col(ctx.db);
  const siteId = ctx.site._id;
  const siteName = `${ctx.site.code} ${ctx.site.name}`;

  const lpnLabels = async (filter: Record<string, unknown>) => {
    const lpns = await c.lpns.find({ siteId, ...filter }).sort({ code: 1 }).limit(MAX).toArray();
    const [lots, items] = await Promise.all([
      c.lots.find({ _id: { $in: [...new Set(lpns.map((l) => l.lotId.toHexString()))].map((x) => new ObjectId(x)) } }).toArray(),
      c.items.find({ _id: { $in: [...new Set(lpns.map((l) => l.itemId.toHexString()))].map((x) => new ObjectId(x)) } }).toArray(),
    ]);
    return lpns.flatMap((l) => {
      const lot = lots.find((x) => x._id.equals(l.lotId));
      const item = items.find((x) => x._id.equals(l.itemId));
      return lot && item ? [lpnLabel(l, lot, item, siteName)] : [];
    });
  };

  /** A label for every bag still on each pallet (bags already used are skipped). */
  const bagLabelsFor = async (filter: Record<string, unknown>) => {
    const lpns = await c.lpns.find({ siteId, status: { $in: ["RECEIVED", "STORED", "STAGED"] }, units: { $gt: 0 }, ...filter }).sort({ code: 1 }).limit(MAX).toArray();
    const [lots, items, containers] = await Promise.all([
      c.lots.find({ _id: { $in: lpns.map((l) => l.lotId) } }).toArray(),
      c.items.find({ _id: { $in: lpns.map((l) => l.itemId) } }).toArray(),
      c.containerTypes.find({ _id: { $in: lpns.flatMap((l) => (l.containerTypeId ? [l.containerTypeId] : [])) } }).toArray(),
    ]);
    const out: LabelModel[] = [];
    for (const l of lpns) {
      const lot = lots.find((x) => x._id.equals(l.lotId));
      const item = items.find((x) => x._id.equals(l.itemId));
      const ct = containers.find((x) => l.containerTypeId && x._id.equals(l.containerTypeId));
      const perBag = bagQty(l, ct);
      if (!lot || !item || !perBag) continue;
      const total = bagsOnPallet(l);
      const used = new Set(l.bagsUsed ?? []);
      const bags = Array.from({ length: total }, (_, i) => i + 1).filter((n) => !used.has(n));
      out.push(...bagLabels(l, lot, item, siteName, perBag, bags, total));
      if (out.length >= MAX) break;
    }
    return out.slice(0, MAX);
  };

  const bagCodes = q.getAll("bags").flatMap((s) => s.split(",")).map((s) => s.trim().toUpperCase()).filter(Boolean);
  if (bagCodes.length) return { type: "LPN", labels: await bagLabelsFor({ code: { $in: bagCodes } }) };
  const receiptBags = oid(q.get("receiptBags"));
  if (receiptBags) {
    const r = await c.receipts.findOne({ _id: receiptBags, siteId });
    return { type: "LPN", labels: r ? await bagLabelsFor({ _id: { $in: r.lines.flatMap((l) => l.lpnIds) } }) : [] };
  }

  const receipt = oid(q.get("receipt"));
  if (receipt) {
    const r = await c.receipts.findOne({ _id: receipt, siteId });
    return { type: "LPN", labels: r ? await lpnLabels({ _id: { $in: r.lines.flatMap((l) => l.lpnIds) } }) : [] };
  }
  const lpnCodes = q.getAll("lpn").flatMap((s) => s.split(",")).map((s) => s.trim().toUpperCase()).filter(Boolean);
  if (lpnCodes.length) return { type: "LPN", labels: await lpnLabels({ code: { $in: lpnCodes } }) };
  const lot = oid(q.get("lot"));
  if (lot) return { type: "LPN", labels: await lpnLabels({ lotId: lot, status: { $in: ["RECEIVED", "STORED", "STAGED", "IN_PROCESS"] } }) };
  const mo = oid(q.get("mo"));
  if (mo) {
    const order = await c.productionOrders.findOne({ _id: mo, siteId });
    return { type: "FG", labels: order ? await lpnLabels({ _id: { $in: order.fills.flatMap((f) => f.lpnIds) } }) : [] };
  }
  const sample = oid(q.get("sample"));
  if (sample) {
    const s = await c.samples.findOne({ _id: sample, siteId });
    return { type: "SAMPLE", labels: s ? [sampleLabel(s)] : [] };
  }
  const released = oid(q.get("released"));
  if (released) {
    const l = await c.lots.findOne({ _id: released, siteId });
    if (!l) return { type: "RELEASED", labels: [] };
    const ev = [...l.statusHistory].reverse().find((h) => h.status === "RELEASED");
    const n = Math.min(MAX, Math.max(1, Number(q.get("copies") ?? 0) || (await c.lpns.countDocuments({ lotId: l._id, status: { $in: ["RECEIVED", "STORED", "STAGED"] } })) || 1));
    return { type: "RELEASED", labels: Array.from({ length: n }, () => releasedLabel(l, ev?.by ?? null, ev?.at ?? null)) };
  }
  const location = q.get("location");
  const zone = q.get("locations");
  if (location || zone) {
    const filter: Record<string, unknown> = { siteId, active: true };
    if (location) filter.code = { $in: location.split(",").map((s) => s.trim().toUpperCase()) };
    else if (zone && zone !== "ALL") filter.zone = zone;
    const locs = await c.locations.find(filter).sort({ sequence: 1 }).limit(MAX).toArray();
    return { type: "LOCATION", labels: locs.map(locationLabel) };
  }
  return { type: "LPN", labels: [] };
}

/** Records the print (or reprint) so label history is auditable. */
export async function logPrint(ctx: Ctx, type: PrintJobDoc["labelType"], codes: string[], format: PrintJobDoc["format"]) {
  if (!codes.length) return;
  const c = col(ctx.db);
  const before = await c.printJobs.countDocuments({ siteId: ctx.site._id, labelType: type, codes: { $in: codes.slice(0, 50) } });
  await c.printJobs.insertOne({ _id: new ObjectId(), siteId: ctx.site._id, labelType: type, codes: codes.slice(0, MAX), format, reprint: before > 0, userName: ctx.user.name, at: new Date() });
}
