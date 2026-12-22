import Link from "next/link";
import { col } from "@/db/collections";
import { TXN_TYPES } from "@/db/types";
import { escapeRegex } from "@/domain/context";
import { Card, fmt, PageHeader, Pill, Table } from "@/components/ui";
import { FilterSelect } from "@/components/FilterSelect";
import { pageCtx, sp } from "@/lib/page";
import { InventoryTabs } from "../InventoryTabs";

export const metadata = { title: "Inventory ledger" };

export default async function Ledger({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await pageCtx();
  const params = await searchParams;
  const type = sp(params, "type");
  const q = sp(params, "q").trim();
  const filter: Record<string, unknown> = { siteId: ctx.site._id };
  if (type) filter.type = type;
  if (q) {
    const rx = new RegExp(`^${escapeRegex(q)}`, "i");
    filter.$or = [{ lpnCode: rx }, { lotCode: rx }, { itemCode: rx }, { refCode: rx }, { fromLocationCode: rx }, { toLocationCode: rx }];
  }
  const rows = await col(ctx.db).txns.find(filter).sort({ at: -1 }).limit(500).toArray();
  const tz = ctx.site.timezone;
  return (
    <>
      <PageHeader
        title="Inventory ledger"
        subtitle="Append-only record of every stock movement. Rows are never changed or deleted."
        actions={
          <a className="btn btn-ghost" download href={`/api/export/ledger?${new URLSearchParams({ ...(type && { type }) })}`}>
            Export CSV
          </a>
        }
      />
      <InventoryTabs current="/inventory/ledger" />
      <form className="mb-3 flex flex-wrap gap-2">
        <input className="input max-w-xs" name="q" defaultValue={q} placeholder="LPN, batch, item, reference (starts with)" />
        <FilterSelect className="input w-44" name="type" defaultValue={type}>
          <option value="">All types</option>
          {TXN_TYPES.map((t) => (
            <option key={t}>{t}</option>
          ))}
        </FilterSelect>
        <button className="btn btn-ghost">Filter</button>
      </form>
      <Card pad={false}>
        <Table head={["When", "Type", "LPN", "Item", "Batch", "Change", "After", "From → To", "Status", "Ref", "By"]} empty="No transactions">
          {rows.map((t) => (
            <tr key={t._id.toHexString()}>
              <td className="whitespace-nowrap text-[12px]">{fmt.dateTime(t.at, tz)}</td>
              <td>
                <Pill value={t.type} tone="muted" />
              </td>
              <td>
                {t.lpnCode && (
                  <Link className="link mono" href={`/inventory/lpns/${t.lpnCode}`}>
                    {t.lpnCode}
                  </Link>
                )}
              </td>
              <td className="mono text-[12px]">{t.itemCode}</td>
              <td className="mono text-[12px]">{t.lotCode}</td>
              <td className={`num ${t.qtyDelta < 0 ? "text-danger" : t.qtyDelta > 0 ? "text-brand" : ""}`}>{t.qtyDelta ? `${t.qtyDelta > 0 ? "+" : ""}${fmt.qty(t.qtyDelta)}` : ""}</td>
              <td className="num">{fmt.qty(t.qtyAfter, t.uom)}</td>
              <td className="mono text-[12px]">{[t.fromLocationCode, t.toLocationCode].filter(Boolean).join(" → ")}</td>
              <td className="text-[12px]">{t.statusTo ? `${t.statusFrom ?? ""} → ${t.statusTo}` : ""}</td>
              <td className="mono text-[12px]">
                {t.refCode} {t.reasonCode && <span className="text-ink-600">{t.reasonCode}</span>}
              </td>
              <td className="text-[12px]">{t.userName}</td>
            </tr>
          ))}
        </Table>
      </Card>
    </>
  );
}
