import Link from "next/link";
import { notFound } from "next/navigation";
import { Printer } from "lucide-react";
import { col } from "@/db/collections";
import { siteSettings } from "@/domain/context";
import { suggestLocations } from "@/domain/putaway";
import { Action } from "@/components/forms";
import { Card, fmt, KV, PageHeader, Pill, Table } from "@/components/ui";
import { can } from "@/lib/auth/permissions";
import { pageCtx } from "@/lib/page";

export default async function LpnPage({ params }: { params: Promise<{ code: string }> }) {
  const ctx = await pageCtx();
  const code = decodeURIComponent((await params).code).toUpperCase();
  const c = col(ctx.db);
  const lpn = await c.lpns.findOne({ code, siteId: ctx.site._id });
  if (!lpn) notFound();
  const [lot, item, txns, children, parent, holds, reasons, holdReasons, tasks, settings] = await Promise.all([
    c.lots.findOne({ _id: lpn.lotId }),
    c.items.findOne({ _id: lpn.itemId }),
    c.txns.find({ lpnId: lpn._id }).sort({ at: -1 }).limit(200).toArray(),
    c.lpns.find({ parentLpnId: lpn._id }).toArray(),
    lpn.parentLpnId ? c.lpns.findOne({ _id: lpn.parentLpnId }) : null,
    c.holds.find({ status: "ACTIVE", $or: [{ targetId: lpn._id }, { targetId: lpn.lotId }, { targetId: lpn.locationId }] }).toArray(),
    c.reasonCodes.find({ category: "ADJUSTMENT", active: true }).toArray(),
    c.reasonCodes.find({ category: "HOLD", active: true }).toArray(),
    c.tasks.find({ lpnId: lpn._id, status: { $in: ["OPEN", "IN_PROGRESS"] } }).toArray(),
    siteSettings(ctx),
  ]);
  const live = ["RECEIVED", "STORED", "STAGED"].includes(lpn.status);
  const suggestions = live && item && lot ? await suggestLocations(ctx, item, lot, settings, { limit: 5 }) : [];
  const role = ctx.user.role;
  const tz = ctx.site.timezone;
  const usable = lpn.qcStatus === "RELEASED" && lpn.holdCount === 0;
  return (
    <>
      <PageHeader
        crumbs={[{ href: "/inventory/lpns", label: "LPNs" }]}
        title={
          <span className="flex flex-wrap items-center gap-2">
            <span className="mono">{lpn.code}</span> <Pill value={lpn.status} /> <Pill value={lpn.qcStatus} /> {lpn.holdCount > 0 && <Pill value="HOLD" tone="danger" />}
          </span>
        }
        subtitle={`${lpn.itemName} · ${fmt.qty(lpn.qty, lpn.uom)} at ${lpn.locationCode}`}
        actions={
          <>
            <a className="btn btn-ghost" href={`/print/labels?lpn=${lpn.code}`} target="_blank" rel="noreferrer">
              <Printer size={15} /> Label
            </a>
            {live && (lpn.units ?? 0) > 0 && (
              <a className="btn btn-ghost" href={`/print/labels?bags=${lpn.code}`} target="_blank" rel="noreferrer">
                <Printer size={15} /> Bag labels
              </a>
            )}
            {live && (can(role, "move") || can(role, "putaway")) && (
              <Action
                label={lpn.status === "RECEIVED" ? "Put away" : "Move"}
                className="btn btn-primary"
                url="/api/lpns/move"
                body={{ lpnCode: lpn.code }}
                intro={suggestions.length ? `Suggested: ${suggestions.map((s) => s.code).join(", ")}` : "No suitable empty location found. Check capacity and DG rules."}
                fields={[
                  { name: "toLocationCode", label: "To location (scan or type)", type: "text", required: true, upper: true, defaultValue: suggestions[0]?.code ?? "" },
                  { name: "reason", label: "Note", type: "text" },
                ]}
                submitLabel="Move"
                success="Moved to {locationCode}"
              />
            )}
            {live && can(role, "move") && (
              <Action
                label="Split"
                url="/api/lpns/split"
                body={{ lpnCode: lpn.code }}
                intro="Takes the quantity off this LPN onto a new LPN in the same place, same batch and QC status. Print the new label."
                fields={[{ name: "qty", label: `Quantity for the new LPN (${lpn.uom})`, type: "number", required: true, step: "any", min: 0 }]}
                submitLabel="Split"
                redirect="/inventory/lpns/{code}"
              />
            )}
            {live && can(role, "move") && (
              <Action
                label="Merge into..."
                url="/api/lpns/merge"
                body={{ fromCode: lpn.code }}
                intro="Moves all of this LPN onto another LPN of the same batch in the same location. This LPN becomes empty."
                fields={[{ name: "toCode", label: "Target LPN", type: "text", required: true, upper: true }]}
                submitLabel="Merge"
                redirect="/inventory/lpns/{code}"
              />
            )}
            {live && can(role, "inventory.adjust") && (
              <Action
                label="Adjust"
                url="/api/lpns/adjust"
                body={{ lpnCode: lpn.code }}
                intro={`Changes above ${settings.adjustmentApprovalPct}% need a site manager.`}
                fields={[
                  { name: "newQty", label: `New quantity (${lpn.uom})`, type: "number", required: true, step: "any", min: 0, defaultValue: lpn.qty },
                  { name: "reasonCode", label: "Reason", type: "select", required: true, options: reasons.map((r) => ({ value: r.code, label: r.description })) },
                  { name: "note", label: "Note", type: "text" },
                ]}
                submitLabel="Adjust"
              />
            )}
            {live && can(role, "hold.manage") && (
              <Action
                label="Hold"
                danger
                url="/api/holds"
                body={{ targetType: "LPN", code: lpn.code }}
                fields={[
                  { name: "reasonCode", label: "Reason", type: "select", required: true, options: holdReasons.map((r) => ({ value: r.code, label: r.description })) },
                  { name: "note", label: "Note", type: "text" },
                ]}
                submitLabel="Place hold"
              />
            )}
          </>
        }
      />
      <div className={`mb-4 rounded-lg p-3 text-[14px] font-bold ${!live ? "bg-ink-50 text-ink-800" : usable ? "bg-brand-50 text-brand-800" : lpn.qcStatus === "QUARANTINE" ? "bg-[#fdf1dc] text-[#8a5800]" : "bg-[#f7e1de] text-danger"}`}>
        {!live ? `This LPN is ${lpn.status.toLowerCase()}.` : usable ? "RELEASED: can be picked and used." : lpn.holdCount > 0 ? "ON HOLD: cannot be picked or used." : `${lpn.qcStatus.replace("_", " ")}: cannot be picked or used until QC releases the batch.`}
      </div>
      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="LPN">
          <KV
            items={[
              ["Item", `${lpn.itemName} (${lpn.itemCode})`],
              ["AT batch", <Link key="l" className="link mono" href={`/inventory/lots/${lpn.lotId}`}>{lpn.lotCode}</Link>],
              ["Supplier batch", lot?.supplierBatch],
              ["Quantity", fmt.qty(lpn.qty, lpn.uom)],
              [
                "Reserved",
                lpn.allocatedQty
                  ? `${fmt.qty(lpn.allocatedQty, lpn.uom)}${lpn.reservations?.length ? ` for ${lpn.reservations.map((r) => `${r.refCode} (${fmt.qty(r.qty, lpn.uom)})`).join(", ")}` : lpn.reservedFor ? ` for ${lpn.reservedFor.refCode}` : ""}`
                  : null,
              ],
              ["Bags used", lpn.bagsUsed?.length ? `${lpn.bagsUsed.length} (bag ${lpn.bagsUsed.join(", ")})` : null],
              ["Packaging", lpn.containerCode ? `${lpn.units ? `${lpn.units} × ` : ""}${lpn.containerCode}` : null],
              ["Location", <Link key="loc" className="link mono" href={`/inventory/locations/${lpn.locationCode}`}>{lpn.locationCode}</Link>],
              ["Expiry", fmt.date(lot?.expiryDate, tz)],
              ["Retest", lot?.retestDate ? fmt.date(lot.retestDate, tz) : null],
              ["Source", lpn.source],
              ["Split from", parent ? <Link key="p" className="link mono" href={`/inventory/lpns/${parent.code}`}>{parent.code}</Link> : null],
              ["Split into", children.length ? children.map((ch) => ch.code).join(", ") : null],
              ["Created", fmt.dateTime(lpn.createdAt, tz)],
            ]}
          />
          <div className="mt-3 flex gap-2">
            <Link className="btn btn-ghost btn-sm" href={`/trace?lot=${lpn.lotId}&dir=backward`}>
              Trace back
            </Link>
            <Link className="btn btn-ghost btn-sm" href={`/trace?lot=${lpn.lotId}&dir=forward`}>
              Trace forward
            </Link>
          </div>
        </Card>
        <div className="space-y-4 lg:col-span-2">
          {holds.length > 0 && (
            <Card title="Active holds" pad={false}>
              <Table head={["On", "Code", "Reason", "By"]}>
                {holds.map((h) => (
                  <tr key={h._id.toHexString()}>
                    <td>{h.targetType}</td>
                    <td className="mono">{h.targetCode}</td>
                    <td>
                      {h.reasonCode} {h.note}
                    </td>
                    <td>{h.placedBy.name}</td>
                  </tr>
                ))}
              </Table>
            </Card>
          )}
          {tasks.length > 0 && (
            <Card title="Open tasks" pad={false}>
              <Table head={["Task", "Type", "To", "Qty"]}>
                {tasks.map((t) => (
                  <tr key={t._id.toHexString()}>
                    <td className="mono">{t.code}</td>
                    <td>{t.type}</td>
                    <td className="mono">{t.toLocationCode}</td>
                    <td className="num">{fmt.qty(t.qty, t.uom)}</td>
                  </tr>
                ))}
              </Table>
            </Card>
          )}
          <Card title="History (ledger)" pad={false}>
            <Table head={["When", "What", "Qty change", "After", "From → To", "Status", "Ref", "By"]}>
              {txns.map((t) => (
                <tr key={t._id.toHexString()}>
                  <td className="whitespace-nowrap">{fmt.dateTime(t.at, tz)}</td>
                  <td>
                    <Pill value={t.type} tone="muted" />
                    {t.reasonCode && <div className="text-[11px] text-ink-600">{t.reasonCode}</div>}
                    {t.note && <div className="text-[11px] text-ink-600">{t.note}</div>}
                  </td>
                  <td className={`num ${t.qtyDelta < 0 ? "text-danger" : t.qtyDelta > 0 ? "text-brand" : ""}`}>{t.qtyDelta ? (t.qtyDelta > 0 ? "+" : "") + fmt.qty(t.qtyDelta) : ""}</td>
                  <td className="num">{fmt.qty(t.qtyAfter)}</td>
                  <td className="mono text-[12px]">{[t.fromLocationCode, t.toLocationCode].filter(Boolean).join(" → ")}</td>
                  <td className="text-[12px]">{t.statusTo ? `${t.statusFrom ?? ""} → ${t.statusTo}` : ""}</td>
                  <td className="mono text-[12px]">{t.refCode}</td>
                  <td className="text-[12px]">{t.userName}</td>
                </tr>
              ))}
            </Table>
          </Card>
        </div>
      </div>
    </>
  );
}
