const mongoose = require("mongoose");
const User = require("../models/User");
const Team = require("../models/Team");
const Building = require("../models/Building");
const { BROKERAGE_ROLES, INTERNAL_ROLES } = require("../constants/roles");
const {
  resolveActorOrg,
  brokerageMemberCondition,
} = require("./forceReset/scope");

/**
 * Brokerage-wide invoice scope for BrokerageAdmin / BrokerageAccounts /
 * BrokerageUser: they see only invoices whose parent WO / SA belongs to their
 * own brokerage. Used by the Money Out list and canAccessInvoice only — the
 * shared team scopes (resolveTeamUserIds, getWorkOrderScope, …) are untouched.
 *
 * Brokerage = a "franchise" Team. Members = force reset's
 * brokerageMemberCondition (admins, staff, every team under it + their members).
 */

/** Franchise Team id if `id` is one, else null */
const franchiseId = async (id) => {
  if (!id || !mongoose.isValidObjectId(id)) return null;
  const team = await Team.findOne({ _id: id, teamType: "franchise" })
    .select("_id")
    .lean();
  return team ? team._id : null;
};

/**
 * The brokerage (franchise Team id) of a brokerage-role user, or null.
 *   1. user.team is a franchise Team
 *   2. BrokerageAdmin → resolveActorOrg (user.team, else Team whose admin is them)
 *   3. BrokerageAccounts / BrokerageUser → their creator (a BrokerageAdmin) → resolveActorOrg
 */
async function resolveBrokerageId(user) {
  if (!user || !BROKERAGE_ROLES.includes(user.role)) return null;

  const own = await franchiseId(user.team);
  if (own) return own;

  if (user.role === "BrokerageAdmin") {
    const org = await resolveActorOrg(user);
    return org?.brokerageId || null;
  }

  if (!user.createdBy || !mongoose.isValidObjectId(user.createdBy)) return null;
  const creator = await User.findOne({
    _id: user.createdBy,
    role: "BrokerageAdmin",
  })
    .select("_id role team")
    .lean();
  if (!creator) return null;

  const org = await resolveActorOrg(creator);
  return org?.brokerageId || null;
}

/** Internal users of the brokerage ([] if it no longer exists) */
async function brokerageUserIds(brokerageId) {
  const condition = await brokerageMemberCondition(brokerageId);
  if (!condition) return [];
  return User.find({ role: { $in: INTERNAL_ROLES }, ...condition }).distinct(
    "_id",
  );
}

/**
 * Parent filters for the caller's brokerage — same shape as getWorkOrderScope /
 * getServiceAgreementScope, with brokerage-wide user ids.
 * → { wo, sa }, or null when the brokerage can't be resolved (fail closed).
 */
async function brokerageParentScopes(user) {
  const brokerageId = await resolveBrokerageId(user);
  if (!brokerageId) {
    // Ids and role only — never names / emails
    console.warn(
      JSON.stringify({
        event: "invoice_brokerage_unresolved",
        userId: user?._id ? String(user._id) : null,
        role: user?.role || null,
      }),
    );
    return null;
  }

  const ids = await brokerageUserIds(brokerageId);
  const buildingIds = await Building.find({ createdBy: { $in: ids } }).distinct(
    "_id",
  );

  return {
    wo: {
      $or: [
        { createdBy: { $in: ids } },
        { assignedTo: { $in: ids } },
        { source: "owner", building: { $in: buildingIds } },
      ],
    },
    sa: { createdBy: { $in: ids } },
  };
}

module.exports = {
  resolveBrokerageId,
  brokerageUserIds,
  brokerageParentScopes,
};
