const User = require("../models/User");

/**
 * Acting Team Admin ("Acting Admin") helpers.
 *
 * An Acting Admin has role "OfficeAdmin" + adminDelegation.teamAdminId. Team
 * data is keyed on the ORIGINAL Team Admin's id (members have
 * createdBy = that id), so every team scope must use the team anchor below,
 * never the acting admin's own id.
 */

const OFFICE_ADMIN = "OfficeAdmin";

// True when this user object carries an active delegation
const isActingAdmin = (user) =>
  user?.role === OFFICE_ADMIN && Boolean(user?.adminDelegation?.teamAdminId);

// The delegation, read from the object when it was loaded with the field
// (req.user is), else from the database (callers pass narrow lean objects).
async function readDelegation(user) {
  if (typeof user.isSelected === "function" && user.isSelected("adminDelegation")) {
    return user.adminDelegation || null;
  }
  const row = await User.findById(user._id)
    .select("adminDelegation.teamAdminId")
    .lean();
  return row?.adminDelegation || null;
}

/**
 * The Team Admin whose team this user runs:
 *   Acting Admin   → the original Team Admin (adminDelegation.teamAdminId)
 *   anyone else    → their own _id (unchanged behaviour)
 */
async function getTeamAnchorId(user) {
  if (!user?._id || user.role !== OFFICE_ADMIN) return user?._id;
  const delegation = await readDelegation(user);
  return delegation?.teamAdminId || user._id;
}

// Mongo filter: acting admins (optionally of one team)
const actingAdminFilter = (teamAdminId) => ({
  role: OFFICE_ADMIN,
  "adminDelegation.teamAdminId": teamAdminId ?? { $exists: true },
});

module.exports = { isActingAdmin, getTeamAnchorId, actingAdminFilter };
