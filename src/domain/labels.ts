/**
 * Labels: 100 × 150 mm (4 × 6 in), the common thermal-label size.
 * Rendered as HTML with SVG barcodes for printing from the browser, or as ZPL for Zebra printers
 * (203 dpi: 812 × 1218 dots).
 *
 * The barcode on an LPN or location label holds only its code. The scanner screens look the
 * code up live, so a label never shows a stale QC status as if it were current: status is read
 * from the system at every scan.
 */
import bwipjs from "bwip-js/node";
import type { ItemDoc, LocationDoc, LotDoc, LpnDoc, SampleDoc } from "@/db/types";
import { bagCode } from "./bags";

export type BarcodeKind = "code128" | "qrcode" | "datamatrix";

/** SVG markup for a barcode. Code 128 for scanners at a distance, QR/DataMatrix for phones. */
export function barcodeSvg(text: string, kind: BarcodeKind = "code128", opts: { height?: number; scale?: number } = {}): string {
  return bwipjs.toSVG({
    bcid: kind,
    text,
    scale: opts.scale ?? 3,
    ...(kind === "code128" ? { height: opts.height ?? 14 } : {}),
    includetext: false,
    paddingwidth: 0,
    paddingheight: 0,
  });
}

export interface LabelField {
  label: string;
  value: string;
  big?: boolean;
}

export interface LabelModel {
  kind: "LPN" | "LOCATION" | "SAMPLE" | "FG" | "BAG";
  code: string; // what the barcode encodes
  title: string;
  subtitle?: string;
  fields: LabelField[];
  banner?: { text: string; tone: "warn" | "danger" | "ok" | "info" };
  dg?: { group: string; class?: string | null; un?: string | null; pg?: string | null } | null;
  footer?: string;
}

const d = (x?: Date | null) => (x ? new Date(x).toISOString().slice(0, 10) : "-");
const qty = (n: number, u: string) => `${Number(n.toFixed(3)).toLocaleString("en-AU")} ${u}`;

function dgOf(item: Pick<ItemDoc, "dgGroup" | "dgClass" | "unNumber" | "packingGroup">) {
  return item.dgGroup === "GENERAL" && !item.dgClass ? null : { group: item.dgGroup, class: item.dgClass, un: item.unNumber, pg: item.packingGroup };
}

export function lpnLabel(lpn: LpnDoc, lot: LotDoc, item: ItemDoc, siteName: string): LabelModel {
  const isFg = item.type === "FG";
  const fields: LabelField[] = [
    { label: "Item", value: `${item.code}` },
    { label: isFg ? "Batch" : "AT batch", value: lot.code, big: true },
  ];
  if (!isFg && lot.supplierBatch) fields.push({ label: "Supplier batch", value: lot.supplierBatch });
  if (!isFg && lot.supplierName) fields.push({ label: "Supplier", value: lot.supplierName });
  fields.push({ label: "Quantity", value: isFg && item.packSize ? `${lpn.qty} × ${item.packSize} L` : qty(lpn.qty, lpn.uom), big: true });
  if (lpn.containerCode) fields.push({ label: "Packaging", value: `${lpn.units ? `${lpn.units} × ` : ""}${lpn.containerCode}` });
  fields.push({ label: isFg ? "Made" : "Received", value: d(isFg ? lot.mfgDate ?? lot.receivedAt : lot.receivedAt) });
  fields.push({ label: "Expiry", value: d(lot.expiryDate) });
  if (lot.poNumber) fields.push({ label: "PO", value: lot.poNumber });
  return {
    kind: isFg ? "FG" : "LPN",
    code: lpn.code,
    title: item.name,
    subtitle: lpn.code,
    fields,
    banner:
      lpn.qcStatus === "RELEASED"
        ? undefined
        : { text: lpn.qcStatus === "QUARANTINE" ? "QUARANTINE: DO NOT USE" : `${lpn.qcStatus.replace("_", " ")}: DO NOT USE`, tone: lpn.qcStatus === "QUARANTINE" ? "warn" : "danger" },
    dg: dgOf(item),
    footer: `${siteName} · Scan to check status before use`,
  };
}

/**
 * One label per bag on a pallet: the pallet's LPN plus the bag number, so a bag carried to the
 * tank can be scanned on its own. No QC banner: a bag label stays on after QC release, and the
 * scan shows the live status.
 */
export function bagLabels(lpn: LpnDoc, lot: LotDoc, item: ItemDoc, siteName: string, perBag: number | null, bags: number[], total: number): LabelModel[] {
  return bags.map((n) => {
    const fields: LabelField[] = [
      { label: "Item", value: item.code },
      { label: "AT batch", value: lot.code, big: true },
    ];
    if (lot.supplierBatch) fields.push({ label: "Supplier batch", value: lot.supplierBatch });
    fields.push({ label: "Bag", value: `${n} of ${total}`, big: true });
    if (perBag) fields.push({ label: "Bag weight", value: qty(perBag, lpn.uom) });
    fields.push({ label: "Pallet LPN", value: lpn.code });
    fields.push({ label: "Expiry", value: d(lot.expiryDate) });
    return {
      kind: "BAG" as const,
      code: bagCode(lpn.code, n),
      title: item.name,
      subtitle: `BAG ${n} of ${total}`,
      fields,
      dg: dgOf(item),
      footer: `${siteName} · Scan at the tank: one scan = one bag`,
    };
  });
}

