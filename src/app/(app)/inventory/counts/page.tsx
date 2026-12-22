import Link from "next/link";
import type { ObjectId } from "mongodb";
import { col } from "@/db/collections";
import { Card, fmt, PageHeader, Pill, Table } from "@/components/ui";
import { can } from "@/lib/auth/permissions";
import { pageCtx } from "@/lib/page";
import { InventoryTabs } from "../InventoryTabs";
import { NewCount, type CountLocation } from "./NewCount";

export const metadata = { title: "Cycle counts" };

export default async function Counts() {
  const ctx = await pageCtx();
  const c = col(ctx.db);
  const canCount = can(ctx.user.role, "count");
  const [counts, locations, stock] = await Promise.all([
    c.cycleCounts.find({ siteId: ctx.site._id }).sort({ createdAt: -1 }).limit(100).toArray(),
    canCount
      ? c.locations.find({ siteId: ctx.site._id, active: true }, { projection: { code: 1, name: 1, zone: 1 } }).sort({ sequence: 1, code: 1 }).toArray()
      : Promise.resolve([]),
    canCount
      ? c.lpns.aggregate<{ _id: ObjectId; n: number }>([{ $match: { siteId: ctx.site._id, status: { $in: ["RECEIVED", "STORED", "STAGED"] } } }, { $group: { _id: "$locationId", n: { $sum: 1 } } }]).toArray()
      : Promise.resolve([]),
  ]);
  const lpnsAt = new Map(stock.map((s) => [s._id.toHexString(), s.n]));
  const countLocations: CountLocation[] = locations.map((l) => ({ code: l.code, name: l.name, zone: l.zone, lpns: lpnsAt.get(l._id.toHexString()) ?? 0 }));
  return (
    <>
      <PageHeader
        title="Cycle counts"
        subtitle="Blind counts by location. Counters don't see the expected quantity; variances post to the ledger only when a supervisor approves."
        actions={canCount && <NewCount locations={countLocations} />}
      />
      <InventoryTabs current="/inventory/counts" />
      <Card pad={false}>
        <Table head={["Count", "Status", "Locations", "Lines", "Counted", "Created", "Approved"]} empty="No counts yet">
          {counts.map((ct) => (
            <tr key={ct._id.toHexString()}>
              <td>
                <Link className="link mono" href={`/inventory/counts/${ct._id}`}>
                  {ct.code}
                </Link>
                {ct.blind && <span className="ml-1 text-[11px] text-ink-600">blind</span>}
              </td>
              <td>
                <Pill value={ct.status} />
              </td>
              <td className="num">{ct.locationIds.length}</td>
              <td className="num">{ct.lines.length}</td>
              <td className="num">{ct.lines.filter((l) => l.countedQty != null).length}</td>
              <td>
                {ct.createdBy.name}, {fmt.date(ct.createdAt, ctx.site.timezone)}
              </td>
              <td>{ct.approvedBy ? `${ct.approvedBy.name}, ${fmt.date(ct.approvedBy.at, ctx.site.timezone)}` : "-"}</td>
            </tr>
          ))}
        </Table>
      </Card>
    </>
  );
}
