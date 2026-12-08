const User = require("../models/User");

/**
 * Team anchor helpers: Acting Admins and additional Team Admins.
 *
 * Team data is keyed on the primary (original) Team Admin's id: members have
 * createdBy = that id. Two kinds of OfficeAdmin run a team they don't anchor:
 *   Acting Admin           → adminDelegation.teamAdminId (temporary, one per team)
 *   additional Team Admin  → teamAdminOf (permanent, set at creation)
 * Both have createdBy = the primary, so every team scope must use the team
 * anchor below, never their own id.
 */

const OFFICE_ADMIN = "OfficeAdmin";

// True when this user object carries an active delegation
const isActingAdmin = (user) =>
  user?.role === OFFICE_ADMIN && Boolean(user?.adminDelegation?.teamAdminId);

// True when this user object is an additional Team Admin
const isAdditionalAdmin = (user) =>
  user?.role === OFFICE_ADMIN && Boolean(user?.teamAdminOf);

// The team links, read from the object when it was loaded with both fields
// (req.user is), else from the database (callers pass narrow lean objects).
async function readTeamLinks(user) {
  if (
    typeof user.isSelected === "function" &&
    user.isSelected("adminDelegation") &&
    user.isSelected("teamAdminOf")
  ) {
    return {
      delegation: user.adminDelegation || null,
      teamAdminOf: user.teamAdminOf || null,
    };
  }
  const row = await User.findById(user._id)
    .select("adminDelegation.teamAdminId teamAdminOf")
    .lean();
  return {
    delegation: row?.adminDelegation || null,
    teamAdminOf: row?.teamAdminOf || null,
  };
}

/**
 * The Team Admin whose team this user runs:
 *   Acting Admin           → the original Team Admin (adminDelegation.teamAdminId)
 *   additional Team Admin  → the primary Team Admin (teamAdminOf)
 *   anyone else            → their own _id (unchanged behaviour)
 * Works when the primary account was deleted: the stored id is still the anchor.
 */
async function getTeamAnchorId(user) {
  if (!user?._id || user.role !== OFFICE_ADMIN) return user?._id;
  const { delegation, teamAdminOf } = await readTeamLinks(user);
  return delegation?.teamAdminId || teamAdminOf || user._id;
}

// Mongo filter: acting admins (optionally of one team)
const actingAdminFilter = (teamAdminId) => ({
  role: OFFICE_ADMIN,
  "adminDelegation.teamAdminId": teamAdminId ?? { $exists: true },
});

// Mongo filter: additional Team Admins (optionally of one primary / several)
const additionalAdminFilter = (teamAdminId) => ({
  role: OFFICE_ADMIN,
  teamAdminOf: teamAdminId ?? { $exists: true },
});

/**
 * The creator of a team record (portfolio, building, …) for team-based
 * notifications. If that account was deleted but it was a primary Team Admin
 * whose team still has additional Team Admins, a stand-in Team Admin
 * { _id, role, deletedTeamAdmin: true } is returned, so the team scope
 * (resolveTeamUserIds → anchor = that id) keeps working. Otherwise as before.
 */
async function findCreatorForTeamScope(createdById, fields) {
  if (!createdById) return null;
  const creator = await User.findById(createdById).select(fields).lean();
  if (creator) return creator;
  const hasTeam = await User.exists(additionalAdminFilter(createdById));
  return hasTeam
    ? { _id: createdById, role: OFFICE_ADMIN, deletedTeamAdmin: true }
    : null;
}

module.exports = {
  findCreatorForTeamScope,
  isActingAdmin,
  isAdditionalAdmin,
  getTeamAnchorId,
  actingAdminFilter,
  additionalAdminFilter,
};