export function locationLabel(loc: LocationDoc): LabelModel {
  const fields: LabelField[] = [
    { label: "Zone", value: loc.zone },
    { label: "Type", value: loc.type.replace("_", " ") },
  ];
  if (loc.dgGroupsAllowed.length) fields.push({ label: "DG allowed", value: loc.dgGroupsAllowed.join(", ") });
  if (loc.capacityQty) fields.push({ label: "Capacity", value: `${loc.capacityQty.toLocaleString("en-AU")} L` });
  return { kind: "LOCATION", code: loc.code, title: loc.code, subtitle: loc.name, fields };
}

export function sampleLabel(s: SampleDoc): LabelModel {
  return {
    kind: "SAMPLE",
    code: s.code,
    title: s.code,
    subtitle: `${s.type === "RETENTION" ? "Retention" : "Test"} sample · ${s.stage.toLowerCase()}`,
    fields: [
      { label: "Item", value: `${s.itemCode} ${s.itemName}` },
      { label: "AT batch", value: s.lotCode, big: true },
      { label: "Supplier batch", value: s.supplierBatch ?? "-" },
      { label: "Amount", value: `${s.amount} ${s.unit}` },
      { label: "Taken", value: `${d(s.takenBy.at)} by ${s.takenBy.name}` },
      { label: "Keep until", value: d(s.retainUntil), big: true },
    ],
  };
}

/** A "RELEASED" status sticker for a batch, applied over the quarantine banner after QC release. */
export function releasedLabel(lot: LotDoc, releasedBy: string | null, releasedAt: Date | null): LabelModel {
  return {
    kind: "LPN",
    code: lot.code,
    title: lot.qcStatus === "RELEASED" ? "RELEASED" : lot.qcStatus.replace("_", " "),
    subtitle: `${lot.itemCode} ${lot.itemName}`,
    fields: [
      { label: "AT batch", value: lot.code, big: true },
      { label: "Supplier batch", value: lot.supplierBatch ?? "-" },
      { label: "Released by", value: releasedBy ?? "-" },
      { label: "Released on", value: d(releasedAt) },
      { label: "Expiry", value: d(lot.expiryDate) },
    ],
    banner: lot.qcStatus === "RELEASED" ? { text: "QC RELEASED: OK TO USE", tone: "ok" } : { text: "NOT RELEASED: DO NOT USE", tone: "danger" },
  };
}

// ---------------------------------------------------------------- ZPL

const zplText = (s: string) => s.replace(/[\^~\\]/g, " ").replace(/[^\x20-\x7E]/g, "?");

/** ZPL for one label at 203 dpi, 4 × 6 in. */
export function toZpl(m: LabelModel): string {
  const out: string[] = ["^XA", "^CI28", "^PW812", "^LL1218", "^LH0,0"];
  let y = 40;
  out.push(`^FO40,${y}^A0N,56,56^FB732,2,0,L^FD${zplText(m.title)}^FS`);
  y += 130;
  if (m.subtitle) {
    out.push(`^FO40,${y}^A0N,34,34^FD${zplText(m.subtitle)}^FS`);
    y += 50;
  }
  out.push(`^FO40,${y}^GB732,3,3^FS`);
  y += 20;
  if (m.banner) {
    out.push(`^FO40,${y}^GB732,70,70^FS^FO40,${y + 16}^FR^A0N,44,44^FB732,1,0,C^FD${zplText(m.banner.text)}^FS`);
    y += 90;
  }
  for (const f of m.fields.slice(0, 9)) {
    const h = f.big ? 48 : 34;
    out.push(`^FO40,${y}^A0N,26,26^FD${zplText(f.label.toUpperCase())}^FS`);
    out.push(`^FO260,${y - 4}^A0N,${h},${h}^FB512,1,0,L^FD${zplText(f.value)}^FS`);
    y += h + 18;
  }
  if (m.dg) {
    const dg = [m.dg.group, m.dg.class ? `Class ${m.dg.class}` : "", m.dg.un ?? "", m.dg.pg ? `PG ${m.dg.pg}` : ""].filter(Boolean).join("  ");
    out.push(`^FO40,${y}^GB732,56,3^FS^FO56,${y + 14}^A0N,32,32^FD${zplText(`DG: ${dg}`)}^FS`);
    y += 72;
  }
  // Barcode block at the bottom: Code 128 plus a QR code for phone cameras.
  const by = Math.max(y + 10, 900);
  out.push(`^FO40,${by}^BY3,3,170^BCN,170,N,N,N^FD${zplText(m.code)}^FS`);
  out.push(`^FO40,${by + 182}^A0N,32,32^FD${zplText(m.code)}^FS`);
  out.push(`^FO620,${by - 10}^BQN,2,5^FDQA,${zplText(m.code)}^FS`);
  if (m.footer) out.push(`^FO40,1180^A0N,22,22^FD${zplText(m.footer)}^FS`);
  out.push("^XZ");
  return out.join("\n");
}
