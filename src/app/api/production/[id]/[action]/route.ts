import { body, fail, route } from "@/lib/api";
import {
  cancelProductionOrder,
  completeProductionOrder,
  consumeIntoTank,
  fillContainers,
  operatorSignOff,
  recordCheck,
  releaseProductionOrder,
  supervisorVerify,
} from "@/domain/production";
import type { Ctx } from "@/domain/context";

type B = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);
const override = (b: B) => ({ reasonCode: str(b.reasonCode), note: str(b.note), supervisorUsername: str(b.supervisorUsername), supervisorPassword: str(b.supervisorPassword) });
const ACTIONS: Record<string, (ctx: Ctx, id: string, b: B) => Promise<unknown>> = {
  release: (ctx, id) => releaseProductionOrder(ctx, id),
  consume: (ctx, id, b) => consumeIntoTank(ctx, id, { lpnCode: String(b.lpnCode ?? ""), qty: b.qty == null || b.qty === "" ? null : Number(b.qty) }),
  check: (ctx, id, b) => recordCheck(ctx, id, { code: String(b.code ?? ""), value: b.value == null || b.value === "" ? null : Number(b.value), text: (b.text as string) ?? null }),
  signoff: (ctx, id, b) => operatorSignOff(ctx, id, { actualQty: Number(b.actualQty), override: override(b) }),
  verify: (ctx, id, b) => supervisorVerify(ctx, id, { password: String(b.password ?? ""), override: override(b) }),
  fill: (ctx, id, b) => fillContainers(ctx, id, { fgItemId: String(b.fgItemId ?? ""), units: Number(b.units), unitsPerLpn: b.unitsPerLpn == null || b.unitsPerLpn === "" ? null : Number(b.unitsPerLpn) }),
  complete: (ctx, id, b) => completeProductionOrder(ctx, id, { note: (b.note as string) ?? null }),
  cancel: (ctx, id, b) => cancelProductionOrder(ctx, id, { reason: String(b.reason ?? "") }),
};

/** One route for every production step; each step checks its own permission. */
export const POST = route<{ id: string; action: string }>(async ({ ctx }, req, { id, action }) => {
  const fn = ACTIONS[action];
  if (!fn) return fail(404, "Unknown action", "NOT_FOUND");
  const b = req.headers.get("content-type")?.includes("json") ? await body<B>(req) : {};
  return (await fn(ctx, id, b)) ?? { ok: true };
}, { perm: ["production.plan", "production.execute", "production.verify"] });
