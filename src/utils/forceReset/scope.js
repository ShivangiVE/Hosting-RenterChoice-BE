const mongoose = require("mongoose");
const User = require("../../models/User");
const Team = require("../../models/Team");
const { getTeamAnchorId } = require("../teamAnchor");
const {
  ALL_ROLES,
  INTERNAL_ROLES,
  FORCE_RESET_TARGET_ROLES,
  roleLabel,
} = require("../../constants/roles");

const MASTER_ADMIN_ROLE = "Admin";
const { ObjectId } = mongoose.Types;

// No usable password yet: owner invite not claimed / internal invite not accepted
const PENDING_INVITE_CONDITIONS = [
  { accountStatus: "invited" },
  { inviteTokenHash: { $exists: true }, inviteAcceptedAt: null },
];

const scopeError = (message, status = 400) => ({ error: message, status });

const idsOf = (rows) => rows.map((r) => r._id);

// Expansion team: its Team Admin(s) + the members they created + anyone linked to the team
async function teamMemberCondition(teamId) {
  const team = await Team.findOne({ _id: teamId, teamType: "expansion" })
    .select("admin")
    .lean();
  if (!team) return null;

  const officeAdmins = await User.find({
    role: "OfficeAdmin",
    $or: [{ team: teamId }, ...(team.admin ? [{ _id: team.admin }] : [])],
  })
    .select("_id")
    .lean();
  const adminIds = idsOf(officeAdmins);

  return {
    $or: [
      { team: teamId },
      { _id: { $in: adminIds } },
      { createdBy: { $in: adminIds } },
    ],
  };
}

// Brokerage: its admin(s) + staff, every team under it (Team Admins + members)
async function brokerageMemberCondition(brokerageId) {
  const brokerage = await Team.findOne({
    _id: brokerageId,
    teamType: "franchise",
  })
    .select("admin")
    .lean();
  if (!brokerage) return null;

  const childTeams = await Team.find({ parentBrokerage: brokerageId })
    .select("_id admin")
    .lean();
  const childTeamIds = idsOf(childTeams);
  const childTeamAdminIds = childTeams.map((t) => t.admin).filter(Boolean);

  const brokerageAdmins = await User.find({
    role: "BrokerageAdmin",
    $or: [
      { team: brokerageId },
      ...(brokerage.admin ? [{ _id: brokerage.admin }] : []),
    ],
  })
    .select("_id")
    .lean();
  const brokerageAdminIds = idsOf(brokerageAdmins);

  const officeAdmins = await User.find({
    role: "OfficeAdmin",
    $or: [
      { team: { $in: childTeamIds } },
      { _id: { $in: childTeamAdminIds } },
      { createdBy: { $in: brokerageAdminIds } },
      { managedBy: { $in: brokerageAdminIds } },
    ],
  })
    .select("_id")
    .lean();

  const leaderIds = [...brokerageAdminIds, ...idsOf(officeAdmins)];
  return {
    $or: [
      { team: brokerageId },
      { team: { $in: childTeamIds } },
      { _id: { $in: leaderIds } },
      { createdBy: { $in: leaderIds } },
    ],
  };
}

/**
 * Validates { roles?, brokerageId?, teamId? } and builds the user filters.
 * Returns { error, status } or { scope, eligibleFilter, pendingFilter }.
 *  - always excludes the acting admin
 *  - Master Admins only when "Admin" is explicitly in roles
 *  - brokerage / team scopes cover internal roles only
 *  - eligible = in scope with a usable password; pending = in scope, pending invite
 * Every value in the filters is a real ObjectId, so they work in aggregate().
 */
async function resolveForceResetScope(body, actor) {
  const { roles, brokerageId, teamId } = body || {};

  if (roles !== undefined && !Array.isArray(roles)) {
    return scopeError("roles must be an array");
  }
  const roleList = [...new Set((roles || []).map(String))];
  const unknown = roleList.filter((r) => !ALL_ROLES.includes(r));
  if (unknown.length) {
    return scopeError(`Invalid role(s): ${unknown.join(", ")}`);
  }

  if (brokerageId && teamId) {
    return scopeError("Choose either a brokerage or a team, not both");
  }
  const orgId = brokerageId || teamId;
  if (orgId && !mongoose.isValidObjectId(orgId)) {
    return scopeError(brokerageId ? "Invalid brokerageId" : "Invalid teamId");
  }
  if (orgId && roleList.some((r) => !INTERNAL_ROLES.includes(r))) {
    return scopeError(
      "A brokerage or team scope can only include internal roles",
    );
  }

  let allowedRoles = roleList.length
    ? roleList
    : ALL_ROLES.filter((r) => r !== MASTER_ADMIN_ROLE);
  if (orgId) allowedRoles = allowedRoles.filter((r) => INTERNAL_ROLES.includes(r));

  return buildScopeFilters({
    actor,
    roleList,
    allowedRoles,
    brokerageId,
    teamId,
  });
}

