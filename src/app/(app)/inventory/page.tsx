import Link from "next/link";
import type { ObjectId } from "mongodb";
import { col } from "@/db/collections";
import { escapeRegex } from "@/domain/context";
import { Card, fmt, PageHeader, Pill, Table } from "@/components/ui";
import { FilterSelect } from "@/components/FilterSelect";
import { pageCtx, sp } from "@/lib/page";
import { InventoryTabs } from "./InventoryTabs";

export const metadata = { title: "Inventory" };

interface Row {
  _id: ObjectId;
  itemCode: string;
  itemName: string;
  itemType: string;
  uom: string;
  total: number;
  released: number;
  quarantine: number;
  blocked: number;
  allocated: number;
  lpns: number;
  lots: ObjectId[];
}

export default async function Inventory({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await pageCtx();
  const params = await searchParams;
  const q = sp(params, "q").trim();
  const type = sp(params, "type");
  const c = col(ctx.db);
  const match: Record<string, unknown> = { siteId: ctx.site._id, status: { $in: ["RECEIVED", "STORED", "STAGED"] } };
  if (type) match.itemType = type;
  if (q) {
    const rx = new RegExp(escapeRegex(q), "i");
    match.$or = [{ itemCode: rx }, { itemName: rx }];
  }
  const rows = await c.lpns
    .aggregate<Row>([
      { $match: match },
      {
        $group: {
          _id: "$itemId",
          itemCode: { $first: "$itemCode" },
          itemName: { $first: "$itemName" },
          itemType: { $first: "$itemType" },
          uom: { $first: "$uom" },
          total: { $sum: "$qty" },
          released: { $sum: { $cond: [{ $and: [{ $eq: ["$qcStatus", "RELEASED"] }, { $eq: ["$holdCount", 0] }] }, "$qty", 0] } },
          quarantine: { $sum: { $cond: [{ $eq: ["$qcStatus", "QUARANTINE"] }, "$qty", 0] } },
          blocked: { $sum: { $cond: [{ $or: [{ $in: ["$qcStatus", ["REJECTED", "ON_HOLD", "EXPIRED"]] }, { $gt: ["$holdCount", 0] }] }, "$qty", 0] } },
          allocated: { $sum: "$allocatedQty" },
          lpns: { $sum: 1 },
          lots: { $addToSet: "$lotId" },
        },
      },
      { $sort: { itemType: 1, itemName: 1 } },
    ])
    .toArray();
  const items = await c.items.find({ _id: { $in: rows.map((r) => r._id) } }, { projection: { reorderPoint: 1 } }).toArray();
  const rop = new Map(items.map((i) => [i._id.toHexString(), i.reorderPoint ?? null]));
  const r1 = (n: number) => Math.round(n * 1000) / 1000;
  return (
    <>
      <PageHeader
        title="Inventory"
        subtitle="On-hand stock at this site. Only released stock with no holds is available to pick."
        actions={
          <a className="btn btn-ghost" download href="/api/export/stock">
            Export CSV
          </a>
        }
      />
      <InventoryTabs current="/inventory" />
      <form className="mb-3 flex flex-wrap gap-2">
        <input className="input max-w-xs" name="q" defaultValue={q} placeholder="Search item" />
        <FilterSelect className="input w-40" name="type" defaultValue={type}>
          <option value="">All types</option>
          {["RAW", "PACKAGING", "BULK", "FG"].map((t) => (
            <option key={t}>{t}</option>
          ))}
        </FilterSelect>
        <button className="btn btn-ghost">Filter</button>
      </form>
      <Card pad={false}>
        <Table head={["Item", "Type", "On hand", "Available", "Quarantine", "Blocked", "Allocated", "LPNs", "Batches", "Reorder"]} empty="No stock">
          {rows.map((r) => {
            const avail = r1(r.released - r.allocated);
            const rp = rop.get(r._id.toHexString());
            return (
              <tr key={r._id.toHexString()}>
                <td>
                  <Link className="link" href={`/inventory/lpns?item=${r.itemCode}`}>
                    {r.itemName}
                  </Link>
                  <div className="mono text-[11px] text-ink-600">{r.itemCode}</div>
                </td>
                <td>{r.itemType}</td>
                <td className="num font-semibold">{fmt.qty(r1(r.total), r.uom)}</td>
                <td className="num text-brand">{fmt.qty(avail, r.uom)}</td>
                <td className="num">{r.quarantine ? <span className="text-[#8a5800]">{fmt.qty(r1(r.quarantine), r.uom)}</span> : "-"}</td>
                <td className="num">{r.blocked ? <span className="text-danger">{fmt.qty(r1(r.blocked), r.uom)}</span> : "-"}</td>
                <td className="num">{r.allocated ? fmt.qty(r1(r.allocated), r.uom) : "-"}</td>
                <td className="num">{r.lpns}</td>
                <td className="num">{r.lots.length}</td>
                <td>{rp != null ? avail < rp ? <Pill value={`below ${rp}`} tone="warn" /> : <span className="text-[12px] text-ink-600">{rp}</span> : ""}</td>
              </tr>
            );
          })}
        </Table>
      </Card>
    </>
  );
}
