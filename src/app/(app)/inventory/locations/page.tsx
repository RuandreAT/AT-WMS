import Link from "next/link";
import type { ObjectId } from "mongodb";
import { col } from "@/db/collections";
import { escapeRegex } from "@/domain/context";
import { Card, PageHeader, Pill, Table } from "@/components/ui";
import { FilterSelect } from "@/components/FilterSelect";
import { pageCtx, sp } from "@/lib/page";
import { InventoryTabs } from "../InventoryTabs";

export const metadata = { title: "Locations" };

export default async function Locations({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await pageCtx();
  const params = await searchParams;
  const q = sp(params, "q").trim();
  const zone = sp(params, "zone");
  const empty = sp(params, "empty") === "1";
  const c = col(ctx.db);
  const filter: Record<string, unknown> = { siteId: ctx.site._id, active: true };
  if (zone) filter.zone = zone;
  if (q) filter.code = new RegExp(escapeRegex(q), "i");
  const [locs, zones, occ] = await Promise.all([
    c.locations.find(filter).sort({ sequence: 1 }).toArray(),
    c.locations.distinct("zone", { siteId: ctx.site._id, active: true }),
    c.lpns
      .aggregate<{ _id: ObjectId; n: number; qty: number; quarantine: number }>([
        { $match: { siteId: ctx.site._id, status: { $in: ["RECEIVED", "STORED", "STAGED"] } } },
        { $group: { _id: "$locationId", n: { $sum: 1 }, qty: { $sum: "$qty" }, quarantine: { $sum: { $cond: [{ $ne: ["$qcStatus", "RELEASED"] }, 1, 0] } } } },
      ])
      .toArray(),
  ]);
  const map = new Map(occ.map((o) => [o._id.toHexString(), o]));
  const shown = empty ? locs.filter((l) => !map.has(l._id.toHexString())) : locs;
  return (
    <>
      <PageHeader
        title="Locations"
        subtitle="Bins, bunds, tanks and docks at this site, in walk order."
        actions={
          <>
            <a className="btn btn-ghost" href={`/print/labels?locations=${zone || "ALL"}`} target="_blank" rel="noreferrer">
              Print location labels
            </a>
            <Link className="btn btn-ghost" href="/admin/locations">
              Manage
            </Link>
          </>
        }
      />
      <InventoryTabs current="/inventory/locations" />
      <form className="mb-3 flex flex-wrap items-center gap-2">
        <input className="input max-w-xs" name="q" defaultValue={q} placeholder="Location code" />
        <FilterSelect className="input w-44" name="zone" defaultValue={zone}>
          <option value="">All zones</option>
          {zones.sort().map((z) => (
            <option key={z}>{z}</option>
          ))}
        </FilterSelect>
        <label className="flex items-center gap-2 text-[13px]">
          <input type="checkbox" className="check" name="empty" value="1" defaultChecked={empty} /> Empty only
        </label>
        <button className="btn btn-ghost">Filter</button>
      </form>
      <Card pad={false}>
        <Table head={["Code", "Name", "Zone", "Type", "DG allowed", "LPNs", "Capacity", "Flags"]} empty="No locations">
          {shown.map((l) => {
            const o = map.get(l._id.toHexString());
            const full = l.maxLpns != null && (o?.n ?? 0) >= l.maxLpns;
            return (
              <tr key={l._id.toHexString()}>
                <td>
                  <Link className="link mono" href={`/inventory/locations/${l.code}`}>
                    {l.code}
                  </Link>
                </td>
                <td>{l.name}</td>
                <td>{l.zone}</td>
                <td>{l.type}</td>
                <td className="text-[12px]">{l.dgGroupsAllowed.length ? l.dgGroupsAllowed.join(", ") : "General"}</td>
                <td className={`num ${full ? "font-semibold" : ""}`}>
                  {o?.n ?? 0}
                  {l.maxLpns != null && ` / ${l.maxLpns}`}
                  {o?.quarantine ? <div className="text-[11px] text-[#8a5800]">{o.quarantine} not released</div> : null}
                </td>
                <td className="num">{l.capacityQty ? `${l.capacityQty.toLocaleString("en-AU")} L` : ""}</td>
                <td>
                  {l.blocked && <Pill value="BLOCKED" tone="danger" />}
                  {l.holdCount > 0 && <Pill value="HOLD" tone="danger" />}
                  {!l.pickable && <Pill value="NOT PICKABLE" tone="muted" />}
                </td>
              </tr>
            );
          })}
        </Table>
      </Card>
    </>
  );
}
