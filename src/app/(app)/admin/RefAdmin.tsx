import { col } from "@/db/collections";
import { SUPPLIER_STATUSES, UOMS } from "@/db/types";
import { Action, type FieldSpec } from "@/components/forms";
import { Card, PageHeader, Pill, Table } from "@/components/ui";
import type { Ctx } from "@/domain/context";
import { AdminTabs } from "./AdminTabs";

type Kind = "suppliers" | "customers" | "containers" | "reasons";
type Row = Record<string, unknown> & { _id: { toHexString(): string }; code: string; active: boolean };

const CATEGORIES = ["ADJUSTMENT", "HOLD", "REJECT", "COUNT", "UNPLANNED_RECEIPT", "MOVE", "SCRAP", "DEVIATION"];

function fields(kind: Kind, r?: Row): FieldSpec[] {
  const s = (k: string) => (r?.[k] as string | undefined) ?? "";
  const contact = (r?.contact ?? {}) as Record<string, string | undefined>;
  const code: FieldSpec[] = r ? [] : [{ name: "code", label: "Code", type: "text", required: true, upper: true }];
  const active: FieldSpec[] = r ? [{ name: "active", label: "Active", type: "checkbox", defaultValue: r.active }] : [];
  switch (kind) {
    case "suppliers":
      return [
        ...code,
        { name: "name", label: "Name", type: "text", required: true, defaultValue: s("name") },
        { name: "country", label: "Country", type: "text", defaultValue: s("country") },
        { name: "status", label: "Approval status", type: "select", required: true, options: SUPPLIER_STATUSES.map((x) => ({ value: x, label: x })), defaultValue: s("status") || "PENDING", help: "BLOCKED stops receiving. PENDING and CONDITIONAL need a QC manager's eye." },
        { name: "coaRequired", label: "COA required with every delivery", type: "checkbox", defaultValue: (r?.coaRequired as boolean) ?? true },
        { name: "contactName", label: "Contact name", type: "text", defaultValue: contact.name ?? "" },
        { name: "contactEmail", label: "Contact email", type: "email", defaultValue: contact.email ?? "" },
        { name: "contactPhone", label: "Contact phone", type: "text", defaultValue: contact.phone ?? "" },
        { name: "notes", label: "Notes", type: "textarea", defaultValue: s("notes") },
        ...active,
      ];
    case "customers":
      return [
        ...code,
        { name: "name", label: "Name", type: "text", required: true, defaultValue: s("name") },
        { name: "country", label: "Country", type: "text", defaultValue: s("country") },
        { name: "address", label: "Address", type: "textarea", defaultValue: s("address") },
        { name: "contactName", label: "Contact name", type: "text", defaultValue: contact.name ?? "" },
        { name: "contactEmail", label: "Contact email", type: "email", defaultValue: contact.email ?? "" },
        { name: "contactPhone", label: "Contact phone", type: "text", defaultValue: contact.phone ?? "" },
        ...active,
      ];
    case "containers":
      return [
        ...code,
        { name: "name", label: "Name", type: "text", required: true, defaultValue: s("name") },
        { name: "capacity", label: "Capacity", type: "number", required: true, step: "any", defaultValue: (r?.capacity as number) ?? "" },
        { name: "uom", label: "Unit", type: "select", required: true, options: UOMS.map((u) => ({ value: u, label: u })), defaultValue: s("uom") || "L" },
        { name: "tareKg", label: "Tare weight (kg)", type: "number", step: "any", defaultValue: (r?.tareKg as number) ?? "" },
        { name: "isBulk", label: "Bulk container (IBC, bulk bag)", type: "checkbox", defaultValue: (r?.isBulk as boolean) ?? false },
        ...active,
      ];
    case "reasons":
      return [
        ...(r ? [] : ([{ name: "category", label: "Category", type: "select", required: true, options: CATEGORIES.map((x) => ({ value: x, label: x.replace("_", " ") })) }] as FieldSpec[])),
        ...code,
        { name: "description", label: "Description", type: "text", required: true, defaultValue: s("description") },
        ...active,
      ];
  }
}

