/**
 * Production deviations: a supervisor lets a step through although something is missing or out
 * of specification (a material short, a check failed or could not be done, no second person to
 * verify). Every deviation needs a reason code and a note, and is signed with the approving
 * supervisor's password. It is kept on the order and printed on the batch record.
 */
import type { ClientSession } from "mongodb";
import { col } from "@/db/collections";
import type { MoDeviation, Stamp, UserDoc } from "@/db/types";
import { can } from "@/lib/auth/permissions";
import { fakeVerify, verifyPassword } from "@/lib/auth/passwords";
import { blocked, bump } from "@/lib/auth/sessions";
import { DomainError, stamp, type Ctx } from "./context";

/** Built-in reasons. Admin can add more under Reason codes, category DEVIATION. */
export const DEVIATION_REASONS: { code: string; description: string }[] = [
  { code: "MATERIAL_SHORT", description: "Material short or not available" },
  { code: "OUT_OF_SPEC_ACCEPTED", description: "Result out of specification, accepted" },
  { code: "CHECK_NOT_POSSIBLE", description: "Check could not be done (instrument or sample)" },
  { code: "RECIPE_ADJUSTED", description: "Recipe adjusted on the floor" },
  { code: "QC_REFERRAL", description: "Referred to QC for a decision" },
  { code: "NO_SECOND_PERSON", description: "No second person available to verify" },
  { code: "OTHER", description: "Other (explain in the note)" },
];

export interface OverrideInput {
  reasonCode?: string | null;
  note?: string | null;
  /** The approving supervisor. Blank means the signed-in user approves. */
  supervisorUsername?: string | null;
  supervisorPassword?: string | null;
}

export function wantsOverride(o: OverrideInput | null | undefined): o is OverrideInput {
  return !!o && !!(o.reasonCode || o.note || o.supervisorPassword);
}

export async function deviationReasons(ctx: Ctx): Promise<{ code: string; description: string }[]> {
  const rows = await col(ctx.db).reasonCodes.find({ category: "DEVIATION", active: true }).sort({ code: 1 }).toArray();
  return rows.length ? rows.map((r) => ({ code: r.code, description: r.description })) : DEVIATION_REASONS;
}

/** Checks the password of the supervisor who approves, and that they hold production.override. */
async function approver(ctx: Ctx, input: OverrideInput, session?: ClientSession): Promise<Stamp> {
  const c = col(ctx.db);
  const username = input.supervisorUsername?.trim().toLowerCase() || ctx.user.username;
  const key = `override:${ctx.user._id.toHexString()}`;
  if (await blocked(ctx.db, key, 5)) throw new DomainError("THROTTLED", "Too many wrong passwords. Try again in 15 minutes.", 429);
  const user: UserDoc | null = await c.users.findOne({ username, active: true }, { session });
  const ok = user ? await verifyPassword(input.supervisorPassword ?? "", user.passwordHash) : (await fakeVerify(), false);
  if (!user || !ok) {
    await bump(ctx.db, key);
    throw new DomainError("SIGNATURE", "The supervisor's username or password is not correct", 401);
  }
  const atSite = user.allSites || user.siteIds.some((s) => s.equals(ctx.site._id));
  if (!can(user.role, "production.override") || !atSite) {
    throw new DomainError("NOT_ALLOWED", `${user.name} may not approve production deviations at this site`, 403);
  }
  return { userId: user._id, name: user.name, at: new Date() };
}

/** Validates the reason and note, signs it, and returns the deviation to store. */
export async function buildDeviation(
  ctx: Ctx,
  input: OverrideInput,
  what: { stage: MoDeviation["stage"]; items: string[]; checkCodes: string[]; fourEyesWaived: boolean },
  session?: ClientSession,
): Promise<MoDeviation> {
  const reasons = await deviationReasons(ctx);
  const reason = reasons.find((r) => r.code === input.reasonCode);
  if (!reason) throw new DomainError("REASON", "Choose a deviation reason");
  const note = input.note?.trim() ?? "";
  if (note.length < 5) throw new DomainError("REASON", "Explain the deviation in the note");
  if (note.length > 1000) throw new DomainError("REASON", "Keep the note under 1000 characters");
  const approvedBy = await approver(ctx, input, session);
  return {
    at: new Date(),
    stage: what.stage,
    reasonCode: reason.code,
    reasonText: reason.description,
    note,
    items: what.items,
    checkCodes: what.checkCodes,
    fourEyesWaived: what.fourEyesWaived,
    approvedBy,
    recordedBy: stamp(ctx),
  };
}
