import { notFound } from "next/navigation";
import { ObjectId } from "mongodb";
import { col } from "@/db/collections";
import { fmt } from "@/components/ui";
import { PrintButton } from "@/components/PrintButton";
import { pageCtx } from "@/lib/page";

/** Batch manufacturing record: recipe, every raw material LPN and supplier batch used, checks, sign-offs, fills. */
export default async function PrintBatch({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await pageCtx();
  const { id } = await params;
  if (!ObjectId.isValid(id)) notFound();
  const c = col(ctx.db);
  const mo = await c.productionOrders.findOne({ _id: new ObjectId(id), siteId: ctx.site._id });
  if (!mo) notFound();
  const inputs = await c.genealogy.find({ refId: mo._id, kind: "CONSUME" }).sort({ at: 1 }).toArray();
  const lots = await c.lots.find({ _id: { $in: inputs.map((i) => i.inputLotId) } }).toArray();
  const tz = ctx.site.timezone;
  return (
    <div className="doc-page">
      <div className="no-print mb-4">
        <PrintButton />
      </div>
      <h1>Batch record {mo.bulkLotCode ?? mo.code}</h1>
      <p>
        {ctx.site.name} · production order {mo.code} · status {mo.status} · printed {fmt.dateTime(new Date(), tz)}
      </p>
      <table>
        <tbody>
          <tr>
            <th>Product</th>
            <td>
              {mo.productItemName} ({mo.productItemCode})
            </td>
            <th>Recipe</th>
            <td>
              {mo.recipeCode} v{mo.recipeVersion}
            </td>
          </tr>
          <tr>
            <th>Planned</th>
            <td>{fmt.qty(mo.plannedQty, mo.uom)}</td>
            <th>Actual</th>
            <td>{fmt.qty(mo.actualQty, mo.uom)}</td>
          </tr>
          <tr>
            <th>Tank</th>
            <td>{mo.tankCode}</td>
            <th>Planned date</th>
            <td>{fmt.date(mo.plannedDate, tz)}</td>
          </tr>
        </tbody>
      </table>
      <h2>Materials</h2>
      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>Component</th>
            <th>Required</th>
            <th>Added</th>
            <th>Tolerance</th>
          </tr>
        </thead>
        <tbody>
          {mo.lines.map((l) => (
            <tr key={l.seq}>
              <td>{l.seq}</td>
              <td>
                {l.itemName} ({l.itemCode})
              </td>
              <td>{fmt.qty(l.requiredQty, l.uom)}</td>
              <td>{fmt.qty(l.consumedQty, l.uom)}</td>
              <td>±{l.tolerancePct}%</td>
            </tr>
          ))}
        </tbody>
      </table>
      <h2>Raw material traceability</h2>
      <table>
        <thead>
          <tr>
            <th>Time</th>
            <th>LPN</th>
            <th>Item</th>
            <th>AT batch</th>
            <th>Supplier</th>
            <th>Supplier batch</th>
            <th>PO</th>
            <th>Qty</th>
          </tr>
        </thead>
        <tbody>
          {inputs.map((g) => {
            const lot = lots.find((x) => x._id.equals(g.inputLotId));
            return (
              <tr key={g._id.toHexString()}>
                <td>{fmt.dateTime(g.at, tz)}</td>
                <td>{g.inputLpnCode}</td>
                <td>{g.inputItemCode}</td>
                <td>{g.inputLotCode}</td>
                <td>{lot?.supplierName}</td>
                <td>{lot?.supplierBatch}</td>
                <td>{lot?.poNumber}</td>
                <td>{fmt.qty(g.qty, g.uom)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <h2>In-process checks</h2>
      <table>
        <thead>
          <tr>
            <th>Check</th>
            <th>Limits</th>
            <th>Result</th>
            <th>Pass</th>
            <th>By</th>
          </tr>
        </thead>
        <tbody>
          {mo.checks.map((ch) => (
            <tr key={ch.code}>
              <td>{ch.name}</td>
              <td>{ch.lower != null || ch.upper != null ? `${ch.lower ?? "-"} to ${ch.upper ?? "-"} ${ch.unit}` : ch.expectedText}</td>
              <td>{ch.value ?? ch.text ?? "-"}</td>
              <td>{ch.pass === null ? "-" : ch.pass ? "Yes" : "NO"}</td>
              <td>{ch.by ? `${ch.by}, ${fmt.dateTime(ch.at, tz)}` : ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <h2>Filling</h2>
      <table>
        <thead>
          <tr>
            <th>Time</th>
            <th>Product</th>
            <th>Containers</th>
            <th>Qty</th>
            <th>By</th>
          </tr>
        </thead>
        <tbody>
          {mo.fills.map((f, i) => (
            <tr key={i}>
              <td>{fmt.dateTime(f.at, tz)}</td>
              <td>{f.fgItemCode}</td>
              <td>
                {f.units} × {f.containerCode}
              </td>
              <td>{fmt.qty(f.qty, mo.uom)}</td>
              <td>{f.by}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {(mo.deviations ?? []).length > 0 && (
        <>
          <h2>Deviations</h2>
          <table>
            <thead>
              <tr>
                <th>Stage</th>
                <th>Reason</th>
                <th>What was let through</th>
                <th>Note</th>
                <th>Approved by (e-signature)</th>
              </tr>
            </thead>
            <tbody>
              {mo.deviations!.map((d, i) => (
                <tr key={i}>
                  <td>{d.stage === "SIGN_OFF" ? "Operator sign-off" : "Supervisor verify"}</td>
                  <td>
                    {d.reasonCode}
                    <div>{d.reasonText}</div>
                  </td>
                  <td>{d.items.join("; ")}</td>
                  <td>{d.note}</td>
                  <td>
                    {d.approvedBy.name}, {fmt.dateTime(d.at, tz)}
                    {d.fourEyesWaived && <div>Four-eyes check waived</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      <h2>Sign-off</h2>
      <table>
        <tbody>
          <tr>
            <th>Operator</th>
            <td>{mo.operatorSignOff ? `${mo.operatorSignOff.name}, ${fmt.dateTime(mo.operatorSignOff.at, tz)}` : ""}</td>
            <th>Supervisor (e-signature)</th>
            <td>{mo.supervisorVerification ? `${mo.supervisorVerification.name}, ${fmt.dateTime(mo.supervisorVerification.at, tz)}` : ""}</td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}
