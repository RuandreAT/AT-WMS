"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { api, ApiError } from "@/lib/client";

export type FieldSpec =
  | { name: string; label: string; type: "text" | "password" | "date" | "textarea" | "email"; required?: boolean; placeholder?: string; help?: string; defaultValue?: string; maxLength?: number; upper?: boolean }
  | { name: string; label: string; type: "number"; required?: boolean; placeholder?: string; help?: string; defaultValue?: number | string; step?: string; min?: number }
  | { name: string; label: string; type: "select"; required?: boolean; options: { value: string; label: string }[]; help?: string; defaultValue?: string }
  | { name: string; label: string; type: "checkbox"; help?: string; defaultValue?: boolean }
  | { name: string; label: string; type: "multi"; options: { value: string; label: string }[]; help?: string; defaultValue?: string[] }
  | { name: string; type: "hidden"; value: unknown };

type Values = Record<string, unknown>;

function initial(fields: FieldSpec[]): Values {
  const v: Values = {};
  for (const f of fields) {
    if (f.type === "hidden") v[f.name] = f.value;
    else if (f.type === "checkbox") v[f.name] = f.defaultValue ?? false;
    else if (f.type === "multi") v[f.name] = f.defaultValue ?? [];
    else v[f.name] = f.defaultValue ?? "";
  }
  return v;
}

/** Turns form values into the JSON body: numbers become numbers, empty strings null. */
function toBody(fields: FieldSpec[], values: Values): Values {
  const out: Values = {};
  for (const f of fields) {
    const v = values[f.name];
    if (f.type === "number") out[f.name] = v === "" || v === null || v === undefined ? null : Number(v);
    else if (f.type === "text" || f.type === "textarea" || f.type === "date" || f.type === "email" || f.type === "select") out[f.name] = v === "" ? null : v;
    else out[f.name] = v;
  }
  return out;
}

