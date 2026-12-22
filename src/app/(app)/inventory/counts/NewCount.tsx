"use client";

import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { Modal } from "@/components/forms";
import { api, ApiError } from "@/lib/client";

export interface CountLocation {
  code: string;
  name: string;
  zone: string;
  lpns: number;
}

/**
 * New cycle count: pick a zone from the dropdown, then tick the locations to count (or all of
 * them). Locations holding stock are marked, so a counter can skip empty bins on purpose.
 */
export function NewCount({ locations }: { locations: CountLocation[] }) {
  const router = useRouter();
  const zones = useMemo(() => [...new Set(locations.map((l) => l.zone))].sort(), [locations]);
  const [open, setOpen] = useState(false);
  const [zone, setZone] = useState("");
  const [filter, setFilter] = useState("");
  const [stockedOnly, setStockedOnly] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [blind, setBlind] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const shown = useMemo(() => {
    const q = filter.trim().toUpperCase();
    return locations.filter((l) => (!zone || l.zone === zone) && (!stockedOnly || l.lpns > 0) && (!q || l.code.includes(q) || l.name.toUpperCase().includes(q)));
  }, [locations, zone, filter, stockedOnly]);
  const allShownSelected = shown.length > 0 && shown.every((l) => selected.has(l.code));

  const toggle = (code: string) =>
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(code)) next.delete(code);
      else next.add(code);
      return next;
    });
  const toggleAllShown = () =>
    setSelected((s) => {
      const next = new Set(s);
      for (const l of shown) {
        if (allShownSelected) next.delete(l.code);
        else next.add(l.code);
      }
      return next;
    });

  const close = () => {
    setOpen(false);
    setError(null);
  };

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ _id: string }>("/api/counts", { json: { locationCodes: [...selected], blind } });
      setOpen(false);
      setSelected(new Set());
      router.push(`/inventory/counts/${res._id}`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not create the count");
    }
    setBusy(false);
  };

  return (
    <>
      <button type="button" className="btn btn-primary" onClick={() => setOpen(true)}>
        New count
      </button>
      {open && (
        <Modal title="New cycle count" onClose={close} wide>
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              void create();
            }}
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="caps mb-1 block">Zone</span>
                <select className="input" value={zone} onChange={(e) => setZone(e.target.value)}>
                  <option value="">All zones ({locations.length} locations)</option>
                  {zones.map((z) => (
                    <option key={z} value={z}>
                      {z} ({locations.filter((l) => l.zone === z).length})
                    </option>
                  ))}
                </select>
              </label>
              <label className="block">
                <span className="caps mb-1 block">Find a location</span>
                <input className="input" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="e.g. RM-A-01" autoComplete="off" />
              </label>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-[13px]">
              <label className="flex items-center gap-1.5">
                <input type="checkbox" className="check" checked={allShownSelected} onChange={toggleAllShown} disabled={!shown.length} />
                <span className="font-semibold">Select all {shown.length} shown</span>
              </label>
              <label className="flex items-center gap-1.5">
                <input type="checkbox" className="check" checked={stockedOnly} onChange={(e) => setStockedOnly(e.target.checked)} />
                Only locations with stock
              </label>
            </div>
            <div className="max-h-72 overflow-y-auto rounded-lg border border-ink-200">
              {shown.length ? (
                <ul className="grid gap-x-4 p-2 sm:grid-cols-2 md:grid-cols-3">
                  {shown.map((l) => (
                    <li key={l.code}>
                      <label className="flex items-center gap-1.5 rounded px-1 py-1 text-[13px] hover:bg-ink-50" title={l.name}>
                        <input type="checkbox" className="check" checked={selected.has(l.code)} onChange={() => toggle(l.code)} />
                        <span className="mono">{l.code}</span>
                        {l.lpns > 0 && <span className="text-[11px] text-ink-600">{l.lpns === 1 ? "1 LPN" : `${l.lpns} LPNs`}</span>}
                      </label>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="px-3 py-6 text-center text-[13px] text-ink-600">No locations match</p>
              )}
            </div>
            <label className="flex items-center gap-2 text-[13px]">
              <input type="checkbox" className="check" checked={blind} onChange={(e) => setBlind(e.target.checked)} />
              <span className="font-semibold text-ink-800">Blind count (hide expected quantities)</span>
            </label>
            {error && (
              <p role="alert" className="rounded-md bg-[#f7e1de] px-3 py-2 text-[13px] font-semibold text-danger">
                {error}
              </p>
            )}
            <div className="flex items-center justify-between gap-2 pt-1">
              <span className="text-[13px] text-ink-600">{selected.size ? `${selected.size} selected` : "Choose locations to count"}</span>
              <div className="flex gap-2">
                <button type="button" className="btn btn-ghost" onClick={close}>
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary" disabled={busy || !selected.size}>
                  {busy ? "Working..." : "Create"}
                </button>
              </div>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}
