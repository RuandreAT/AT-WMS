import Link from "next/link";
import type { ReactNode } from "react";

/** Colour for any status word used in the system. */
const TONE: Record<string, "ok" | "warn" | "danger" | "info" | "muted"> = {
  RELEASED: "ok",
  APPROVED: "ok",
  PASS: "ok",
  STORED: "ok",
  DONE: "ok",
  COMPLETED: "ok",
  RECEIVED: "ok",
  SHIPPED: "ok",
  VERIFIED: "ok",
  CLOSED: "muted",
  ACTIVE: "danger",
  QUARANTINE: "warn",
  PENDING: "warn",
  IN_PROGRESS: "info",
  INCOMPLETE: "warn",
  CONDITIONAL: "warn",
  DRAFT: "warn",
  OPEN: "info",
  CONFIRMED: "info",
  IN_TRANSIT: "info",
  AT_PORT: "info",
  CUSTOMS: "warn",
  ARRIVED: "ok",
  PARTIALLY_RECEIVED: "info",
  PARTIAL: "info",
  PLANNED: "muted",
  MIXED: "info",
  DEVIATION: "warn",
  FILLING: "info",
  STAGED: "info",
  IN_PROCESS: "info",
  ALLOCATED: "info",
  PICKING: "info",
  PICKED: "info",
  COUNTED: "warn",
  BOOKED: "muted",
  REJECTED: "danger",
  ON_HOLD: "danger",
  EXPIRED: "danger",
  FAIL: "danger",
  BLOCKED: "danger",
  CANCELLED: "muted",
  SUPERSEDED: "muted",
  CONSUMED: "muted",
  EMPTY: "muted",
  VOID: "muted",
};

export function Pill({ value, tone }: { value: string | null | undefined; tone?: "ok" | "warn" | "danger" | "info" | "muted" }) {
  if (!value) return <span className="text-ink-400">-</span>;
  const t = tone ?? TONE[value] ?? "muted";
  return <span className={`pill pill-${t}`}>{value.replace(/_/g, " ")}</span>;
}

export function PageHeader({ title, subtitle, actions, crumbs }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode; crumbs?: { href: string; label: string }[] }) {
  return (
    <div className="mb-5">
      {crumbs?.length ? (
        <nav className="mb-1 flex flex-wrap items-center gap-1 text-[12px] text-ink-600">
          {crumbs.map((c, i) => (
            <span key={c.href} className="flex items-center gap-1">
              {i > 0 && <span className="text-ink-400">/</span>}
              <Link href={c.href} className="hover:text-brand hover:underline">
                {c.label}
              </Link>
            </span>
          ))}
        </nav>
      ) : null}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h1 className="font-display text-[22px] font-bold leading-tight text-ink-900">{title}</h1>
          {subtitle && <div className="mt-1 text-[13px] text-ink-600">{subtitle}</div>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
    </div>
  );
}

export function Card({ title, actions, children, className = "", pad = true }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string; pad?: boolean }) {
  return (
    <section className={`card ${className}`}>
      {(title || actions) && (
        <div className="flex items-center justify-between gap-2 border-b border-ink-100 px-4 py-3">
          <h2 className="font-display text-[14px] font-bold text-ink-900">{title}</h2>
          {actions && <div className="flex items-center gap-2">{actions}</div>}
        </div>
      )}
      <div className={pad ? "p-4" : ""}>{children}</div>
    </section>
  );
}

export function Stat({ label, value, hint, href, tone }: { label: string; value: ReactNode; hint?: ReactNode; href?: string; tone?: "warn" | "danger" | "ok" }) {
  const color = tone === "danger" ? "text-danger" : tone === "warn" ? "text-[#8a5800]" : tone === "ok" ? "text-brand" : "";
  const inner = (
    <div className="card h-full px-4 py-3 transition-shadow hover:shadow-lift">
      <div className="caps">{label}</div>
      <div className={`stat mt-1 ${color}`}>{value}</div>
      {hint && <div className="mt-1 text-[12px] text-ink-600">{hint}</div>}
    </div>
  );
  return href ? (
    <Link href={href} className="block">
      {inner}
    </Link>
  ) : (
    inner
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="px-4 py-10 text-center text-[13px] text-ink-600">{children}</div>;
}

export function Table({ head, children, empty }: { head: ReactNode[]; children: ReactNode; empty?: ReactNode }) {
  const rows = Array.isArray(children) ? children.flat().filter(Boolean) : children ? [children] : [];
  return (
    <div className="overflow-x-auto">
      <table className="tbl">
        <thead>
          <tr>
            {head.map((h, i) => (
              <th key={i}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length ? (
            children
          ) : (
            <tr>
              <td colSpan={head.length}>
                <Empty>{empty ?? "Nothing to show"}</Empty>
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

export function KV({ items }: { items: [ReactNode, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[minmax(110px,max-content)_1fr] gap-x-4 gap-y-1.5 text-[13px]">
      {items.map(([k, v], i) => (
        <div key={i} className="contents">
          <dt className="text-ink-600">{k}</dt>
          <dd className="min-w-0 break-words text-ink-900">{v ?? <span className="text-ink-400">-</span>}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Tabs({ tabs, current }: { tabs: { href: string; label: string; count?: number }[]; current: string }) {
  return (
    <div className="mb-4 flex flex-wrap gap-1 border-b border-ink-200">
      {tabs.map((t) => (
        <Link
          key={t.href}
          href={t.href}
          className={`-mb-px border-b-2 px-3 py-2 font-display text-[12px] font-semibold uppercase tracking-[0.05em] ${
            t.href === current ? "border-brand text-brand" : "border-transparent text-ink-600 hover:text-brand"
          }`}
        >
          {t.label}
          {t.count !== undefined && <span className="ml-1.5 rounded-full bg-ink-100 px-1.5 text-[11px] text-ink-600">{t.count}</span>}
        </Link>
      ))}
    </div>
  );
}

/** Formatting helpers used by server pages. */
export const fmt = {
  qty: (n: number | null | undefined, uom?: string | null) =>
    n === null || n === undefined ? "-" : `${Number(n).toLocaleString("en-AU", { maximumFractionDigits: 3 })}${uom ? ` ${uom}` : ""}`,
  date: (d: Date | string | null | undefined, tz?: string) =>
    d ? new Date(d).toLocaleDateString("en-AU", { day: "2-digit", month: "short", year: "numeric", timeZone: tz }) : "-",
  dateTime: (d: Date | string | null | undefined, tz?: string) =>
    d ? new Date(d).toLocaleString("en-AU", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: tz }) : "-",
  ago: (d: Date | string | null | undefined) => {
    if (!d) return "-";
    const ms = Date.now() - new Date(d).getTime();
    const h = Math.floor(ms / 3_600_000);
    if (h < 1) return `${Math.max(1, Math.floor(ms / 60_000))} min`;
    if (h < 48) return `${h} h`;
    return `${Math.floor(h / 24)} days`;
  },
  days: (d: Date | string | null | undefined) => (d ? Math.round((new Date(d).getTime() - Date.now()) / 86_400_000) : null),
};
