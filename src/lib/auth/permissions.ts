import type { Role } from "@/db/types";

/**
 * What each role may do. The server checks these on every request; the screens use them only
 * to hide buttons a person could not use anyway.
 *
 * Quality rule: only QC roles can change a lot's QC status (release, reject, hold).
 */
export const PERMISSIONS = [
  "po.view",
  "po.manage",
  "receive",
  "qc.inspect",
  "qc.release",
  "qc.concession",
  "hold.manage",
  "putaway",
  "move",
  "pick",
  "production.plan",
  "production.execute",
  "production.verify",
  "production.override",
  "inventory.adjust",
  "inventory.adjust.approve",
  "count",
  "count.approve",
  "ship",
  "ship.approve",
  "labels.print",
  "trace.view",
  "master.manage",
  "spec.manage",
  "users.manage",
  "audit.view",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const VIEW: Permission[] = ["po.view", "trace.view"];
const FLOOR: Permission[] = ["putaway", "move", "pick", "labels.print", "count"];

export const ROLE_PERMISSIONS: Record<Role, Permission[]> = {
  ADMIN: [...PERMISSIONS],
  SITE_MANAGER: PERMISSIONS.filter(
    (p) => !["qc.release", "qc.concession", "qc.inspect", "spec.manage", "users.manage"].includes(p),
  ) as Permission[],
  WAREHOUSE_OPERATOR: [...VIEW, ...FLOOR, "receive", "ship", "inventory.adjust"],
  QC_INSPECTOR: [...VIEW, "qc.inspect", "labels.print", "move"],
  QC_MANAGER: [...VIEW, "qc.inspect", "qc.release", "qc.concession", "hold.manage", "spec.manage", "labels.print", "move", "audit.view"],
  PRODUCTION_OPERATOR: [...VIEW, ...FLOOR, "production.execute"],
  PRODUCTION_SUPERVISOR: [...VIEW, ...FLOOR, "production.plan", "production.execute", "production.verify", "production.override", "ship.approve", "count.approve"],
  VIEWER: [...VIEW],
};

export const ROLE_LABELS: Record<Role, string> = {
  ADMIN: "Administrator",
  SITE_MANAGER: "Site manager",
  WAREHOUSE_OPERATOR: "Warehouse operator",
  QC_INSPECTOR: "QC inspector",
  QC_MANAGER: "QC manager",
  PRODUCTION_OPERATOR: "Production operator",
  PRODUCTION_SUPERVISOR: "Production supervisor",
  VIEWER: "Viewer",
};

export function can(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role]?.includes(permission) ?? false;
}
