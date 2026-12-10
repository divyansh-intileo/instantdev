import { z } from "zod";

export const RoleSchema = z.enum([
  "owner",
  "admin",
  "team_lead",
  "developer",
  "auditor",
  "viewer",
]);

export type Role = z.infer<typeof RoleSchema>;

export const PERMISSIONS = [
  "org:manage",
  "org:sso",
  "org:billing",
  "team:manage_members",
  "team:manage_budgets",
  "project:create",
  "project:manage_policy",
  "task:run",
  "task:read",
  "task:control",
  "approval:decide",
  "approval:decide_high_risk",
  "model:switch",
  "model:authorise",
  "usage:read_own",
  "usage:read_team",
  "usage:read_all",
  "audit:read",
  "audit:export",
  "policy:write",
  "device:manage_own",
  "device:manage_all",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  owner: [...PERMISSIONS],
  admin: [...PERMISSIONS],
  team_lead: [
    "team:manage_members",
    "team:manage_budgets",
    "project:create",
    "project:manage_policy",
    "task:run",
    "task:read",
    "task:control",
    "approval:decide",
    "approval:decide_high_risk",
    "model:switch",
    "model:authorise",
    "usage:read_own",
    "usage:read_team",
    "device:manage_own",
  ],
  developer: [
    "task:run",
    "task:read",
    "task:control",
    "approval:decide", // policy-limited on server for high-risk actions
    "usage:read_own",
    "device:manage_own",
  ],
  auditor: [
    "task:read",
    "usage:read_own",
    "usage:read_team",
    "usage:read_all",
    "audit:read",
    "audit:export",
    "device:manage_own",
  ],
  viewer: ["task:read", "usage:read_own", "device:manage_own"],
};

export function hasPermission(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}

/**
 * Checks whether a role (optionally narrowed by a policy allowlist) can perform a permission.
 * Project/task policies can narrow a role but never widen it.
 */
export function can(
  role: Role,
  permission: Permission,
  narrowedPermissions?: readonly Permission[]
): boolean {
  if (!hasPermission(role, permission)) {
    return false;
  }
  if (narrowedPermissions && !narrowedPermissions.includes(permission)) {
    return false;
  }
  return true;
}

export function scopesForRole(role: Role): Permission[] {
  return [...ROLE_PERMISSIONS[role]];
}
