const mongoose = require("mongoose");
const Company = require("../models/ContactCards/Company");
const Portfolio = require("../models/Portfolio");
const Building = require("../models/Building");
const resolveTeamUserIds = require("./resolveTeamUserIds");

/**
 * Team scope for the Contacts module (contacts + companies).
 *
 * Admin → null (no filter).
 * Everyone else:
 *   contacts  → created by a team member, OR an Owner contact whose user is an
 *               owner of a portfolio the team created / has buildings on
 *   companies → created by a team member
 */
const getContactCardScope = async (user) => {
  if (user?.role === "Admin") return null;

  let teamIds = await resolveTeamUserIds(user);
  if (!teamIds || teamIds.length === 0) teamIds = [user._id];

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

  const ownerUserIds = portfolioIds.length
    ? (
        await Portfolio.distinct("owners", { _id: { $in: portfolioIds } })
      ).filter(Boolean)
    : [];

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

module.exports = { getContactCardScope, findCompanyInScope };