export function Fields({ fields, values, set }: { fields: FieldSpec[]; values: Values; set: (name: string, v: unknown) => void }) {
  return (
    <>
      {fields.map((f) => {
        if (f.type === "hidden") return null;
        if (f.type === "checkbox")
          return (
            <label key={f.name} className="flex items-start gap-2 py-1">
              <input type="checkbox" className="check mt-0.5" checked={!!values[f.name]} onChange={(e) => set(f.name, e.target.checked)} />
              <span>
                <span className="text-[13px] font-semibold text-ink-800">{f.label}</span>
                {f.help && <span className="block text-[12px] text-ink-600">{f.help}</span>}
              </span>
            </label>
          );
        if (f.type === "multi") {
          const sel = (values[f.name] as string[]) ?? [];
          return (
            <fieldset key={f.name}>
              <legend className="caps mb-1">{f.label}</legend>
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                {f.options.map((o) => (
                  <label key={o.value} className="flex items-center gap-1.5 text-[13px]">
                    <input
                      type="checkbox"
                      className="check"
                      checked={sel.includes(o.value)}
                      onChange={(e) => set(f.name, e.target.checked ? [...sel, o.value] : sel.filter((s) => s !== o.value))}
                    />
                    {o.label}
                  </label>
                ))}
              </div>
              {f.help && <p className="mt-1 text-[12px] text-ink-600">{f.help}</p>}
            </fieldset>
          );
        }
        return (
          <label key={f.name} className="block">
            <span className="caps mb-1 block">
              {f.label}
              {"required" in f && f.required && <span className="text-danger"> *</span>}
            </span>
            {f.type === "select" ? (
              <select className="input" value={String(values[f.name] ?? "")} onChange={(e) => set(f.name, e.target.value)} required={f.required}>
                {!f.required && <option value="">-</option>}
                {f.required && !values[f.name] && <option value="">Choose...</option>}
                {f.options.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            ) : f.type === "textarea" ? (
              <textarea className="input" rows={3} value={String(values[f.name] ?? "")} onChange={(e) => set(f.name, e.target.value)} required={f.required} maxLength={f.maxLength} placeholder={f.placeholder} />
            ) : (
              <input
                className="input"
                type={f.type}
                step={f.type === "number" ? (f.step ?? "any") : undefined}
                min={f.type === "number" ? f.min : undefined}
                value={String(values[f.name] ?? "")}
                onChange={(e) => set(f.name, f.type !== "number" && "upper" in f && f.upper ? e.target.value.toUpperCase() : e.target.value)}
                required={f.required}
                placeholder={"placeholder" in f ? f.placeholder : undefined}
                maxLength={"maxLength" in f ? f.maxLength : undefined}
                autoComplete={f.type === "password" ? "current-password" : "off"}
              />
            )}
            {f.help && <span className="mt-1 block text-[12px] text-ink-600">{f.help}</span>}
          </label>
        );
      })}
    </>
  );
}

export function Modal({ title, onClose, children, wide }: { title: ReactNode; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  // Callers pass a new onClose on every render; keep the latest without re-running the effects.
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  }, [onClose]);
  // Focus the first field once, when the dialog opens. Running this on every render pulled the
  // cursor out of whatever box the user was typing in.
  useEffect(() => {
    const first = body.current?.querySelector<HTMLElement>("input:not([type=hidden]):not([disabled]),select:not([disabled]),textarea:not([disabled]),button:not([disabled])");
    (first ?? ref.current?.querySelector<HTMLElement>("button"))?.focus();
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close.current();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-ink-900/40 px-3 py-10" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={ref} role="dialog" aria-modal="true" className={`rise-in w-full ${wide ? "max-w-3xl" : "max-w-lg"} rounded-xl bg-white shadow-modal`}>
        <div className="flex items-center justify-between border-b border-ink-100 px-5 py-3">
          <h2 className="font-display text-[15px] font-bold text-ink-900">{title}</h2>
          <button type="button" className="btn btn-ghost btn-icon btn-sm" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>
        <div ref={body} className="px-5 py-4">
          {children}
        </div>
      </div>
    </div>
  );
}

export interface ActionProps {
  url: string;
  method?: "POST" | "PATCH" | "PUT" | "DELETE";
  label: ReactNode;
  title?: string;
  /** Static body, merged with the form values. */
  body?: Values;
  fields?: FieldSpec[];
  confirm?: string;
  intro?: ReactNode;
  submitLabel?: string;
  className?: string;
  /** Go here afterwards. `{key}` is replaced from the JSON answer, e.g. /orders/{id}. */
  redirect?: string;
  /** Show this message after success (`{key}` placeholders allowed). */
  success?: string;
  /** With `success`: a link offered next to Close, e.g. a document to print (`{key}` placeholders allowed). */
  successLink?: { label: string; href: string };
  danger?: boolean;
  wide?: boolean;
  disabled?: boolean;
}

const fill = (tpl: string, data: unknown) => tpl.replace(/\{(\w+)\}/g, (_, k) => String((data as Record<string, unknown>)?.[k] ?? ""));

/** A button that calls the API, optionally after a confirmation or a small form. */
export function Action({ url, method = "POST", label, title, body, fields, confirm, intro, submitLabel, className = "btn btn-ghost", redirect, success, successLink, danger, wide, disabled }: ActionProps) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState<Values>(() => initial(fields ?? []));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [doneLink, setDoneLink] = useState<string | null>(null);
  const needsDialog = !!fields?.length || !!confirm || !!intro;

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api(url, { method, json: { ...(body ?? {}), ...toBody(fields ?? [], values) } });
      if (success) {
        setDone(fill(success, res));
        setDoneLink(successLink ? fill(successLink.href, res) : null);
      } else setOpen(false);
      if (redirect) router.push(fill(redirect, res));
      else router.refresh();
      setValues(initial(fields ?? []));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not complete this");
    }
    setBusy(false);
  };

  return (
    <>
      <button
        type="button"
        className={className}
        disabled={disabled || busy}
        onClick={() => {
          setDone(null);
          setError(null);
          if (needsDialog) setOpen(true);
          else void run();
        }}
      >
        {busy && !needsDialog ? "Working..." : label}
      </button>
      {!needsDialog && error && (
        <span role="alert" className="text-[12px] font-semibold text-danger">
          {error}
        </span>
      )}
      {open && (
        <Modal title={title ?? label} onClose={() => setOpen(false)} wide={wide}>
          {done ? (
            <div>
              <p className="text-[14px] text-ink-800">{done}</p>
              <div className="mt-4 flex justify-end gap-2">
                {successLink && doneLink && (
                  <a className="btn btn-primary" href={doneLink} target="_blank" rel="noreferrer">
                    {successLink.label}
                  </a>
                )}
                <button className={`btn ${successLink && doneLink ? "btn-ghost" : "btn-primary"}`} onClick={() => setOpen(false)}>
                  Close
                </button>
              </div>
            </div>
          ) : (
            <form
              className="space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                void run();
              }}
            >
              {intro && <div className="text-[13px] text-ink-800">{intro}</div>}
              {confirm && <p className="text-[14px] text-ink-800">{confirm}</p>}
              {fields && <Fields fields={fields} values={values} set={(n, v) => setValues((s) => ({ ...s, [n]: v }))} />}
              {error && (
                <p role="alert" className="rounded-md bg-[#f7e1de] px-3 py-2 text-[13px] font-semibold text-danger">
                  {error}
                </p>
              )}
              <div className="flex justify-end gap-2 pt-1">
                <button type="button" className="btn btn-ghost" onClick={() => setOpen(false)}>
                  Cancel
                </button>
                <button type="submit" className={`btn ${danger ? "btn-danger" : "btn-primary"}`} disabled={busy}>
                  {busy ? "Working..." : (submitLabel ?? "Confirm")}
                </button>
              </div>
            </form>
          )}
        </Modal>
      )}
    </>
  );
}

/** Same as Action but rendered inline as a full form (not in a dialog). */
export function InlineForm({ url, method = "POST", fields, submitLabel = "Save", redirect, success, body, columns = 2 }: Omit<ActionProps, "label"> & { fields: FieldSpec[]; columns?: 1 | 2 | 3 }) {
  const router = useRouter();
  const [values, setValues] = useState<Values>(() => initial(fields));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const grid = columns === 1 ? "" : columns === 2 ? "sm:grid-cols-2" : "sm:grid-cols-3";
  return (
    <form
      className="space-y-3"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        setDone(null);
        try {
          const res = await api(url, { method, json: { ...(body ?? {}), ...toBody(fields, values) } });
          if (success) setDone(fill(success, res));
          if (redirect) router.push(fill(redirect, res));
          else router.refresh();
        } catch (err) {
          setError(err instanceof ApiError ? err.message : "Could not save");
        }
        setBusy(false);
      }}
    >
      <div className={`grid gap-3 ${grid}`}>
        <Fields fields={fields} values={values} set={(n, v) => setValues((s) => ({ ...s, [n]: v }))} />
      </div>
      {error && (
        <p role="alert" className="rounded-md bg-[#f7e1de] px-3 py-2 text-[13px] font-semibold text-danger">
          {error}
        </p>
      )}
      {done && <p className="rounded-md bg-brand-50 px-3 py-2 text-[13px] font-semibold text-brand">{done}</p>}
      <button type="submit" className="btn btn-primary" disabled={busy}>
        {busy ? "Saving..." : submitLabel}
      </button>
    </form>
  );
}