const TITLES: Record<Kind, [string, string]> = {
  suppliers: ["Suppliers", "Approved supplier list. Receiving from a BLOCKED supplier is refused; PENDING suppliers need a reason."],
  customers: ["Customers", "Who finished goods ship to. Shipments complete the trace to the customer."],
  containers: ["Container types", "Bags, drums, IBCs, cans and pallets used on LPNs and in filling."],
  reasons: ["Reason codes", "Reasons for adjustments, holds, rejections, counts and unplanned receipts."],
};

export async function RefAdmin({ ctx, kind }: { ctx: Ctx; kind: Kind }) {
  const c = col(ctx.db);
  const rows = (await (kind === "suppliers"
    ? c.suppliers.find({}).sort({ name: 1 }).toArray()
    : kind === "customers"
      ? c.customers.find({}).sort({ name: 1 }).toArray()
      : kind === "containers"
        ? c.containerTypes.find({}).sort({ code: 1 }).toArray()
        : c.reasonCodes.find({}).sort({ category: 1, code: 1 }).toArray())) as unknown as Row[];
  const [title, subtitle] = TITLES[kind];
  const head =
    kind === "suppliers"
      ? ["Code", "Name", "Country", "Status", "COA", "Contact", ""]
      : kind === "customers"
        ? ["Code", "Name", "Country", "Contact", "", ""]
        : kind === "containers"
          ? ["Code", "Name", "Capacity", "Tare", "Bulk", ""]
          : ["Category", "Code", "Description", "", "", ""];
  return (
    <>
      <PageHeader title={title} subtitle={subtitle} actions={<Action label={`New ${title.toLowerCase().replace(/s$/, "")}`} className="btn btn-primary" url={`/api/admin/ref/${kind}`} fields={fields(kind)} submitLabel="Create" />} />
      <AdminTabs current={`/admin/${kind}`} />
      <Card pad={false}>
        <Table head={head} empty="None yet">
          {rows.map((r) => {
            const contact = (r.contact ?? {}) as Record<string, string | undefined>;
            const edit = <Action label="Edit" className="btn btn-sm btn-ghost" method="PATCH" url={`/api/admin/ref/${kind}/${r._id.toHexString()}`} title={`Edit ${r.code}`} fields={fields(kind, r)} />;
            return (
              <tr key={r._id.toHexString()} className={r.active ? "" : "opacity-50"}>
                {kind === "suppliers" && (
                  <>
                    <td className="mono">{r.code}</td>
                    <td>{r.name as string}</td>
                    <td>{r.country as string}</td>
                    <td>
                      <Pill value={r.status as string} tone={r.status === "APPROVED" ? "ok" : r.status === "BLOCKED" ? "danger" : "warn"} />
                    </td>
                    <td>{r.coaRequired ? "Required" : "-"}</td>
                    <td className="text-[12px]">{[contact.name, contact.email, contact.phone].filter(Boolean).join(" · ")}</td>
                  </>
                )}
                {kind === "customers" && (
                  <>
                    <td className="mono">{r.code}</td>
                    <td>{r.name as string}</td>
                    <td>{r.country as string}</td>
                    <td className="text-[12px]">{[contact.name, contact.email, contact.phone].filter(Boolean).join(" · ")}</td>
                    <td />
                  </>
                )}
                {kind === "containers" && (
                  <>
                    <td className="mono">{r.code}</td>
                    <td>{r.name as string}</td>
                    <td className="num">
                      {r.capacity as number} {r.uom as string}
                    </td>
                    <td className="num">{(r.tareKg as number) ?? ""}</td>
                    <td>{r.isBulk ? "Yes" : ""}</td>
                  </>
                )}
                {kind === "reasons" && (
                  <>
                    <td>{(r.category as string).replace("_", " ")}</td>
                    <td className="mono">{r.code}</td>
                    <td>{r.description as string}</td>
                    <td />
                    <td />
                  </>
                )}
                <td>{edit}</td>
              </tr>
            );
          })}
        </Table>
      </Card>
    </>
  );
}
