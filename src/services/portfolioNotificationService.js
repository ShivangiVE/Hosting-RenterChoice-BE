const NOTIFICATION_TYPES = require("../constants/notificationTypes");
const User = require("../models/User");
const { createNotification } = require("./notificationService");
const {
  actingAdminFilter,
  additionalAdminFilter,
  findCreatorForTeamScope,
} = require("../utils/teamAnchor");

const EVENT_OWNER_LINKED = "PORTFOLIO_OWNER_LINKED";

async function getPortfolioOfficeRecipients(portfolio) {
  const creator = await findCreatorForTeamScope(portfolio.createdBy, "team");

  // The team's active Team Admins (primary + additional, by `team`). Primary
  // account deleted → its additional Team Admins.
  const officeAdmins = creator?.team
    ? await User.find({ team: creator.team, role: "OfficeAdmin", isActive: true })
        .select("_id role teamAdminOf")
        .lean()
    : creator?.deletedTeamAdmin
      ? await User.find({ ...additionalAdminFilter(creator._id), isActive: true })
          .select("_id role teamAdminOf")
          .lean()
      : [];

  if (officeAdmins.length) {
    // + the team's Acting Admin (covers while the Team Admin is away). Keyed
    // on the primary's id, which additional admins carry in teamAdminOf, so
    // it is found even when the primary is deactivated or deleted.
    const anchorIds = [
      ...new Set(officeAdmins.map((a) => String(a.teamAdminOf || a._id))),
    ];
    const actingAdmins = await User.find({
      ...actingAdminFilter({ $in: anchorIds }),
      isActive: true,
    })
      .select("_id role")
      .lean();
    return [...officeAdmins.map(({ _id, role }) => ({ _id, role })), ...actingAdmins];
  }

  return User.find({ role: "Admin", isActive: true }).select("_id role").lean();
}

/** Tell the managing office that an owner linked themselves to a portfolio. */
exports.notifyOwnerLinkedPortfolio = async ({ portfolio, owner }) => {
  const recipients = await getPortfolioOfficeRecipients(portfolio);
  if (!recipients.length) return;

  const ownerName = owner.preferredName || owner.email;

  const results = await Promise.allSettled(
    recipients.map((u) =>
      createNotification({
        user: u._id,
        role: u.role,
        type: NOTIFICATION_TYPES.PORTFOLIO_OWNER_LINKED,
        title: "Owner Linked to Portfolio",
        message: `${ownerName} (${owner.email}) added portfolio "${portfolio.portfolioName}" to their account using the portfolio number.`,
        entityType: "Portfolio",
        entityId: portfolio._id,
        metadata: { ownerId: String(owner._id) },
      }),
    ),
  );

  results.forEach((r, i) => {
    if (r.status === "rejected") {
      console.error(
        `[notifyOwnerLinkedPortfolio] Failed for user ${recipients[i]._id}:`,
        r.reason?.message,
      );
    }
  });
};
