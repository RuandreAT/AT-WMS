import { notFound } from "next/navigation";
import { ObjectId } from "mongodb";
import { col } from "@/db/collections";
import { fmt } from "@/components/ui";
import { PrintButton } from "@/components/PrintButton";
import { pageCtx } from "@/lib/page";

/**
 * Picking slip for a production order: every pallet the warehouse has to bring from storage to
 * the order's staging location, in walking order. Printed when the order is released; the scanner
 * confirms each pick, so this is the paper copy for the picker and the staging check.
 */
export default async function PrintPicking({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await pageCtx();
  const { id } = await params;
  if (!ObjectId.isValid(id)) notFound();
  const c = col(ctx.db);
  const mo = await c.productionOrders.findOne({ _id: new ObjectId(id), siteId: ctx.site._id });
  if (!mo) notFound();
  const tasks = await c.tasks.find({ refId: mo._id, type: "PICK", status: { $ne: "CANCELLED" } }).toArray();
  const [locations, lpns, lots, items] = await Promise.all([
    c.locations.find({ _id: { $in: tasks.flatMap((t) => (t.fromLocationId ? [t.fromLocationId] : [])) } }, { projection: { sequence: 1 } }).toArray(),
    c.lpns.find({ _id: { $in: tasks.flatMap((t) => (t.lpnId ? [t.lpnId] : [])) } }, { projection: { qty: 1, uom: 1, units: 1 } }).toArray(),
    c.lots.find({ _id: { $in: tasks.flatMap((t) => (t.lotId ? [t.lotId] : [])) } }, { projection: { expiryDate: 1 } }).toArray(),
    c.items.find({ _id: { $in: tasks.flatMap((t) => (t.itemId ? [t.itemId] : [])) } }, { projection: { dgGroup: 1, dgClass: 1, unNumber: 1 } }).toArray(),
  ]);
  const seq = new Map(locations.map((l) => [l._id.toHexString(), l.sequence]));
  const lpnBy = new Map(lpns.map((l) => [l._id.toHexString(), l]));
  const lotBy = new Map(lots.map((l) => [l._id.toHexString(), l]));
  const itemBy = new Map(items.map((i) => [i._id.toHexString(), i]));
  // Walking order: by the from-location's sequence, then line number, so the picker goes round once.
  const rows = [...tasks].sort((a, b) => {
    const sa = (a.fromLocationId && seq.get(a.fromLocationId.toHexString())) ?? Number.MAX_SAFE_INTEGER;
    const sb = (b.fromLocationId && seq.get(b.fromLocationId.toHexString())) ?? Number.MAX_SAFE_INTEGER;
    return sa - sb || (a.refLineNo ?? 0) - (b.refLineNo ?? 0) || a.code.localeCompare(b.code);
  });
  const open = rows.filter((t) => t.status !== "DONE").length;
  const tz = ctx.site.timezone;
  const released = [...mo.events].reverse().find((e) => e.status === "RELEASED");
  return (
    <div className="doc-page">
      <div className="no-print mb-4 flex items-center gap-3">
        <PrintButton label="Print picking slip" />
        <span className="text-[12px] text-ink-600">Pick on the scanner (Pick) where you can: each scan is checked against QC and this order.</span>
      </div>
      <h1>Picking slip {mo.code}</h1>
      <p>
        {ctx.site.name} · printed {fmt.dateTime(new Date(), tz)} · {rows.length} pallet{rows.length === 1 ? "" : "s"}, {open} still to pick
      </p>
      <table>
        <tbody>
          <tr>
            <th>Product</th>
            <td>
              {mo.productItemName} ({mo.productItemCode}), {fmt.qty(mo.plannedQty, mo.uom)}
            </td>
            <th>Planned date</th>
            <td>{fmt.date(mo.plannedDate, tz)}</td>
          </tr>
          <tr>
            <th>Deliver to</th>
            <td>
              <strong>{mo.stagingCode}</strong> (staging for {mo.tankCode})
            </td>
            <th>Released</th>
            <td>{released ? `${fmt.dateTime(released.at, tz)}, ${released.by}` : "-"}</td>
          </tr>
        </tbody>
      </table>
      <h2>Pallets to pick</h2>
      {rows.length ? (
        <table>
          <thead>
            <tr>
              <th style={{ width: "7mm" }}>✓</th>
              <th>From</th>
              <th>LPN</th>
              <th>Item</th>
              <th>AT batch</th>
              <th>Expiry</th>
              <th>Pick</th>
              <th>Picked</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((t) => {
              const lpn = t.lpnId ? lpnBy.get(t.lpnId.toHexString()) : undefined;
              const lot = t.lotId ? lotBy.get(t.lotId.toHexString()) : undefined;
              const item = t.itemId ? itemBy.get(t.itemId.toHexString()) : undefined;
              const dg = item && item.dgGroup !== "GENERAL" ? [item.dgClass && `Class ${item.dgClass}`, item.unNumber && (/^UN/i.test(item.unNumber) ? item.unNumber : `UN${item.unNumber}`), item.dgGroup.toLowerCase()].filter(Boolean).join(" · ") : null;
              const done = t.status === "DONE";
              // The order needs part of the pallet: the whole pallet goes to staging on its own LPN.
              const part = !done && lpn && t.qty != null && t.qty < lpn.qty - 1e-9;
              return (
                <tr key={t._id.toHexString()} style={done ? { color: "#777" } : undefined}>
                  <td style={{ textAlign: "center" }}>{done ? "✓" : ""}</td>
                  <td style={{ whiteSpace: "nowrap" }}>
                    <strong>{t.fromLocationCode}</strong>
                  </td>
                  <td style={{ whiteSpace: "nowrap", fontSize: "9pt" }}>{t.lpnCode}</td>
                  <td>
                    {t.itemName} ({t.itemCode}){dg && <div style={{ fontSize: "8pt", fontWeight: 700 }}>DG: {dg}</div>}
                  </td>
                  <td style={{ whiteSpace: "nowrap", fontSize: "9pt" }}>{t.lotCode}</td>
                  <td>{fmt.date(lot?.expiryDate, tz)}</td>
                  <td>
                    <strong>{fmt.qty(t.qty, t.uom)}</strong>
                    {part && (
                      <div style={{ fontSize: "8pt", fontWeight: 700 }}>
                        Take the whole pallet ({fmt.qty(lpn.qty, lpn.uom)}
                        {lpn.units ? `, ${lpn.units} bags` : ""}). Same LPN; the rest comes back to storage.
                      </div>
                    )}
                  </td>
                  <td>{done ? `${fmt.qty(t.qtyDone, t.uom)}, ${t.completedBy?.name ?? ""}` : ""}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : (
        <p>Nothing to pick yet: no released stock was available when the order was released.</p>
      )}
      {mo.shortages.length > 0 && (
        <>
          <h2>Not available yet</h2>
          <p>
            Short of released stock: {mo.shortages.map((s) => `${s.itemCode} ${fmt.qty(s.short, s.uom)}`).join(", ")}. These are not on this slip. Once QC releases more stock, the order needs Allocate shortages, then a new slip.
          </p>
        </>
      )}
      <h2>Sign-off</h2>
      <table>
        <tbody>
          <tr>
            <th style={{ width: "30%" }}>Picked by (name, signature)</th>
            <td style={{ height: "12mm" }} />
            <th style={{ width: "15%" }}>Date / time</th>
            <td style={{ width: "20%" }} />
          </tr>
          <tr>
            <th>Received at {mo.stagingCode} by</th>
            <td style={{ height: "12mm" }} />
            <th>Date / time</th>
            <td />
          </tr>
        </tbody>
      </table>
    </div>
  );
}
