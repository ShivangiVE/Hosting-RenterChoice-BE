const Notification = require("../models/Notification");
const Portfolio = require("../models/Portfolio");
const User = require("../models/User");
const resolveTeamUserIds = require("../utils/resolveTeamUserIds");
const { findCreatorForTeamScope } = require("../utils/teamAnchor");
const {
  canAccessOwnerChat,
  isOwnerChatOpen,
} = require("../utils/conversationAccess");
const {
  createNotification,
  resolveNotificationsForEntity,
} = require("./notificationService");
const { OWNER_REQUEST_REVIEWER_ROLES } = require("../constants/roles");

/**
 * Owner chat notifications. Never contain the message text.
 * One unread notification per user per chat; reading the chat clears it.
 */

// side = who WROTE the message
const TYPE_BY_SENDER = { owner: "OWNER_CHAT_MESSAGE", staff: "OWNER_CHAT_REPLY" };

const activeUsers = (filter) =>
  User.find({ ...filter, isActive: true }).select("_id role").lean();

const activeAdmins = () => activeUsers({ role: "Admin" });

/** Reviewer roles in the portfolio creator's team; Admin-created → Admins */
const findTeamUsers = async (portfolioId) => {
  const portfolio = await Portfolio.findById(portfolioId)
    .select("createdBy")
    .lean();
  // Deleted primary Team Admin → stand-in, so additional admins still count
  const creator = await findCreatorForTeamScope(portfolio?.createdBy, "_id role");
  const teamIds = creator ? await resolveTeamUserIds(creator) : null;
  if (!Array.isArray(teamIds)) return activeAdmins();

  const team = await activeUsers({
    _id: { $in: teamIds },
    role: { $in: OWNER_REQUEST_REVIEWER_ROLES },
  });
  return team.length ? team : activeAdmins();
};

const withoutUnread = async (users, type, conversationId) => {
  if (!users.length) return [];
  const unread = await Notification.distinct("user", {
    user: { $in: users.map((u) => u._id) },
    type,
    entityId: conversationId,
    readAt: null,
    deletedAt: null,
    actionTakenAt: null,
  });
  const has = new Set(unread.map(String));
  return users.filter((u) => !has.has(String(u._id)));
};

const whoCanOpen = async (users, conversation) => {
  const allowed = await Promise.all(
    users.map((u) => canAccessOwnerChat(u, conversation)),
  );
  return users.filter((_, i) => allowed[i]);
};

/**
 * Users to notify about a new message: active, able to open the chat, and
 * without an unread notification for it already.
 */
const getNewRecipients = async (conversation, side) => {
  const type = TYPE_BY_SENDER[side];

  if (side === "staff") {
    if (!(await isOwnerChatOpen(conversation))) return [];
    const owner = await activeUsers({ _id: conversation.owner, role: "Owner" });
    return withoutUnread(owner, type, conversation._id);
  }

  const team = await findTeamUsers(conversation.portfolio);
  const fresh = await withoutUnread(team, type, conversation._id);
  const recipients = await whoCanOpen(fresh, conversation);
  // Nobody in the team can open it (and nobody was told before) → Admins
  if (recipients.length || fresh.length < team.length) return recipients;
  return withoutUnread(await activeAdmins(), type, conversation._id);
};

const notifyRecipients = async ({ conversation, recipients, sender, side }) => {
  if (!recipients.length) return;

  const portfolio = await Portfolio.findById(conversation.portfolio)
    .select("portfolioName portfolioAbbreviation")
    .lean();
  const about =
    portfolio?.portfolioName || portfolio?.portfolioAbbreviation || "a portfolio";
  const ownerName = sender.preferredName || "An owner"; // never the email

  const results = await Promise.allSettled(
    recipients.map((r) =>
      createNotification({
        user: r._id,
        role: r.role,
        type: TYPE_BY_SENDER[side],
        title:
          side === "owner"
            ? "New Owner Message"
            : "New Message from Renter's Choice",
        message:
          side === "owner"
            ? `${ownerName} sent a message about ${about}.`
            : `You have a new message about ${about}.`,
        entityType: "Conversation",
        entityId: conversation._id,
        metadata: {
          portfolioId: String(conversation.portfolio),
          buildingId: conversation.building
            ? String(conversation.building)
            : null,
        },
        actorId: sender._id,
      }),
    ),
  );
  results
    .filter((r) => r.status === "rejected")
    .forEach((r) =>
      console.error("Owner chat notification failed:", r.reason?.name),
    );
};

/** `side` = the side that READ the chat */
const clearNotifications = (conversationId, user, side) =>
  resolveNotificationsForEntity(
    conversationId,
    TYPE_BY_SENDER[side === "owner" ? "staff" : "owner"],
    { userId: user._id },
  );

module.exports = { getNewRecipients, notifyRecipients, clearNotifications };
