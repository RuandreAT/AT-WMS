import { col } from "@/db/collections";
import { escapeRegex } from "@/domain/context";
import { Card, fmt, PageHeader, Pill, Table } from "@/components/ui";
import { FilterSelect } from "@/components/FilterSelect";
import { pageCtxWith, sp } from "@/lib/page";

export const metadata = { title: "Audit log" };

export default async function Audit({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await pageCtxWith("audit.view");
  const params = await searchParams;
  const q = sp(params, "q").trim();
  const action = sp(params, "action");
  const c = col(ctx.db);
  const filter: Record<string, unknown> = { $or: [{ siteId: ctx.site._id }, { siteId: null }] };
  if (action) filter.action = action;
  if (q) {
    const rx = new RegExp(escapeRegex(q), "i");
    filter.$and = [{ $or: [{ entityCode: rx }, { userName: rx }, { action: rx }] }];
  }
  const [rows, actions] = await Promise.all([c.audit.find(filter).sort({ at: -1 }).limit(300).toArray(), c.audit.distinct("action")]);
  const tz = ctx.site.timezone;
  return (
    <>
      <PageHeader
        title="Audit log"
        subtitle="Every change and sign-in: who, what, when and from which IP address. Entries are never edited."
        actions={
          <a className="btn btn-ghost" download href="/api/export/audit">
            Export CSV
          </a>
        }
      />
      <form className="mb-3 flex flex-wrap gap-2">
        <input className="input max-w-xs" name="q" defaultValue={q} placeholder="Code, user or action" />
        <FilterSelect className="input w-60" name="action" defaultValue={action}>
          <option value="">All actions</option>
          {actions.sort().map((a) => (
            <option key={a}>{a}</option>
          ))}
        </FilterSelect>
        <button className="btn btn-ghost">Filter</button>
      </form>
      <Card pad={false}>
        <Table head={["When", "User", "Action", "Record", "Details", "IP"]} empty="Nothing logged">
          {rows.map((r) => (
            <tr key={r._id.toHexString()}>
              <td className="whitespace-nowrap text-[12px]">{fmt.dateTime(r.at, tz)}</td>
              <td>{r.userName}</td>
              <td>
                <Pill value={r.action} tone={r.action === "SCAN_BLOCKED" || r.action.endsWith("FAILED") ? "danger" : "muted"} />
              </td>
              <td className="text-[12px]">
                {r.entityType} <span className="mono">{r.entityCode}</span>
              </td>
              <td className="max-w-[520px] text-[11px] text-ink-600">
                <code className="break-all">{JSON.stringify({ ...(r.details ?? {}), ...(r.after ? { after: r.after } : {}) }).slice(0, 400)}</code>
              </td>
              <td className="mono text-[11px]">{r.ip}</td>
            </tr>
          ))}
        </Table>
      </Card>
    </>
  );
}
