import Link from "next/link";
import { col } from "@/db/collections";
import { DG_GROUPS, ITEM_TYPES, UOMS } from "@/db/types";
import { escapeRegex } from "@/domain/context";
import { Action } from "@/components/forms";
import { Card, PageHeader, Pill, Table } from "@/components/ui";
import { FilterSelect } from "@/components/FilterSelect";
import { pageCtxWith, sp } from "@/lib/page";
import { AdminTabs } from "../AdminTabs";

export const metadata = { title: "Items" };

export default async function Items({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await pageCtxWith("master.manage");
  const params = await searchParams;
  const q = sp(params, "q").trim();
  const type = sp(params, "type");
  const flagged = sp(params, "flagged") === "1";
  const c = col(ctx.db);
  const filter: Record<string, unknown> = {};
  if (type) filter.type = type;
  if (flagged) filter["dataFlags.0"] = { $exists: true };
  if (q) {
    const rx = new RegExp(escapeRegex(q), "i");
    filter.$or = [{ code: rx }, { name: rx }, { financialCode: rx }];
  }
  const items = await c.items.find(filter).sort({ type: 1, name: 1 }).limit(1000).toArray();
  return (
    <>
      <PageHeader
        title="Items"
        subtitle="Raw materials, packaging, bulk blends and finished products. Units can't change once stock exists."
        actions={
          <>
            <a className="btn btn-ghost" download href="/api/export/items">
              Export CSV
            </a>
            <Action
              label="New item"
              className="btn btn-primary"
              url="/api/admin/items"
              redirect="/admin/items/{_id}"
              fields={[
                { name: "code", label: "System code", type: "text", required: true, upper: true },
                { name: "name", label: "Name", type: "text", required: true },
                { name: "type", label: "Type", type: "select", required: true, options: ITEM_TYPES.map((t) => ({ value: t, label: t })) },
                { name: "baseUom", label: "Base unit", type: "select", required: true, options: UOMS.map((u) => ({ value: u, label: u })) },
                { name: "specificGravity", label: "Specific gravity (kg/L)", type: "number", step: "any", defaultValue: 1 },
                { name: "dgGroup", label: "Storage group (DG)", type: "select", options: DG_GROUPS.map((g) => ({ value: g, label: g })), defaultValue: "GENERAL" },
                { name: "shelfLifeDays", label: "Shelf life (days)", type: "number", min: 0 },
              ]}
              submitLabel="Create"
              intro="Finished products also need their bulk product and pack size: set them on the next page."
            />
          </>
        }
      />
      <AdminTabs current="/admin/items" />
      <form className="mb-3 flex flex-wrap items-center gap-2">
        <input className="input max-w-xs" name="q" defaultValue={q} placeholder="Code, name, financial code" />
        <FilterSelect className="input w-36" name="type" defaultValue={type}>
          <option value="">All types</option>
          {ITEM_TYPES.map((t) => (
            <option key={t}>{t}</option>
          ))}
        </FilterSelect>
        <label className="flex items-center gap-2 text-[13px]">
          <input type="checkbox" className="check" name="flagged" value="1" defaultChecked={flagged} /> Flagged for cleanup
        </label>
        <button className="btn btn-ghost">Filter</button>
      </form>
      <Card pad={false}>
        <Table head={["Code", "Name", "Type", "UOM", "SG", "DG", "Shelf life", "QC", "Flags"]} empty="No items">
          {items.map((i) => (
            <tr key={i._id.toHexString()} className={i.active ? "" : "opacity-50"}>
              <td>
                <Link className="link mono" href={`/admin/items/${i._id}`}>
                  {i.code}
                </Link>
              </td>
              <td>{i.name}</td>
              <td>{i.type}</td>
              <td>{i.baseUom}</td>
              <td className="num">{i.specificGravity}</td>
              <td className="text-[12px]">
                {i.dgGroup !== "GENERAL" && <Pill value={i.dgGroup} tone="warn" />} {i.dgClass && `Cl ${i.dgClass}`} {i.unNumber && `UN${i.unNumber}`}
              </td>
              <td className="num">{i.shelfLifeDays ? `${i.shelfLifeDays} d` : ""}</td>
              <td>{i.qcRequired ? "Yes" : "No"}</td>
              <td className="text-[11px] text-[#8a5800]">{i.dataFlags.join("; ")}</td>
            </tr>
          ))}
        </Table>
      </Card>
    </>
  );
}
