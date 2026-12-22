import Link from "next/link";
import { notFound } from "next/navigation";
import { ObjectId } from "mongodb";
import { Printer } from "lucide-react";
import { col } from "@/db/collections";
import { Action } from "@/components/forms";
import { ScanBox } from "@/components/ScanBox";
import { Card, fmt, KV, PageHeader, Pill, Table } from "@/components/ui";
import { can } from "@/lib/auth/permissions";
import { pageCtxWith } from "@/lib/page";
import { siteSettings } from "@/domain/context";
import { deviationReasons } from "@/domain/deviations";
import { stagedForFilter } from "@/domain/staging";
import { signOffProblems, verifyProblems } from "@/domain/production";

const STEPS = ["PLANNED", "RELEASED", "IN_PROGRESS", "MIXED", "VERIFIED", "FILLING", "COMPLETED"];
const STEP_LABEL: Record<string, string> = { PLANNED: "Planned", RELEASED: "Picking", IN_PROGRESS: "Mixing", MIXED: "Signed off", VERIFIED: "Verified", FILLING: "Filling", COMPLETED: "Completed" };

export default async function MoPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await pageCtxWith(["production.plan", "production.execute", "production.verify"]);
  const { id } = await params;
  if (!ObjectId.isValid(id)) notFound();
  const c = col(ctx.db);
  const mo = await c.productionOrders.findOne({ _id: new ObjectId(id), siteId: ctx.site._id });
  if (!mo) notFound();
  const [tasks, inputs, fgItems, fillLpns, staged] = await Promise.all([
    c.tasks.find({ refId: mo._id, type: "PICK" }).sort({ createdAt: 1 }).toArray(),
    c.genealogy.find({ refId: mo._id, kind: "CONSUME" }).sort({ at: 1 }).toArray(),
    c.items.find({ type: "FG", bulkItemId: mo.productItemId, active: true }).toArray(),
    c.lpns.find({ _id: { $in: mo.fills.flatMap((f) => f.lpnIds) } }).sort({ code: 1 }).toArray(),
    c.lpns.find(stagedForFilter(mo._id)).toArray(),
  ]);
  const [settings, reasons] = await Promise.all([siteSettings(ctx), deviationReasons(ctx)]);
  const lots = await c.lots.find({ _id: { $in: inputs.map((i) => i.inputLotId) } }, { projection: { supplierBatch: 1, supplierName: 1 } }).toArray();
  const role = ctx.user.role;
  const tz = ctx.site.timezone;
  const s = mo.status;
  const stepIdx = STEPS.indexOf(s);
  const exec = can(role, "production.execute");
  const canOverride = can(role, "production.override");
  const reasonOptions = reasons.map((r) => ({ value: r.code, label: `${r.code.replace(/_/g, " ")}: ${r.description}` }));
  const so = signOffProblems(mo, settings.consumeTolerancePct);
  const soItems = [
    ...so.missing.map((l) => `${l.itemName}: ${+(l.requiredQty - l.consumedQty).toFixed(3)} ${l.uom} not added`),
    ...so.unchecked.map((ch) => `${ch.name} not recorded`),
    ...so.failed.map((ch) => `${ch.name} ${ch.value ?? ch.text} out of specification`),
  ];
  const soBlocked = so.missing.length > 0 || so.unchecked.length > 0;
  const vp = verifyProblems(mo, ctx.user._id);
  const vItems = [...(vp.fourEyes ? ["You signed off this batch yourself: verifying it too waives the four-eyes check"] : []), ...vp.failed.map((ch) => `${ch.name} ${ch.value ?? ch.text} out of specification`)];
  const deviationIntro = (items: string[], text: string) => (
    <div className="space-y-2">
      <ul className="list-disc rounded-md bg-[#fbf1dc] py-2 pl-7 pr-3 text-[13px] font-semibold text-ink-800">
        {items.map((x) => (
          <li key={x}>{x}</li>
        ))}
      </ul>
      <p>{text}</p>
    </div>
  );
  return (
    <>
      <PageHeader
        crumbs={[{ href: "/production", label: "Production" }]}
        title={
          <span className="flex flex-wrap items-center gap-2">
            <span className="mono">{mo.code}</span> <Pill value={s} />
          </span>
        }
        subtitle={`${mo.productItemName} · ${fmt.qty(mo.actualQty ?? mo.plannedQty, mo.uom)} in ${mo.tankCode} · recipe ${mo.recipeCode} v${mo.recipeVersion}`}
        actions={
          <>
            <a className="btn btn-ghost" href={`/print/batch/${mo._id}`} target="_blank" rel="noreferrer">
              <Printer size={15} /> Batch record
            </a>
            {tasks.length > 0 && (
              <a className="btn btn-ghost" href={`/print/picking/${mo._id}`} target="_blank" rel="noreferrer">
                <Printer size={15} /> Picking slip
              </a>
            )}
            {s === "PLANNED" && can(role, "production.plan") && (
              <Action label="Release to floor" className="btn btn-primary" url={`/api/production/${mo._id}/release`} confirm="Allocate released stock (FEFO) and create pick tasks to staging?" success="{tasks} pick tasks created for the warehouse. They are on Tasks and the scanner's Pick screen." successLink={{ label: "Print picking slip", href: `/print/picking/${mo._id}` }} />
            )}
            {["RELEASED", "IN_PROGRESS"].includes(s) && mo.shortages.length > 0 && can(role, "production.plan") && (
              <Action
                label="Allocate shortages"
                className="btn btn-primary"
                url={`/api/production/${mo._id}/release`}
                confirm="Allocate stock QC has released since, first expiry first, and create pick tasks to staging for what is still short?"
                success="{tasks} pick tasks created for the warehouse. They are on Tasks and the scanner's Pick screen."
                successLink={{ label: "Print picking slip", href: `/print/picking/${mo._id}` }}
              />
            )}
            {["PLANNED", "RELEASED"].includes(s) && can(role, "production.plan") && (
              <Action label="Cancel order" danger url={`/api/production/${mo._id}/cancel`} fields={[{ name: "reason", label: "Reason", type: "textarea", required: true }]} submitLabel="Cancel order" />
            )}
            {s === "IN_PROGRESS" && exec && soItems.length > 0 && (
              <Action
                label="Sign off with deviation"
                className={soBlocked ? "btn btn-primary" : "btn btn-ghost"}
                url={`/api/production/${mo._id}/signoff`}
                wide
                intro={deviationIntro(soItems, "A supervisor approves letting this through. It is recorded as a deviation on the batch record, with the reason and the supervisor's e-signature.")}
                fields={[
                  { name: "actualQty", label: `Final batch volume (${mo.uom})`, type: "number", required: true, step: "any", min: 0, defaultValue: mo.plannedQty },
                  { name: "reasonCode", label: "Deviation reason", type: "select", required: true, options: reasonOptions },
                  { name: "note", label: "Note: what happened and what was decided", type: "textarea", required: true },
                  { name: "supervisorUsername", label: "Approving supervisor's username", type: "text", required: true, defaultValue: canOverride ? ctx.user.username : "" },
                  { name: "supervisorPassword", label: "Supervisor's password (e-signature)", type: "password", required: true },
                ]}
                submitLabel="Sign off with deviation"
              />
            )}
            {s === "IN_PROGRESS" && exec && !soBlocked && (
              <Action
                label="Operator sign-off"
                className="btn btn-primary"
                url={`/api/production/${mo._id}/signoff`}
                intro="Confirm every component is in and every in-process check is recorded."
                fields={[{ name: "actualQty", label: `Final batch volume (${mo.uom})`, type: "number", required: true, step: "any", min: 0, defaultValue: mo.plannedQty }]}
                submitLabel="Sign off"
              />
            )}
            {s === "MIXED" && can(role, "production.verify") && canOverride && vItems.length > 0 && (
              <Action
                label="Verify with deviation"
                className="btn btn-primary"
                url={`/api/production/${mo._id}/verify`}
                wide
                intro={deviationIntro(vItems, "You can let this through as a deviation. The reason, note and your e-signature are recorded on the batch record.")}
                fields={[
                  { name: "reasonCode", label: "Deviation reason", type: "select", required: true, options: reasonOptions, defaultValue: vp.fourEyes && !vp.failed.length ? "NO_SECOND_PERSON" : undefined },
                  { name: "note", label: "Note: why this is acceptable", type: "textarea", required: true },
                  { name: "password", label: "Your password (e-signature)", type: "password", required: true },
                ]}
                submitLabel="Verify with deviation"
              />
            )}
            {s === "MIXED" && can(role, "production.verify") && !(canOverride && vItems.length > 0) && (
              <Action
                label="Supervisor verify"
                className="btn btn-primary"
                url={`/api/production/${mo._id}/verify`}
                intro="The verifier must be a different person from the operator who signed off. Your password is the signature."
                fields={[{ name: "password", label: "Your password", type: "password", required: true }]}
                submitLabel="Verify"
              />
            )}
            {["VERIFIED", "FILLING"].includes(s) && exec && (
              <Action
                label="Fill containers"
                className="btn btn-primary"
                url={`/api/production/${mo._id}/fill`}
                intro="Creates finished-goods LPNs with the bulk batch number, in QUARANTINE until QC releases them."
                fields={[
                  { name: "fgItemId", label: "Finished product", type: "select", required: true, options: fgItems.map((f) => ({ value: f._id.toHexString(), label: `${f.name} (${f.packSize} ${mo.uom} each)` })) },
                  { name: "units", label: "Containers filled", type: "number", required: true, min: 1 },
                  { name: "unitsPerLpn", label: "Containers per pallet LPN (blank = product default)", type: "number", min: 1 },
                ]}
                submitLabel="Record fill"
                success="{units} filled into {fgLotCode}: LPNs {lpnCodes}"
              />
            )}
            {s === "FILLING" && can(role, "production.verify") && (
              <Action label="Complete order" url={`/api/production/${mo._id}/complete`} intro="Anything left in the tank is written off as process loss." fields={[{ name: "note", label: "Note", type: "text" }]} submitLabel="Complete" />
            )}
          </>
        }
      />
      <ol className="mb-4 flex flex-wrap gap-1">
        {STEPS.map((st, i) => (
          <li key={st} className={`rounded-full px-3 py-1 text-[12px] font-bold ${s === "CANCELLED" ? "bg-ink-100 text-ink-400" : i < stepIdx ? "bg-brand-100 text-brand-800" : i === stepIdx ? "bg-brand text-white" : "bg-ink-100 text-ink-600"}`}>
            {i + 1}. {STEP_LABEL[st]}
          </li>
        ))}
      </ol>
      <div className="grid gap-4 xl:grid-cols-[1fr_340px]">
        <div className="space-y-4">
          {["RELEASED", "IN_PROGRESS"].includes(s) && exec && (
            <Card title={`Scan materials into ${mo.tankCode}`}>
              <ScanBox
                url={`/api/production/${mo._id}/consume`}
                label="Bag label or LPN being added to the tank"
                placeholder="Scan bag or LPN"
                qtyLabel="Qty added (blank = one bag)"
                describe="{qty} {uom} from {lpnCode} into {bulkLotCode}. {lineConsumed} of {lineRequired} {uom} added."
              />
              <p className="mt-2 text-[12px] text-ink-600">Scan the label on each bag as it goes in (one bag per scan), or scan the pallet label and enter the quantity. The QC gate checks every scan: quarantined, held, rejected or expired material is refused and logged, and so is anything not in this recipe.</p>
            </Card>
          )}
          <Card title="Materials" pad={false}>
            <Table head={["#", "Component", "Required", "Allocated", "Picked", "In tank", "Tol."]}>
              {mo.lines.map((l) => {
                const pct = l.requiredQty ? (l.consumedQty / l.requiredQty) * 100 : 0;
                return (
                  <tr key={l.seq}>
                    <td>{l.seq}</td>
                    <td>
                      {l.itemName}
                      <div className="mono text-[11px] text-ink-600">{l.itemCode}</div>
                    </td>
                    <td className="num">{fmt.qty(l.requiredQty, l.uom)}</td>
                    <td className="num">{fmt.qty(l.allocatedQty)}</td>
                    <td className="num">{fmt.qty(l.pickedQty)}</td>
                    <td className="num">
                      <span className={pct >= 100 - l.tolerancePct ? "font-semibold text-brand" : ""}>{fmt.qty(l.consumedQty)}</span>
                      <div className="mt-1 h-1.5 w-24 rounded bg-ink-100">
                        <div className="h-full rounded bg-brand" style={{ width: `${Math.min(100, pct)}%` }} />
                      </div>
                    </td>
                    <td className="num">±{l.tolerancePct}%</td>
                  </tr>
                );
              })}
            </Table>
            {mo.shortages.length > 0 && <p className="p-3 text-[13px] font-semibold text-danger">Short of released stock: {mo.shortages.map((x) => `${x.itemCode} ${x.short} ${x.uom}`).join(", ")}. Once QC releases more stock, press Allocate shortages to create its pick tasks.</p>}
          </Card>
          {mo.checks.length > 0 && (
            <Card title="In-process checks" pad={false}>
              <Table head={["Check", "Limits", "Result", "By", ""]}>
                {mo.checks.map((ch) => (
                  <tr key={ch.code}>
                    <td>{ch.name}</td>
                    <td className="num">{ch.lower != null || ch.upper != null ? `${ch.lower ?? "-"} to ${ch.upper ?? "-"} ${ch.unit}` : ch.expectedText}</td>
                    <td>
                      {ch.value ?? ch.text ?? "-"} {ch.pass !== null && <Pill value={ch.pass ? "PASS" : "FAIL"} tone={ch.pass ? "ok" : "danger"} />}
                    </td>
                    <td className="text-[12px]">{ch.by ? `${ch.by}, ${fmt.dateTime(ch.at, tz)}` : ""}</td>
                    <td>
                      {["IN_PROGRESS", "MIXED"].includes(s) && exec && (
                        <Action
                          label="Record"
                          className="btn btn-sm btn-ghost"
                          url={`/api/production/${mo._id}/check`}
                          body={{ code: ch.code }}
                          fields={ch.lower != null || ch.upper != null ? [{ name: "value", label: ch.unit ? `${ch.name} (${ch.unit})` : ch.name, type: "number", required: true, step: "any" }] : [{ name: "text", label: `${ch.name}: expected "${ch.expectedText}" (or type PASS)`, type: "text", required: true }]}
                          submitLabel="Save"
                        />
                      )}
                    </td>
                  </tr>
                ))}
              </Table>
            </Card>
          )}
          {(mo.deviations ?? []).length > 0 && (
            <Card title="Deviations" pad={false}>
              <Table head={["Stage", "Reason", "What was let through", "Approved by"]}>
                {mo.deviations!.map((d, i) => (
                  <tr key={i}>
                    <td className="text-[12px]">{d.stage === "SIGN_OFF" ? "Operator sign-off" : "Supervisor verify"}</td>
                    <td>
                      <Pill value={d.reasonCode} tone="warn" />
                      <div className="mt-1 text-[12px] text-ink-600">{d.note}</div>
                    </td>
                    <td className="text-[12px]">{d.items.join("; ")}</td>
                    <td className="text-[12px]">
                      {d.approvedBy.name}, {fmt.dateTime(d.at, tz)}
                      {d.fourEyesWaived && <div className="font-semibold text-warn">Four-eyes waived</div>}
                    </td>
                  </tr>
                ))}
              </Table>
            </Card>
          )}
          <Card title="Traceability: what went into this batch" pad={false}>
            <Table head={["LPN", "Item", "AT batch", "Supplier batch", "Qty", "When"]} empty="Nothing consumed yet">
              {inputs.map((g) => {
                const lot = lots.find((x) => x._id.equals(g.inputLotId));
                return (
                  <tr key={g._id.toHexString()}>
                    <td>
                      <Link className="link mono" href={`/inventory/lpns/${g.inputLpnCode}`}>
                        {g.inputLpnCode}
                      </Link>
                    </td>
                    <td className="mono">{g.inputItemCode}</td>
                    <td>
                      <Link className="link mono" href={`/inventory/lots/${g.inputLotId}`}>
                        {g.inputLotCode}
                      </Link>
                    </td>
                    <td className="text-[12px]">
                      {lot?.supplierName} <span className="mono">{lot?.supplierBatch}</span>
                    </td>
                    <td className="num">{fmt.qty(g.qty, g.uom)}</td>
                    <td className="text-[12px]">{fmt.dateTime(g.at, tz)}</td>
                  </tr>
                );
              })}
            </Table>
          </Card>
          {mo.fills.length > 0 && (
            <Card
              title="Filled"
              actions={
                <a className="btn btn-sm btn-ghost" href={`/print/labels?mo=${mo._id}`} target="_blank" rel="noreferrer">
                  <Printer size={14} /> FG labels
                </a>
              }
              pad={false}
            >
              <Table head={["When", "Product", "Containers", "Qty", "LPNs"]}>
                {mo.fills.map((f, i) => (
                  <tr key={i}>
                    <td className="text-[12px]">
                      {fmt.dateTime(f.at, tz)} {f.by}
                    </td>
                    <td className="mono">{f.fgItemCode}</td>
                    <td className="num">
                      {f.units} × {f.containerCode}
                    </td>
                    <td className="num">{fmt.qty(f.qty, mo.uom)}</td>
                    <td className="text-[12px]">
                      {fillLpns
                        .filter((l) => f.lpnIds.some((x) => x.equals(l._id)))
                        .map((l) => (
                          <Link key={l.code} className="link mono mr-2" href={`/inventory/lpns/${l.code}`}>
                            {l.code}
                          </Link>
                        ))}
                    </td>
                  </tr>
                ))}
              </Table>
            </Card>
          )}
        </div>
        <div className="space-y-4">
          <Card title="Order">
            <KV
              items={[
                ["Planned date", fmt.date(mo.plannedDate, tz)],
                ["Tank", <Link key="t" className="link mono" href={`/inventory/locations/${mo.tankCode}`}>{mo.tankCode}</Link>],
                ["Staging", mo.stagingCode],
                ["Bulk batch", mo.bulkLotId ? <Link key="b" className="link mono" href={`/inventory/lots/${mo.bulkLotId}`}>{mo.bulkLotCode}</Link> : null],
                ["Planned", fmt.qty(mo.plannedQty, mo.uom)],
                ["Actual", fmt.qty(mo.actualQty, mo.uom)],
                ["Operator sign-off", mo.operatorSignOff ? `${mo.operatorSignOff.name}, ${fmt.dateTime(mo.operatorSignOff.at, tz)}` : null],
                ["Supervisor verified", mo.supervisorVerification ? `${mo.supervisorVerification.name}, ${fmt.dateTime(mo.supervisorVerification.at, tz)}` : null],
                ["Staged now", staged.length ? staged.map((l) => l.code).join(", ") : null],
                ["Notes", mo.notes],
              ]}
            />
          </Card>
          {tasks.length > 0 && (
            <Card title="Pick tasks" pad={false}>
              <Table head={["Task", "Item", "Qty", "Status"]}>
                {tasks.map((t) => (
                  <tr key={t._id.toHexString()}>
                    <td className="mono text-[12px]">
                      {t.code}
                      <div>{t.lpnCode}</div>
                      {t.fromLocationCode && <div className="text-ink-600">from {t.fromLocationCode}</div>}
                    </td>
                    <td className="text-[12px]">{t.itemName}</td>
                    <td className="num">{fmt.qty(t.qty)}</td>
                    <td>
                      <Pill value={t.status} />
                    </td>
                  </tr>
                ))}
              </Table>
            </Card>
          )}
          <Card title="History">
            <ol className="space-y-2 text-[13px]">
              {[...mo.events].reverse().map((e, i) => (
                <li key={i}>
                  <Pill value={e.status} /> <span className="text-ink-600">{fmt.dateTime(e.at, tz)}</span> {e.by}
                  {e.note && <div className="text-[12px] text-ink-600">{e.note}</div>}
                </li>
              ))}
            </ol>
          </Card>
        </div>
      </div>
    </>
  );
}