// Shared by the Master Admin and the scoped (lower-admin) resolvers.
// inScopeFilter = everyone in scope (incl. pending invites / inactive).
async function buildScopeFilters({
  actor,
  roleList,
  allowedRoles,
  brokerageId,
  teamId,
}) {
  const conditions = [
    { _id: { $ne: new ObjectId(String(actor._id)) } },
    { role: { $in: allowedRoles } },
  ];

  if (brokerageId || teamId) {
    const oid = new ObjectId(String(brokerageId || teamId));
    const orgCondition = brokerageId
      ? await brokerageMemberCondition(oid)
      : await teamMemberCondition(oid);
    if (!orgCondition) {
      return scopeError(
        brokerageId ? "Brokerage not found" : "Team not found",
        404,
      );
    }
    conditions.push(orgCondition);
  }

  return {
    scope: {
      roles: roleList,
      brokerageId: brokerageId ? new ObjectId(String(brokerageId)) : null,
      teamId: teamId ? new ObjectId(String(teamId)) : null,
    },
    inScopeFilter: { $and: conditions },
    eligibleFilter: { $and: [...conditions, { $nor: PENDING_INVITE_CONDITIONS }] },
    pendingFilter: { $and: [...conditions, { $or: PENDING_INVITE_CONDITIONS }] },
  };
}

/**
 * The lower admin's own organisation, derived server-side only:
 *  BrokerageAdmin → user.team (a "franchise" Team, set by Create Team), else
 *                   the franchise Team whose admin is this user
 *  OfficeAdmin    → user.team (an "expansion" Team), else the expansion Team
 *                   whose admin is this user
 * Returns { brokerageId } | { teamId } | null (account not linked).
 */
async function resolveActorOrg(actor) {
  const teamType =
    actor.role === "BrokerageAdmin"
      ? "franchise"
      : actor.role === "OfficeAdmin"
        ? "expansion"
        : null;
  if (!teamType) return null;

  // Acting Team Admin → the original Team Admin's team (never their own).
  // An additional Team Admin has their own `team`, so it still resolves when
  // the primary Team Admin's account was deleted.
  if (teamType === "expansion" && !actor.team) {
    const anchorId = await getTeamAnchorId(actor);
    if (anchorId && String(anchorId) !== String(actor._id)) {
      actor = await User.findById(anchorId).select("_id team").lean();
      if (!actor) return null;
    }
  }

  let team = null;
  if (actor.team && mongoose.isValidObjectId(actor.team)) {
    team = await Team.findOne({ _id: actor.team, teamType })
      .select("_id")
      .lean();
  }
  if (!team) {
    team = await Team.findOne({ admin: actor._id, teamType })
      .select("_id")
      .lean();
  }
  if (!team) return null;

  return teamType === "franchise"
    ? { brokerageId: team._id }
    : { teamId: team._id };
}

/**
 * Lower-admin scope: org comes from resolveActorOrg (never the body),
 * roles must be a subset of FORCE_RESET_TARGET_ROLES[actor.role].
 */
async function resolveScopedForceResetScope(body, actor, org) {
  const { roles, brokerageId, teamId } = body || {};

  if (brokerageId !== undefined || teamId !== undefined) {
    return scopeError(
      "brokerageId / teamId can't be set: the scope is always your own organisation",
    );
  }
  if (roles !== undefined && !Array.isArray(roles)) {
    return scopeError("roles must be an array");
  }

  const targetRoles = FORCE_RESET_TARGET_ROLES[actor.role] || [];
  const roleList = [...new Set((roles || []).map(String))];
  const notAllowed = roleList.filter((r) => !targetRoles.includes(r));
  if (notAllowed.length) {
    return scopeError(
      `You can't reset these roles: ${notAllowed.map(roleLabel).join(", ")}. Allowed: ${targetRoles.map(roleLabel).join(", ")}`,
    );
  }

  return buildScopeFilters({
    actor,
    roleList,
    allowedRoles: roleList.length ? roleList : targetRoles,
    brokerageId: org.brokerageId || null,
    teamId: org.teamId || null,
  });
}

// True if the user has no usable password yet (lean doc with the invite fields)
const isPendingInvite = (user) =>
  user.accountStatus === "invited" ||
  (Boolean(user.inviteTokenHash) && !user.inviteAcceptedAt);

module.exports = {
  MASTER_ADMIN_ROLE,
  resolveForceResetScope,
  resolveScopedForceResetScope,
  resolveActorOrg,
  isPendingInvite,
  // Reused by the brokerage-wide invoice scope (utils/invoiceBrokerageScope.js)
  brokerageMemberCondition,
};
