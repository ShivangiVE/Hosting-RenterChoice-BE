const User = require("../../models/User");
const Portfolio = require("../../models/Portfolio");
const endUserSessions = require("../endUserSessions");

/**
 * Ends every session of owners who, after a portfolio deactivation / delete,
 * still have portfolios but none Active (same rule as login:
 * assertOwnerPortfolioActive). Owners with zero portfolios stay allowed.
 */
async function invalidateSessionsForOwnersWithNoActivePortfolio(ownerIds) {
  if (!ownerIds.length) return;

  const [linkedOwnerIds, stillActiveOwnerIds] = await Promise.all([
    Portfolio.distinct("owners", { owners: { $in: ownerIds } }),
    Portfolio.distinct("owners", {
      owners: { $in: ownerIds },
      status: "Active",
    }),
  ]);
  const linked = new Set(linkedOwnerIds.map(String));
  const stillActive = new Set(stillActiveOwnerIds.map(String));
  const toLockOut = ownerIds.filter(
    (id) => linked.has(id) && !stillActive.has(id),
  );

  if (toLockOut.length) {
    await User.updateMany(
      { _id: { $in: toLockOut } },
      { $inc: { externalWebSessionVersion: 1 } },
    );
    // All devices: tokens, push, live sockets (never throws)
    await endUserSessions(toLockOut);
  }
}

module.exports = { invalidateSessionsForOwnersWithNoActivePortfolio };
