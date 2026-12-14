"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { CheckCircle2, ScanLine, XCircle } from "lucide-react";
import { ApiError, api } from "@/lib/client";
import { beep } from "./feedback";

export interface ScanOutcome {
  ok: boolean;
  title: string;
  detail?: ReactNode;
  code?: string;
}

/**
 * A scan field for keyboard-wedge scanners: the scanner types the code and Enter. Posts to
 * `url` and shows a full-width green or red result with sound, so the operator sees at a glance
 * whether the QC gate let it through.
 */
export function ScanBox({
  url,
  field = "lpnCode",
  label,
  extra,
  placeholder = "Scan LPN",
  describe,
  refresh = true,
  qtyLabel,
}: {
  url: string;
  field?: string;
  label: string;
  extra?: Record<string, unknown>;
  placeholder?: string;
  /** Text shown on success, with {field} placeholders from the response. Warnings are added. */
  describe?: string;
  refresh?: boolean;
  qtyLabel?: string;
}) {
  const router = useRouter();
  const ref = useRef<HTMLInputElement>(null);
  const [code, setCode] = useState("");
  const [qty, setQty] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ScanOutcome | null>(null);
  useEffect(() => ref.current?.focus(), []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const value = code.trim().toUpperCase();
    if (!value) return;
    setBusy(true);
    try {
      const data = await api<Record<string, unknown>>(url, { json: { ...extra, [field]: value, ...(qtyLabel ? { qty: qty === "" ? null : Number(qty) } : {}) } });
      beep(true);
      const warnings = Array.isArray(data.warnings) ? (data.warnings as string[]) : [];
      const text = describe ? describe.replace(/\{(\w+)\}/g, (_, k) => String(data[k] ?? "")) : "";
      setResult({ ok: true, title: "Accepted", detail: [text, ...warnings].filter(Boolean).join(" "), code: value });
      if (refresh) router.refresh();
    } catch (err) {
      beep(false);
      const code = err instanceof ApiError ? err.code : undefined;
      setResult({ ok: false, title: code ? code.replace(/_/g, " ") : "Refused", detail: err instanceof Error ? err.message : String(err), code: value });
    }
    setCode("");
    setQty("");
    setBusy(false);
    ref.current?.focus();
  }

  return (
    <div className="space-y-3">
      <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
        <label className="block min-w-64 flex-1">
          <span className="caps mb-1 block">{label}</span>
          <div className="relative">
            <ScanLine size={18} className="absolute left-3 top-1/2 -translate-y-1/2 text-ink-400" />
            <input ref={ref} className="input mono pl-10 text-[16px]" value={code} onChange={(e) => setCode(e.target.value)} placeholder={placeholder} autoComplete="off" autoCapitalize="characters" disabled={busy} />
          </div>
        </label>
        {qtyLabel && (
          <label className="block w-44">
            <span className="caps mb-1 block">{qtyLabel}</span>
            <input className="input" type="number" step="any" min={0} value={qty} onChange={(e) => setQty(e.target.value)} />
          </label>
        )}
        <button className="btn btn-primary" disabled={busy || !code.trim()}>
          {busy ? "..." : "Enter"}
        </button>
      </form>
      {result && (
        <div className={`flash-in flex items-start gap-3 rounded-lg p-4 ${result.ok ? "scan-ok" : "scan-block"}`} role={result.ok ? "status" : "alert"}>
          {result.ok ? <CheckCircle2 size={28} /> : <XCircle size={28} />}
          <div>
            <div className="font-display text-[18px] font-extrabold">
              {result.title} <span className="mono text-[14px] font-semibold opacity-80">{result.code}</span>
            </div>
            {result.detail && <div className="text-[14px]">{result.detail}</div>}
          </div>
        </div>
      )}
    </div>
  );
}
