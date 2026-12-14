"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { api } from "@/lib/client";
import { ScanInput } from "../ScanInput";
import { Screen } from "../Shell";
import { useFeedback } from "../useFeedback";

export interface MoView {
  id: string;
  code: string;
  status: string;
  productName: string;
  tankCode: string;
  stagingCode: string;
  bulkLotCode: string | null;
  lines: { seq: number; itemCode: string; itemName: string; requiredQty: number; consumedQty: number; uom: string; tolerancePct: number }[];
}

/** Add to tank: every LPN scanned goes through the QC gate again before it can be consumed. */
export function ConsumeFlow({ orders }: { orders: MoView[] }) {
  const router = useRouter();
  const fb = useFeedback();
  const [moId, setMoId] = useState<string | null>(orders.length === 1 ? orders[0].id : null);
  const [qty, setQty] = useState("");
  const [busy, setBusy] = useState(false);
  const mo = orders.find((o) => o.id === moId) ?? null;

  async function scan(code: string) {
    if (!mo) return;
    setBusy(true);
    try {
      const r = await api<{ lpnCode: string; bag: number | null; qty: number; uom: string; bulkLotCode: string; lineConsumed: number; lineRequired: number; warnings: string[] }>(`/api/production/${mo.id}/consume`, {
        json: { lpnCode: code, qty: qty === "" ? null : Number(qty) },
      });
      fb.ok(`ADDED TO ${mo.tankCode}`, `${r.bag != null ? `Bag ${r.bag}: ` : ""}${r.qty} ${r.uom} from ${r.lpnCode} into batch ${r.bulkLotCode}.`, `Line total ${r.lineConsumed} of ${r.lineRequired} ${r.uom}.`, ...r.warnings);
      setQty("");
      router.refresh();
    } catch (e) {
      fb.fail(e, "DO NOT ADD");
    }
    setBusy(false);
  }

  if (!mo) {
    return (
      <Screen title="Add to tank" step={orders.length ? "Choose the production order" : undefined} shown={fb.shown}>
        {orders.length === 0 && <div className="card p-6 text-center text-ink-600">No released production orders. Release one on the desktop first.</div>}
        <ul className="space-y-2">
          {orders.map((o) => (
            <li key={o.id}>
              <button className="card w-full p-3 text-left active:scale-[0.99]" onClick={() => setMoId(o.id)}>
                <div className="mono text-[13px] text-ink-600">
                  {o.code} · {o.status.replace(/_/g, " ")}
                </div>
                <div className="font-display text-[17px] font-extrabold text-ink-900">{o.productName}</div>
                <div className="text-[14px]">
                  Tank <span className="mono font-bold">{o.tankCode}</span>
                </div>
              </button>
            </li>
          ))}
        </ul>
      </Screen>
    );
  }

  return (
    <Screen title={`${mo.tankCode}: ${mo.productName}`} step={`${mo.code}. Scan each LPN as it goes into the tank.`} shown={fb.shown}>
      <div className="card divide-y divide-ink-100 p-0">
        {mo.lines.map((l) => {
          const pct = l.requiredQty ? Math.min(100, (l.consumedQty / l.requiredQty) * 100) : 0;
          const done = l.consumedQty >= l.requiredQty * (1 - l.tolerancePct / 100);
          return (
            <div key={l.seq} className="p-3">
              <div className="flex justify-between gap-2 text-[14px]">
                <span className="font-semibold text-ink-900">
                  {l.seq}. {l.itemName}
                </span>
                <span className={`mono ${done ? "text-brand" : "text-ink-600"}`}>
                  {l.consumedQty}/{l.requiredQty} {l.uom}
                </span>
              </div>
              <div className="mt-1 h-2 overflow-hidden rounded bg-ink-100">
                <div className={`h-full ${done ? "bg-brand" : "bg-lime"}`} style={{ width: `${pct}%` }} />
              </div>
            </div>
          );
        })}
      </div>
      <label className="block">
        <span className="caps mb-1 block">Qty added</span>
        <input className="input h-12 text-[18px]" type="number" inputMode="decimal" step="any" min={0} value={qty} onChange={(e) => setQty(e.target.value)} />
        <span className="mt-1 block text-[12px] text-ink-600">Scan a bag label with this blank: one bag is added per scan. Scanning a pallet label needs the quantity.</span>
      </label>
      <ScanInput onScan={scan} busy={busy} placeholder="Scan bag or LPN" />
      {orders.length > 1 && (
        <button className="btn btn-ghost w-full justify-center" onClick={() => (fb.clear(), setMoId(null))}>
          Other orders
        </button>
      )}
    </Screen>
  );
}
