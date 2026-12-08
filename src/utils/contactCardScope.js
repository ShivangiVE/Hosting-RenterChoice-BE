const mongoose = require("mongoose");
const Company = require("../models/ContactCards/Company");
const Contact = require("../models/ContactCards/Contact");
const Portfolio = require("../models/Portfolio");
const Building = require("../models/Building");
const resolveTeamUserIds = require("./resolveTeamUserIds");
const { BROKERAGE_ROLES } = require("../constants/roles");
const {
  resolveBrokerageId,
  brokerageUserIds,
} = require("./invoiceBrokerageScope");

/**
 * Team scope for the Contacts module (contacts + companies).
 *
 * Admin → null (no filter).
 * Everyone else:
 *   contacts  → created by a team member, OR an Owner contact whose user is an
 *               owner of a portfolio the team created / has buildings on
 *   companies → created by a team member
 */
// Owner users of the portfolios the given users created / have buildings on
const ownersOfTeamPortfolios = async (teamIds) => {
  const [ownPortfolioIds, buildingPortfolioIds] = await Promise.all([
    Portfolio.distinct("_id", { createdBy: { $in: teamIds } }),
    Building.distinct("portfolio", { createdBy: { $in: teamIds } }),
  ]);

  const portfolioIds = [
    ...new Map(
      [...ownPortfolioIds, ...buildingPortfolioIds]
        .filter(Boolean)
        .map((id) => [String(id), id]),
    ).values(),
  ];

  return portfolioIds.length
    ? (
        await Portfolio.distinct("owners", { _id: { $in: portfolioIds } })
      ).filter(Boolean)
    : [];
};

const getContactCardScope = async (user) => {
  if (user?.role === "Admin") return null;

  let teamIds = await resolveTeamUserIds(user);
  if (!teamIds || teamIds.length === 0) teamIds = [user._id];

  const ownerUserIds = await ownersOfTeamPortfolios(teamIds);

  return {
    contactFilter: {
      $or: [
        { createdBy: { $in: teamIds } },
        { user: { $in: ownerUserIds } },
      ],
    },
    companyFilter: { createdBy: { $in: teamIds } },
  };
};

/**
 * The company if it is inside the caller's scope, otherwise null.
 * Does not add an isActive filter — each endpoint keeps its own behaviour.
 */
const findCompanyInScope = async (req, id) => {
  if (!mongoose.isValidObjectId(id)) return null;
  const scope = await getContactCardScope(req.user);
  return Company.findOne({ _id: id, ...(scope?.companyFilter || {}) })
    .select("_id")
    .lean();
};

/**
 * The contact if it is inside the caller's scope, otherwise null
 * (same rule as the Contacts list; Admin unscoped).
 */
const findContactInScope = async (req, id) => {
  if (!mongoose.isValidObjectId(id)) return null;
  const scope = await getContactCardScope(req.user);
  return Contact.findOne({ _id: id, ...(scope?.contactFilter || {}) })
    .select("_id")
    .lean();
};

/**
 * Company-only team scope (no portfolio queries) — for pickers/assignment.
 * Admin → null (no filter); everyone else → companies created by the team.
 */
const getCompanyScopeFilter = async (user) => {
  if (user?.role === "Admin") return null;

  let teamIds = await resolveTeamUserIds(user);
  if (!teamIds || teamIds.length === 0) teamIds = [user._id];

  return { createdBy: { $in: teamIds } };
};

/**
 * The company if it is active and inside the caller's scope, otherwise null.
 * Used to validate company assignments on work orders / service agreements.
 */
const findAssignableCompany = async (user, id) => {
  if (!mongoose.isValidObjectId(id)) return null;
  const filter = await getCompanyScopeFilter(user);
  return Company.findOne({ _id: id, isActive: true, ...(filter || {}) })
    .select("_id")
    .lean();
};

/**
 * Owner users the caller may look up (owner picker, GET /externalUsers/owners).
 * Admin → null (no filter).
 * Brokerage roles → the whole brokerage (every team under it, incl. teams
 *   created by Master Admin) via the brokerage-wide scope; an unresolved
 *   brokerage fails closed (no owners). resolveTeamUserIds is not used for
 *   them: it misses Master-created teams.
 * Everyone else → their team (resolveTeamUserIds: the primary, additional
 *   Team Admins and Acting Admins all get the same ids).
 * Owners = owners of the team's portfolios + Owner users of contacts the
 * team created (so a newly created owner is found straight away).
 * → { ownerIds } or null
 */
const getOwnerScope = async (user) => {
  if (user?.role === "Admin") return null;

  let teamIds;
  if (BROKERAGE_ROLES.includes(user?.role)) {
    const brokerageId = await resolveBrokerageId(user);
    teamIds = brokerageId ? await brokerageUserIds(brokerageId) : [];
  } else {
    teamIds = await resolveTeamUserIds(user);
    if (!teamIds || teamIds.length === 0) teamIds = [user._id];
  }
  if (teamIds.length === 0) return { ownerIds: [] };

  const [portfolioOwnerIds, contactOwnerIds] = await Promise.all([
    ownersOfTeamPortfolios(teamIds),
    Contact.distinct("user", {
      createdBy: { $in: teamIds },
      user: { $ne: null },
    }),
  ]);
  return { ownerIds: [...portfolioOwnerIds, ...contactOwnerIds] };
};

module.exports = {
  getContactCardScope,
  getOwnerScope,
  findCompanyInScope,
  findContactInScope,
  getCompanyScopeFilter,
  findAssignableCompany,
};
