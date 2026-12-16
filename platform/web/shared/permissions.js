// Roles and permissions. The SAME table is used by the server (which enforces it for accounts, team, licences and
// audit anchors) and by the browser app (which hides actions a role may not take on local records).
export const ROLES = {
  owner: "Organisation owner",
  admin: "Administrator",
  reviewer: "Reviewer",
  analyst: "Screening analyst",
  viewer: "Read-only viewer",
};
export const ROLE_ORDER = ["owner", "admin", "reviewer", "analyst", "viewer"];

const P = {
  "party.read": ["owner", "admin", "reviewer", "analyst", "viewer"],
  "party.write": ["owner", "admin", "reviewer", "analyst"],
  "party.archive": ["owner", "admin", "reviewer", "analyst"],
  "party.delete": ["owner", "admin"],
  "screen.run": ["owner", "admin", "reviewer", "analyst"],
  "import.run": ["owner", "admin", "analyst"],
  "shipment.write": ["owner", "admin", "reviewer", "analyst"],
  "case.note": ["owner", "admin", "reviewer", "analyst"],
  "case.work": ["owner", "admin", "reviewer", "analyst"],       // under review, request information, escalate
  "case.assign": ["owner", "admin", "reviewer"],
  "case.decide": ["owner", "admin", "reviewer"],                // false positive, closed
  "case.confirm": ["owner", "admin", "reviewer"],               // confirmed match (needs evidence + documented reasoning)
  "case.reopen": ["owner", "admin", "reviewer"],
  "report.export": ["owner", "admin", "reviewer", "analyst", "viewer"],
  "audit.read": ["owner", "admin", "reviewer", "analyst", "viewer"],
  "backup.export": ["owner", "admin"],
  "backup.restore": ["owner", "admin"],
  "data.export": ["owner", "admin"],
  "data.erase": ["owner"],
  "settings.manage": ["owner", "admin"],
  "team.read": ["owner", "admin", "reviewer", "analyst", "viewer"],
  "team.manage": ["owner", "admin"],
  "devices.manage": ["owner", "admin"],
  "billing.manage": ["owner"],
};
export const PERMISSIONS = Object.freeze(P);

export function can(role, perm) {
  const list = P[perm];
  if (!list) throw new Error("unknown permission " + perm);
  return list.includes(role);
}

/** May `actorRole` give `targetRole` to someone whose current role is `currentRole`? Owners are only made or changed by owners. */
export function canAssignRole(actorRole, currentRole, targetRole) {
  if (!ROLES[targetRole] || !can(actorRole, "team.manage")) return false;
  if (actorRole === "owner") return true;
  return currentRole !== "owner" && targetRole !== "owner";
}
