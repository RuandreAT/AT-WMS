"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { CheckCircle2, Plus, Printer, Trash2 } from "lucide-react";
import { api } from "@/lib/client";

interface PoLineOpt {
  lineNo: number;
  itemCode: string;
  itemName: string;
  uom: string;
  outstanding: number;
  ordered: number;
}
interface Opt {
  id: string;
  label: string;
}
interface Pallet {
  count: string;
  qtyEach: string;
  containerTypeId: string;
  unitsEach: string;
}
interface Line {
  include: boolean;
  poLineNo: number | null;
  itemId: string;
  supplierBatch: string;
  mfgDate: string;
  expiryDate: string;
  coaReceived: boolean;
  pallets: Pallet[];
}

const newPallet = (): Pallet => ({ count: "1", qtyEach: "", containerTypeId: "", unitsEach: "" });

export function ReceiveForm(props: {
  poId?: string;
  poNumber?: string;
  supplierName?: string;
  poLines?: PoLineOpt[];
  suppliers?: Opt[];
  items?: (Opt & { uom: string })[];
  reasons?: Opt[];
  docks: Opt[];
  containers: (Opt & { capacity: number; uom: string })[];
}) {
  const planned = !!props.poId;
  const [head, setHead] = useState({ deliveryNote: "", vehicleRef: "", containerNo: "", dockLocationId: props.docks[0]?.id ?? "", supplierId: "", unplannedReason: "", notes: "" });
  const [checks, setChecks] = useState({ deliveryNoteMatch: false, productMatch: false, supplierMatch: false });
  const [lines, setLines] = useState<Line[]>(() =>
    planned
      ? (props.poLines ?? []).map((l) => ({ include: l.outstanding > 0, poLineNo: l.lineNo, itemId: "", supplierBatch: "", mfgDate: "", expiryDate: "", coaReceived: false, pallets: [newPallet()] }))
      : [{ include: true, poLineNo: null, itemId: "", supplierBatch: "", mfgDate: "", expiryDate: "", coaReceived: false, pallets: [newPallet()] }],
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ receipt: { _id: string; code: string }; lpnCodes: string[]; lotCodes: string[]; warnings: string[] } | null>(null);

  const setLine = (i: number, patch: Partial<Line>) => setLines((s) => s.map((l, k) => (k === i ? { ...l, ...patch } : l)));
  const setPallet = (i: number, p: number, patch: Partial<Pallet>) =>
    setLines((s) => s.map((l, k) => (k === i ? { ...l, pallets: l.pallets.map((x, j) => (j === p ? { ...x, ...patch } : x)) } : l)));
  const total = (l: Line) => l.pallets.reduce((a, p) => a + (Number(p.count) || 0) * (Number(p.qtyEach) || 0), 0);
  const allChecks = checks.deliveryNoteMatch && checks.productMatch && checks.supplierMatch;
  const lpnTotal = useMemo(() => lines.filter((l) => l.include).reduce((a, l) => a + l.pallets.reduce((b, p) => b + (Number(p.count) || 0), 0), 0), [lines]);

  if (result) {
    return (
      <div className="space-y-4">
        <div className="flex items-start gap-3 rounded-lg bg-brand-50 p-4">
          <CheckCircle2 className="mt-0.5 text-brand" />
          <div>
            <div className="font-display text-[16px] font-bold text-ink-900">Received on {result.receipt.code}</div>
            <div className="text-[13px] text-ink-800">
              {result.lpnCodes.length} LPN{result.lpnCodes.length === 1 ? "" : "s"} in {result.lotCodes.length} batch{result.lotCodes.length === 1 ? "" : "es"}, all in QUARANTINE until QC releases them. Put-away tasks are on the task list.
            </div>
          </div>
        </div>
        {result.warnings.length > 0 && (
          <ul className="rounded-lg bg-[#fdf1dc] p-3 text-[13px] text-[#8a5800]">
            {result.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        )}
        <div className="flex flex-wrap gap-2">
          <a className="btn btn-primary" href={`/print/labels?receipt=${result.receipt._id}`} target="_blank" rel="noreferrer">
            <Printer size={15} /> Print LPN labels
          </a>
          <a className="btn btn-ghost" href={`/print/labels?receiptBags=${result.receipt._id}`} target="_blank" rel="noreferrer">
            <Printer size={15} /> Bag labels
          </a>
          <a className="btn btn-ghost" href={`/api/labels/zpl?receipt=${result.receipt._id}`}>
            ZPL for Zebra
          </a>
          <Link className="btn btn-ghost" href={`/receiving/${result.receipt._id}`}>
            Goods receipt
          </Link>
          <Link className="btn btn-ghost" href="/quality">
            QC queue
          </Link>
          <button className="btn btn-ghost" onClick={() => window.location.reload()}>
            Receive more
          </button>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {result.lpnCodes.map((c) => (
            <Link key={c} href={`/inventory/lpns/${c}`} className="pill pill-warn mono">
              {c}
            </Link>
          ))}
        </div>
      </div>
    );
  }

  return (
    <form
      className="space-y-5"
      onSubmit={async (e) => {
        e.preventDefault();
        setError(null);
        setBusy(true);
        try {
          const body = {
            poId: props.poId ?? null,
            supplierId: planned ? null : head.supplierId,
            unplannedReason: planned ? null : head.unplannedReason,
            deliveryNote: head.deliveryNote,
            vehicleRef: head.vehicleRef || null,
            containerNo: head.containerNo || null,
            dockLocationId: head.dockLocationId || null,
            notes: head.notes || null,
            checks,
            lines: lines
              .filter((l) => l.include)
              .map((l) => ({
                poLineNo: l.poLineNo,
                itemId: planned ? null : l.itemId,
                supplierBatch: l.supplierBatch,
                mfgDate: l.mfgDate || null,
                expiryDate: l.expiryDate || null,
                coaReceived: l.coaReceived,
                pallets: l.pallets.map((p) => ({ count: Number(p.count), qtyEach: Number(p.qtyEach), containerTypeId: p.containerTypeId || null, unitsEach: p.unitsEach ? Number(p.unitsEach) : null })),
              })),
          };
          setResult(await api("/api/receipts", { json: body }));
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not receive");
        }
        setBusy(false);
      }}
    >
      <section>
        <h3 className="caps mb-2">1. Delivery and identification</h3>
        <div className="grid gap-3 sm:grid-cols-4">
          {!planned && (
            <>
              <label className="block sm:col-span-2">
                <span className="caps mb-1 block">Supplier *</span>
                <select className="input" required value={head.supplierId} onChange={(e) => setHead({ ...head, supplierId: e.target.value })}>
                  <option value="">Choose...</option>
                  {props.suppliers?.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block sm:col-span-2">
                <span className="caps mb-1 block">Reason (no PO) *</span>
                <select className="input" required value={head.unplannedReason} onChange={(e) => setHead({ ...head, unplannedReason: e.target.value })}>
                  <option value="">Choose...</option>
                  {props.reasons?.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.label}
                    </option>
                  ))}
                </select>
              </label>
            </>
          )}
          <label className="block">
            <span className="caps mb-1 block">Delivery note no. *</span>
            <input className="input mono" required value={head.deliveryNote} onChange={(e) => setHead({ ...head, deliveryNote: e.target.value })} />
          </label>
          <label className="block">
            <span className="caps mb-1 block">Vehicle / truck</span>
            <input className="input" value={head.vehicleRef} onChange={(e) => setHead({ ...head, vehicleRef: e.target.value })} />
          </label>
          <label className="block">
            <span className="caps mb-1 block">Container no.</span>
            <input className="input mono" value={head.containerNo} onChange={(e) => setHead({ ...head, containerNo: e.target.value.toUpperCase() })} />
          </label>
          <label className="block">
            <span className="caps mb-1 block">Receiving dock</span>
            <select className="input" value={head.dockLocationId} onChange={(e) => setHead({ ...head, dockLocationId: e.target.value })}>
              {props.docks.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="mt-3 flex flex-wrap gap-x-6 gap-y-2 rounded-lg bg-ink-50 p-3">
          {(
            [
              ["deliveryNoteMatch", "Delivery note matches the PO"],
              ["productMatch", "Product name matches"],
              ["supplierMatch", "Supplier name matches"],
            ] as const
          ).map(([k, label]) => (
            <label key={k} className="flex items-center gap-2 text-[13px] font-semibold">
              <input type="checkbox" className="check" checked={checks[k]} onChange={(e) => setChecks({ ...checks, [k]: e.target.checked })} />
              {label}
            </label>
          ))}
          {!allChecks && <span className="text-[12px] text-[#8a5800]">Untick anything that does not match: QC sees it on the inspection.</span>}
        </div>
      </section>

      <section>
        <h3 className="caps mb-2">2. Lines, batches and pallets</h3>
        <datalist id="rcv-items">
          {props.items?.map((i) => (
            <option key={i.id} value={i.label} />
          ))}
        </datalist>
        <div className="space-y-3">
          {lines.map((l, i) => {
            const pl = props.poLines?.find((x) => x.lineNo === l.poLineNo);
            const item = props.items?.find((x) => x.label === l.itemId || x.id === l.itemId);
            const uom = pl?.uom ?? item?.uom ?? "";
            const t = total(l);
            return (
              <div key={i} className={`rounded-lg border p-3 ${l.include ? "border-ink-200 bg-white" : "border-ink-100 bg-ink-50 opacity-70"}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  {planned ? (
                    <label className="flex items-center gap-2">
                      <input type="checkbox" className="check" checked={l.include} onChange={(e) => setLine(i, { include: e.target.checked })} />
                      <span className="font-semibold text-ink-900">
                        {pl?.lineNo}. {pl?.itemName} <span className="mono text-[12px] text-ink-600">{pl?.itemCode}</span>
                      </span>
                    </label>
                  ) : (
                    <input
                      className="input max-w-md"
                      list="rcv-items"
                      placeholder="Item code or name"
                      value={item ? item.label : l.itemId}
                      onChange={(e) => {
                        const match = props.items?.find((x) => x.label === e.target.value);
                        setLine(i, { itemId: match ? match.id : e.target.value });
                      }}
                    />
                  )}
                  {pl && (
                    <span className="text-[12px] text-ink-600">
                      Outstanding <b>{pl.outstanding.toLocaleString("en-AU")} {pl.uom}</b> of {pl.ordered.toLocaleString("en-AU")}
                    </span>
                  )}
                  {!planned && lines.length > 1 && (
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setLines((s) => s.filter((_, k) => k !== i))}>
                      <Trash2 size={14} /> Remove
                    </button>
                  )}
                </div>
                {l.include && (
                  <>
                    <div className="mt-3 grid gap-3 sm:grid-cols-4">
                      <label className="block">
                        <span className="caps mb-1 block">Supplier batch *</span>
                        <input className="input mono" required value={l.supplierBatch} onChange={(e) => setLine(i, { supplierBatch: e.target.value })} />
                      </label>
                      <label className="block">
                        <span className="caps mb-1 block">Manufacture date</span>
                        <input className="input" type="date" value={l.mfgDate} onChange={(e) => setLine(i, { mfgDate: e.target.value })} />
                      </label>
                      <label className="block">
                        <span className="caps mb-1 block">Expiry date</span>
                        <input className="input" type="date" value={l.expiryDate} onChange={(e) => setLine(i, { expiryDate: e.target.value })} />
                        <span className="mt-0.5 block text-[11px] text-ink-600">Blank: from the item&apos;s shelf life</span>
                      </label>
                      <label className="flex items-center gap-2 pt-5 text-[13px] font-semibold">
                        <input type="checkbox" className="check" checked={l.coaReceived} onChange={(e) => setLine(i, { coaReceived: e.target.checked })} />
                        COA received
                      </label>
                    </div>
                    <div className="mt-3 space-y-2">
                      {l.pallets.map((p, j) => (
                        <div key={j} className="flex flex-wrap items-end gap-2">
                          <label className="block w-24">
                            <span className="caps mb-1 block">LPNs</span>
                            <input className="input" type="number" min={1} max={500} value={p.count} onChange={(e) => setPallet(i, j, { count: e.target.value })} />
                          </label>
                          <span className="pb-2 text-ink-600">×</span>
                          <label className="block w-32">
                            <span className="caps mb-1 block">Qty each ({uom})</span>
                            <input className="input" type="number" step="any" min={0} required value={p.qtyEach} onChange={(e) => setPallet(i, j, { qtyEach: e.target.value })} />
                          </label>
                          <label className="block w-48">
                            <span className="caps mb-1 block">Packaging</span>
                            <select
                              className="input"
                              value={p.containerTypeId}
                              onChange={(e) => {
                                const ct = props.containers.find((x) => x.id === e.target.value);
                                setPallet(i, j, { containerTypeId: e.target.value, ...(ct && ct.uom === uom && !p.qtyEach ? { qtyEach: String(ct.capacity) } : {}) });
                              }}
                            >
                              <option value="">-</option>
                              {props.containers.map((ct) => (
                                <option key={ct.id} value={ct.id}>
                                  {ct.label}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label className="block w-28">
                            <span className="caps mb-1 block">Units each</span>
                            <input className="input" type="number" min={0} placeholder="e.g. 40 bags" value={p.unitsEach} onChange={(e) => setPallet(i, j, { unitsEach: e.target.value })} />
                          </label>
                          {l.pallets.length > 1 && (
                            <button type="button" className="btn btn-ghost btn-icon btn-sm mb-1" aria-label="Remove" onClick={() => setLine(i, { pallets: l.pallets.filter((_, k) => k !== j) })}>
                              <Trash2 size={14} />
                            </button>
                          )}
                        </div>
                      ))}
                      <div className="flex flex-wrap items-center gap-3">
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setLine(i, { pallets: [...l.pallets, newPallet()] })}>
                          <Plus size={14} /> Different pallet size
                        </button>
                        <span className={`text-[13px] font-semibold ${pl && t > pl.outstanding ? "text-[#8a5800]" : "text-ink-800"}`}>
                          Total {t.toLocaleString("en-AU")} {uom}
                          {pl && t > pl.outstanding ? " (more than outstanding)" : ""}
                        </span>
                      </div>
                    </div>
                  </>
                )}
              </div>
            );
          })}
        </div>
        {!planned && (
          <button
            type="button"
            className="btn btn-ghost btn-sm mt-2"
            onClick={() => setLines((s) => [...s, { include: true, poLineNo: null, itemId: "", supplierBatch: "", mfgDate: "", expiryDate: "", coaReceived: false, pallets: [newPallet()] }])}
          >
            <Plus size={14} /> Add item
          </button>
        )}
      </section>

      {error && (
        <p role="alert" className="rounded-md bg-[#f7e1de] px-3 py-2 text-[13px] font-semibold text-danger">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button className="btn btn-primary" disabled={busy || !lpnTotal}>
          {busy ? "Receiving..." : `Receive and create ${lpnTotal} LPN${lpnTotal === 1 ? "" : "s"}`}
        </button>
        <span className="text-[12px] text-ink-600">Everything received goes into QUARANTINE. Nothing can be picked until QC releases it.</span>
      </div>
    </form>
  );
}
