/**
 * The universal scan: works out what a barcode is (LPN, batch, location, PO, sample, task)
 * and returns a summary with the QC verdict, so any screen can react to any scan.
 */
import { col } from "@/db/collections";
import type { LotDoc, LpnDoc, QcStatus } from "@/db/types";
import { parseBagCode } from "./bags";
import { evaluateGate } from "./qc-gate";
import type { Ctx } from "./context";

export type ScanKind = "LPN" | "LOT" | "LOCATION" | "PO" | "SAMPLE" | "TASK" | "UNKNOWN";

export interface ScanResult {
  kind: ScanKind;
  code: string;
  id?: string;
  title?: string;
  /** Big status for the scanner: green when usable, amber when waiting on QC, red otherwise. */
  verdict?: "USABLE" | "WAIT" | "BLOCKED" | "INFO";
  qcStatus?: QcStatus;
  blockCode?: string;
  message?: string;
  lpn?: Pick<LpnDoc, "code" | "itemCode" | "itemName" | "lotCode" | "qty" | "uom" | "locationCode" | "status" | "qcStatus" | "holdCount" | "units" | "containerCode" | "allocatedQty">;
  lot?: Pick<LotDoc, "code" | "itemCode" | "itemName" | "qcStatus" | "supplierBatch" | "supplierName" | "holdCount"> & { expiryDate?: string | null; retestDate?: string | null };
  location?: { code: string; name: string; type: string; lpns: number; blocked: boolean; holdCount: number };
  po?: { poNumber: string; supplierName: string; status: string };
}

const verdictFor = (qc: QcStatus, holds: number): ScanResult["verdict"] =>
  holds > 0 ? "BLOCKED" : qc === "RELEASED" ? "USABLE" : qc === "QUARANTINE" ? "WAIT" : "BLOCKED";

export async function resolveScan(ctx: Ctx, raw: string): Promise<ScanResult> {
  const code = raw.trim().toUpperCase().replace(/^\]C1/, "");
  const c = col(ctx.db);
  const siteId = ctx.site._id;
  if (!code) return { kind: "UNKNOWN", code };

  const bag = parseBagCode(code);
  const lpn = await c.lpns.findOne({ code: bag.lpnCode, siteId });
  if (lpn && bag.bag != null && lpn.bagsUsed?.includes(bag.bag)) {
    return { kind: "LPN", code, id: lpn._id.toHexString(), title: `${lpn.itemName} · bag ${bag.bag}`, verdict: "INFO", qcStatus: lpn.qcStatus, message: `Bag ${bag.bag} of ${lpn.code} is already in a tank` };
  }
  if (lpn) {
    const lot = await c.lots.findOne({ _id: lpn.lotId });
    const [location, holdsActive] = await Promise.all([
      c.locations.findOne({ _id: lpn.locationId }),
      c.holds.countDocuments({ status: "ACTIVE", $or: [{ targetId: lpn._id }, { targetId: lpn.lotId }, { targetId: lpn.locationId }] }),
    ]);
    const gate = lot && location ? evaluateGate({ lpn, lot, location }, { action: "PICK", siteId }) : null;
    const terminal = ["CONSUMED", "SHIPPED", "EMPTY", "VOID"].includes(lpn.status);
    return {
      kind: "LPN",
      code,
      id: lpn._id.toHexString(),
      title: bag.bag != null ? `${lpn.itemName} · bag ${bag.bag}` : lpn.itemName,
      verdict: terminal ? "INFO" : gate?.ok ? "USABLE" : lpn.qcStatus === "QUARANTINE" && !holdsActive ? "WAIT" : "BLOCKED",
      qcStatus: lpn.qcStatus,
      blockCode: gate && !gate.ok ? gate.code : undefined,
      message: terminal ? `This LPN is ${lpn.status.toLowerCase()}` : gate && !gate.ok ? gate.message : "Released: OK to use",
      lpn: {
        code: lpn.code,
        itemCode: lpn.itemCode,
        itemName: lpn.itemName,
        lotCode: lpn.lotCode,
        qty: lpn.qty,
        uom: lpn.uom,
        locationCode: lpn.locationCode,
        status: lpn.status,
        qcStatus: lpn.qcStatus,
        holdCount: lpn.holdCount,
        units: lpn.units ?? null,
        containerCode: lpn.containerCode ?? null,
        allocatedQty: lpn.allocatedQty,
      },
      lot: lot
        ? {
            code: lot.code,
            itemCode: lot.itemCode,
            itemName: lot.itemName,
            qcStatus: lot.qcStatus,
            supplierBatch: lot.supplierBatch ?? null,
            supplierName: lot.supplierName ?? null,
            holdCount: lot.holdCount,
            expiryDate: lot.expiryDate?.toISOString() ?? null,
            retestDate: lot.retestDate?.toISOString() ?? null,
          }
        : undefined,
    };
  }

  const lot = await c.lots.findOne({ code, siteId });
  if (lot) {
    return {
      kind: "LOT",
      code,
      id: lot._id.toHexString(),
      title: lot.itemName,
      verdict: verdictFor(lot.qcStatus, lot.holdCount),
      qcStatus: lot.qcStatus,
      message: lot.holdCount > 0 ? "Batch has an active hold" : `Batch is ${lot.qcStatus.replace("_", " ").toLowerCase()}`,
      lot: {
        code: lot.code,
        itemCode: lot.itemCode,
        itemName: lot.itemName,
        qcStatus: lot.qcStatus,
        supplierBatch: lot.supplierBatch ?? null,
        supplierName: lot.supplierName ?? null,
        holdCount: lot.holdCount,
        expiryDate: lot.expiryDate?.toISOString() ?? null,
        retestDate: lot.retestDate?.toISOString() ?? null,
      },
    };
  }

  const loc = await c.locations.findOne({ code, siteId });
  if (loc) {
    const n = await c.lpns.countDocuments({ locationId: loc._id, status: { $in: ["RECEIVED", "STORED", "STAGED"] } });
    return {
      kind: "LOCATION",
      code,
      id: loc._id.toHexString(),
      title: loc.name,
      verdict: loc.blocked || loc.holdCount > 0 ? "BLOCKED" : "INFO",
      message: loc.blocked ? "Location is blocked" : loc.holdCount > 0 ? "Location is on hold" : `${n} LPN${n === 1 ? "" : "s"} here`,
      location: { code: loc.code, name: loc.name, type: loc.type, lpns: n, blocked: loc.blocked, holdCount: loc.holdCount },
    };
  }

  const po = await c.purchaseOrders.findOne({ poNumber: code, siteId });
  if (po) return { kind: "PO", code, id: po._id.toHexString(), title: po.supplierName, verdict: "INFO", message: po.status, po: { poNumber: po.poNumber, supplierName: po.supplierName, status: po.status } };

  const sample = await c.samples.findOne({ code, siteId });
  if (sample) return { kind: "SAMPLE", code, id: sample._id.toHexString(), title: sample.itemName, verdict: "INFO", message: `Batch ${sample.lotCode}, keep until ${sample.retainUntil.toISOString().slice(0, 10)}` };

  const task = await c.tasks.findOne({ code, siteId });
  if (task) return { kind: "TASK", code, id: task._id.toHexString(), title: `${task.type} ${task.itemName}`, verdict: "INFO", message: task.status };

  return { kind: "UNKNOWN", code, verdict: "BLOCKED", message: `Nothing at this site matches ${code}` };
}
