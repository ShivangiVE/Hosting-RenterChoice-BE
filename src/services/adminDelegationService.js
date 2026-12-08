const mongoose = require("mongoose");
const User = require("../models/User");
const AuditService = require("./auditService");
const endUserSessions = require("../utils/endUserSessions");
const { isInvitePending } = require("../utils/userInvite");
const { actingAdminFilter } = require("../utils/teamAnchor");
const {
  TEAM_ROLES,
  ADMIN_DELEGATION_ELIGIBLE_ROLES,
} = require("../constants/roles");

/**
 * Acting Team Admin ("Acting Admin") — the one place that promotes / removes.
 * Used by My Team (original Team Admin) and by the team pages (Master Admin,
 * Brokerage Admin). Callers decide WHICH team (resolveTeamAdminId); the rules
 * live here: Login As blocked, password re-auth, InternalTeam + active +
 * invite accepted, one per team, atomic update, sessions ended, audit.
 *
 * Every function returns { error: { status, message, code? } } or a result.
 */

const fail = (status, message, code) => ({
  error: { status, message, ...(code && { code }) },
});

const CHANGED_MESSAGE =
  "This team member was changed by someone else. Refresh and try again.";
const ALREADY_HAS_ONE =
  "Your team already has an Acting Admin. Remove them first.";

// Login As → id → self → caller's actor rule → password (this order is part
// of the API: My Team behaviour must not change)
async function checkActor(req, targetId, actorCheck) {
  if (req.isImpersonated) {
    return fail(
      403,
      "This action isn't available while using Login As.",
      "IMPERSONATION_NOT_ALLOWED",
    );
  }
  if (!mongoose.isValidObjectId(targetId)) return fail(400, "Invalid user id");
  if (String(targetId) === String(req.user._id)) {
    return fail(400, "You can't change your own admin access");
  }
  // actorCheck returns { status, message, code? } | null
  const actorError = actorCheck ? await actorCheck(req) : null;
  if (actorError) return { error: actorError };

  const { password } = req.body || {};
  if (typeof password !== "string" || !password) {
    return fail(400, "Password is required to perform this action");
  }
  const performer = await User.findById(req.user._id).select("+password");
  if (!performer || !(await performer.matchPassword(password))) {
    return fail(403, "Incorrect password. Action not permitted.");
  }
  return null;
}

// Who / whom / when — an audit failure never fails the request
const audit = (req, user, details, oldRole, newRole) =>
  AuditService.logActivity({
    entityType: "user",
    entityId: user._id,
    action: "updated",
    actionDetails: details,
    changes: [{ field: "role", oldValue: oldRole, newValue: newRole }],
    performedBy: req.user._id,
    ipAddress: req.ip,
    userAgent: req.get?.("User-Agent"),
  }).catch((e) => console.error("Admin delegation audit failed:", e?.name));

/**
 * @param {object}   o
 * @param {object}   o.req
 * @param {string}   o.targetId           user to promote
 * @param {Function} o.resolveTeamAdminId async → { teamAdminId } | { error }
 * @param {Function} [o.actorCheck]       async (req) → error | null
 * @param {string}   o.fields             projection of the returned user
 * @param {string}   [o.alreadyHasMessage]
 * @returns {{ user, previousRole } | { error }}
 */
async function promoteActingAdmin({
  req,
  targetId,
  resolveTeamAdminId,
  actorCheck,
  fields,
  alreadyHasMessage = ALREADY_HAS_ONE,
}) {
  const guard = await checkActor(req, targetId, actorCheck);
  if (guard) return guard;

  const resolved = await resolveTeamAdminId();
  if (resolved.error) return resolved;
  const { teamAdminId } = resolved;

  // Own team only; anything else (other team, a Team Admin) → 404
  const target = await User.findOne({
    _id: targetId,
    createdBy: teamAdminId,
    $or: [{ role: { $in: TEAM_ROLES } }, actingAdminFilter()],
  })
    .select(
      "role isActive accountStatus inviteAcceptedAt +inviteTokenHash adminDelegation",
    )
    .lean();
  if (!target) return fail(404, "Team member not found");

  if (target.adminDelegation?.teamAdminId) {
    return fail(409, "This team member is already the Acting Admin");
  }
  if (!ADMIN_DELEGATION_ELIGIBLE_ROLES.includes(target.role)) {
    return fail(409, "Only Internal Team members can be made Acting Admin");
  }
  if (
    target.isActive === false ||
    target.accountStatus === "invited" ||
    isInvitePending(target)
  ) {
    return fail(
      409,
      "Only active members who have set their password can be made Acting Admin",
    );
  }
  if (await User.exists(actingAdminFilter(teamAdminId))) {
    return fail(409, alreadyHasMessage);
  }

  // Atomic: the rule is in the filter. The unique index on
  // adminDelegation.teamAdminId stops a second one racing in.
  let updated;
  try {
    updated = await User.findOneAndUpdate(
      {
        _id: target._id,
        createdBy: teamAdminId,
        role: target.role,
        isActive: { $ne: false },
        accountStatus: { $ne: "invited" },
        adminDelegation: { $exists: false },
      },
      {
        $set: {
          role: "OfficeAdmin",
          adminDelegation: {
            teamAdminId, // the team's original Team Admin — drives scoping
            previousRole: target.role,
            grantedBy: req.user._id, // the performer — audit only
            grantedAt: new Date(),
          },
        },
        $inc: { internalWebSessionVersion: 1 },
      },
      { new: true, runValidators: true },
    ).select(fields);
  } catch (err) {
    if (err?.code === 11000) return fail(409, alreadyHasMessage);
    throw err;
  }
  if (!updated) return fail(409, CHANGED_MESSAGE);

  // New role → sign in again on every device (web, mobile, sockets)
  await endUserSessions([updated._id]);
  audit(req, updated, "Promoted to Acting Team Admin", target.role, "OfficeAdmin");
  return { user: updated, previousRole: target.role };
}

/**
 * Removes the Acting Admin of teamAdminId's team (whoever granted it).
 * teamAdminId may belong to a deleted / deactivated account.
 * @returns {{ user, previousRole } | { error }}
 */
async function demoteActingAdmin({ req, targetId, resolveTeamAdminId, actorCheck, fields }) {
  const guard = await checkActor(req, targetId, actorCheck);
  if (guard) return guard;

  const resolved = await resolveTeamAdminId();
  if (resolved.error) return resolved;
  const { teamAdminId } = resolved;

  // Only this team's Acting Admin — never an original Team Admin → 404
  const target = teamAdminId
    ? await User.findOne({ _id: targetId, ...actingAdminFilter(teamAdminId) })
        .select("adminDelegation")
        .lean()
    : null;
  if (!target) return fail(404, "Acting Admin not found");

  const { previousRole, grantedAt } = target.adminDelegation;
  const updated = await User.findOneAndUpdate(
    {
      _id: target._id,
      ...actingAdminFilter(teamAdminId),
      "adminDelegation.previousRole": previousRole,
      "adminDelegation.grantedAt": grantedAt,
    },
    {
      $set: { role: previousRole },
      $unset: { adminDelegation: 1 },
      $inc: { internalWebSessionVersion: 1 },
    },
    { new: true, runValidators: true },
  ).select(fields);
  if (!updated) return fail(409, CHANGED_MESSAGE);

  await endUserSessions([updated._id]);
  audit(req, updated, "Acting Team Admin access removed", "OfficeAdmin", previousRole);
  return { user: updated, previousRole };
}

module.exports = { promoteActingAdmin, demoteActingAdmin, fail };
