import Link from "next/link";
import { notFound } from "next/navigation";
import { ObjectId } from "mongodb";
import { Printer } from "lucide-react";
import { col } from "@/db/collections";
import { Card, fmt, KV, PageHeader, Pill, Table } from "@/components/ui";
import { pageCtx } from "@/lib/page";

export default async function ReceiptPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await pageCtx();
  const { id } = await params;
  if (!ObjectId.isValid(id)) notFound();
  const c = col(ctx.db);
  const r = await c.receipts.findOne({ _id: new ObjectId(id), siteId: ctx.site._id });
  if (!r) notFound();
  const lpnIds = r.lines.flatMap((l) => l.lpnIds);
  const [lpns, lots, inspections] = await Promise.all([
    c.lpns.find({ _id: { $in: lpnIds } }).sort({ code: 1 }).toArray(),
    c.lots.find({ _id: { $in: r.lines.map((l) => l.lotId) } }).toArray(),
    c.inspections.find({ lotId: { $in: r.lines.map((l) => l.lotId) } }).toArray(),
  ]);
  const yes = (b: boolean) => (b ? <Pill value="YES" tone="ok" /> : <Pill value="NO" tone="danger" />);
  return (
    <>
      <PageHeader
        crumbs={[{ href: "/receiving", label: "Receiving" }]}
        title={<span className="mono">{r.code}</span>}
        subtitle={`Goods receipt · ${r.supplierName}`}
        actions={
          <>
            <a className="btn btn-primary" href={`/print/labels?receipt=${r._id}`} target="_blank" rel="noreferrer">
              <Printer size={15} /> Print labels
            </a>
            <a className="btn btn-ghost" href={`/print/labels?receiptBags=${r._id}`} target="_blank" rel="noreferrer">
              <Printer size={15} /> Bag labels
            </a>
            <a className="btn btn-ghost" href={`/api/labels/zpl?receipt=${r._id}`}>
              ZPL
            </a>
          </>
        }
      />
      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="Delivery">
          <KV
            items={[
              ["PO", r.poId ? <Link key="po" className="link mono" href={`/orders/${r.poId}`}>{r.poNumber}</Link> : `None: ${r.unplannedReason}`],
              ["Supplier", r.supplierName],
              ["Delivery note", <span key="dn" className="mono">{r.deliveryNote}</span>],
              ["Vehicle", r.vehicleRef],
              ["Container", r.containerNo],
              ["Received by", `${r.receivedBy.name}, ${fmt.dateTime(r.createdAt, ctx.site.timezone)}`],
              ["Delivery note matches", yes(r.checks.deliveryNoteMatch)],
              ["Product matches", yes(r.checks.productMatch)],
              ["Supplier matches", yes(r.checks.supplierMatch)],
              ["Notes", r.notes],
            ]}
          />
        </Card>
        <Card title="Batches" className="lg:col-span-2" pad={false}>
          <Table head={["Item", "AT batch", "Supplier batch", "Qty", "COA", "QC", "Inspection"]}>
            {r.lines.map((l) => {
              const lot = lots.find((x) => x._id.equals(l.lotId));
              const insp = inspections.find((x) => x.lotId.equals(l.lotId));
              return (
                <tr key={l.lineNo}>
                  <td>
                    {l.itemName}
                    <div className="mono text-[11px] text-ink-600">{l.itemCode}</div>
                  </td>
                  <td>
                    <Link className="link mono" href={`/inventory/lots/${l.lotId}`}>
                      {l.lotCode}
                    </Link>
                  </td>
                  <td className="mono">{l.supplierBatch}</td>
                  <td className="num">{fmt.qty(l.qty, l.uom)}</td>
                  <td>{l.coaReceived ? "Yes" : <span className="font-semibold text-[#8a5800]">No</span>}</td>
                  <td>
                    <Pill value={lot?.qcStatus} />
                  </td>
                  <td>{insp ? <Link className="link mono" href={`/quality/inspections/${insp._id}`}>{insp.code}</Link> : "-"}</td>
                </tr>
              );
            })}
          </Table>
        </Card>
        <Card title={`LPNs (${lpns.length})`} className="lg:col-span-3" pad={false}>
          <Table head={["LPN", "Item", "Batch", "Qty", "Packaging", "Location", "Status", "QC"]}>
            {lpns.map((l) => (
              <tr key={l._id.toHexString()}>
                <td>
                  <Link className="link mono" href={`/inventory/lpns/${l.code}`}>
                    {l.code}
                  </Link>
                </td>
                <td>{l.itemName}</td>
                <td className="mono">{l.lotCode}</td>
                <td className="num">{fmt.qty(l.qty, l.uom)}</td>
                <td>{l.containerCode ? `${l.units ? `${l.units} × ` : ""}${l.containerCode}` : "-"}</td>
                <td className="mono">{l.locationCode}</td>
                <td>
                  <Pill value={l.status} />
                </td>
                <td>
                  <Pill value={l.qcStatus} />
                </td>
              </tr>
            ))}
          </Table>
        </Card>
      </div>
    </>
  );
}
