import Link from "next/link";
import { col } from "@/db/collections";
import { DG_GROUPS, LOCATION_TYPES } from "@/db/types";
import { escapeRegex } from "@/domain/context";
import { Action } from "@/components/forms";
import { Card, PageHeader, Pill, Table } from "@/components/ui";
import { FilterSelect } from "@/components/FilterSelect";
import { pageCtxWith, sp } from "@/lib/page";
import { AdminTabs } from "../AdminTabs";

export const metadata = { title: "Locations" };

const types = LOCATION_TYPES.map((t) => ({ value: t, label: t.replace("_", " ") }));
const dgs = DG_GROUPS.filter((g) => g !== "GENERAL").map((g) => ({ value: g, label: g }));

export default async function AdminLocations({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await pageCtxWith("master.manage");
  const params = await searchParams;
  const q = sp(params, "q").trim();
  const zone = sp(params, "zone");
  const c = col(ctx.db);
  const filter: Record<string, unknown> = { siteId: ctx.site._id };
  if (zone) filter.zone = zone;
  if (q) filter.code = new RegExp(escapeRegex(q), "i");
  const [locs, zones] = await Promise.all([c.locations.find(filter).sort({ sequence: 1 }).limit(1000).toArray(), c.locations.distinct("zone", { siteId: ctx.site._id })]);
  return (
    <>
      <PageHeader
        title={`Locations at ${ctx.site.code}`}
        subtitle="DG groups: an empty list means general goods only. Acids, alkalis, oxidisers and toxics only go to bunds that allow them."
        actions={
          <>
            <Action
              label="Generate racking"
              url="/api/admin/locations/generate"
              title="Generate rack locations"
              intro="Creates PREFIX-AISLE-BAY-LEVEL codes, e.g. RM-A-01-1. Codes that already exist are skipped."
              fields={[
                { name: "prefix", label: "Prefix", type: "text", required: true, upper: true, placeholder: "RM" },
                { name: "zone", label: "Zone", type: "text", required: true, placeholder: "Raw materials" },
                { name: "type", label: "Type", type: "select", required: true, options: types, defaultValue: "STORAGE" },
                { name: "aisles", label: "Aisles", type: "text", required: true, placeholder: "A-D or A,B,C" },
                { name: "racks", label: "Bays per aisle", type: "number", required: true, min: 1 },
                { name: "levels", label: "Levels per bay", type: "number", required: true, min: 1 },
                { name: "maxLpns", label: "Pallets per location", type: "number", min: 1, defaultValue: 1 },
                { name: "dgGroupsAllowed", label: "DG groups allowed", type: "multi", options: dgs },
              ]}
              submitLabel="Generate"
              success="Created {created}, skipped {skipped} ({first} to {last})"
            />
            <Action
              label="New location"
              className="btn btn-primary"
              url="/api/admin/locations"
              fields={[
                { name: "code", label: "Code", type: "text", required: true, upper: true },
                { name: "name", label: "Name", type: "text", required: true },
                { name: "type", label: "Type", type: "select", required: true, options: types },
                { name: "zone", label: "Zone", type: "text", required: true },
                { name: "maxLpns", label: "Max LPNs (blank = unlimited)", type: "number", min: 1 },
                { name: "capacityQty", label: "Capacity in L (tanks)", type: "number", min: 0 },
                { name: "dgGroupsAllowed", label: "DG groups allowed", type: "multi", options: dgs },
              ]}
              submitLabel="Create"
            />
          </>
        }
      />
      <AdminTabs current="/admin/locations" />
      <form className="mb-3 flex flex-wrap gap-2">
        <input className="input max-w-xs" name="q" defaultValue={q} placeholder="Code" />
        <FilterSelect className="input w-48" name="zone" defaultValue={zone}>
          <option value="">All zones</option>
          {zones.sort().map((z) => (
            <option key={z}>{z}</option>
          ))}
        </FilterSelect>
        <button className="btn btn-ghost">Filter</button>
        <a className="btn btn-ghost" download href="/api/export/locations">
          Export CSV
        </a>
      </form>
      <Card pad={false}>
        <Table head={["Code", "Name", "Zone", "Type", "DG", "Max", "Capacity", "Status", ""]} empty="No locations">
          {locs.map((l) => (
            <tr key={l._id.toHexString()} className={l.active ? "" : "opacity-50"}>
              <td>
                <Link className="link mono" href={`/inventory/locations/${l.code}`}>
                  {l.code}
                </Link>
              </td>
              <td>{l.name}</td>
              <td>{l.zone}</td>
              <td>{l.type}</td>
              <td className="text-[12px]">{l.dgGroupsAllowed.join(", ") || "General"}</td>
              <td className="num">{l.maxLpns ?? "∞"}</td>
              <td className="num">{l.capacityQty ?? ""}</td>
              <td>
                {!l.active && <Pill value="INACTIVE" tone="muted" />}
                {l.blocked && <Pill value="BLOCKED" tone="danger" />}
                {!l.pickable && <Pill value="NO PICK" tone="muted" />}
              </td>
              <td>
                <Action
                  label="Edit"
                  className="btn btn-sm btn-ghost"
                  method="PATCH"
                  url={`/api/admin/locations/${l._id}`}
                  title={`Edit ${l.code}`}
                  fields={[
                    { name: "name", label: "Name", type: "text", required: true, defaultValue: l.name },
                    { name: "type", label: "Type", type: "select", options: types, defaultValue: l.type },
                    { name: "zone", label: "Zone", type: "text", defaultValue: l.zone },
                    { name: "maxLpns", label: "Max LPNs", type: "number", min: 1, defaultValue: l.maxLpns ?? "" },
                    { name: "capacityQty", label: "Capacity (L)", type: "number", min: 0, defaultValue: l.capacityQty ?? "" },
                    { name: "dgGroupsAllowed", label: "DG groups allowed", type: "multi", options: dgs, defaultValue: l.dgGroupsAllowed },
                    { name: "pickable", label: "Pickable", type: "checkbox", defaultValue: l.pickable },
                    { name: "blocked", label: "Blocked (nothing in or out)", type: "checkbox", defaultValue: l.blocked },
                    { name: "active", label: "Active", type: "checkbox", defaultValue: l.active },
                  ]}
                />
              </td>
            </tr>
          ))}
        </Table>
      </Card>
    </>
  );
}
