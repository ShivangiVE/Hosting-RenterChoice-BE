const Conversation = require("../models/Communication/Conversation");
const WorkOrder = require("../models/WorkOrder");
const ServiceAgreement = require("../models/ServiceAgreement");
const {
  INTERNAL_ROLES,
  WORK_ORDER_AND_VENDOR_ROLES,
} = require("../constants/roles");
const { canAccessRepairEntity } = require("./repairScope");
const { isBuildingInScope, isPortfolioInScope } = require("./buildingScope");
const { getOwnerDocumentScope } = require("./ownerDocumentScope");
const { toObjectIdString } = require("../services/audit/auditScope");
const {
  isClerkChat,
  canAccessClerkChat,
  ownerClerkChatFilter,
} = require("./clerkChatScope");
const { VENDOR_CHAT_FILTER, canReadVendorChat } = require("./vendorChatAccess");

// Who may use a conversation / live work order room. Existing rules only.

const isParticipant = (conversation, userId) =>
  conversation.participants.some((p) => String(p) === String(userId));

// ─── Owner chats (portfolio / building) ─────────────────────────────────────
// Team inbox: the owner is the only participant; staff come in by scope.

const isOwnerChat = (conversation) => Boolean(conversation?.portfolio);

// THE place that decides whose chat it is: private per owner (co-owners don't
// share). Sharing later = change these three together.
const ownerChatKey = (ownerId, portfolioId, buildingId) => ({
  owner: ownerId,
  portfolio: portfolioId,
  building: buildingId || null,
});
const isChatOwner = (ownerId, conversation) =>
  String(conversation.owner) === String(ownerId);
const ownerChatFilter = (ownerId, { portfolioIds, buildingIds }) => ({
  owner: ownerId,
  $or: [
    { building: { $in: buildingIds } },
    { building: null, portfolio: { $in: portfolioIds } },
  ],
});

/** The building decides when there is one, else the portfolio (as documents) */
const isInOwnerScope = ({ portfolioIds, buildingIds }, conversation) => {
  const has = (ids, id) => ids.some((x) => String(x) === String(id));
  return conversation.building
    ? has(buildingIds, conversation.building)
    : has(portfolioIds, conversation.portfolio);
};

/** Its owner can still see it (ACTIVE portfolio, still theirs). Not cached. */
const isOwnerChatOpen = async (conversation) =>
  isInOwnerScope(await getOwnerDocumentScope(conversation.owner), conversation);

/**
 * Who may open an owner chat: its owner while it is in scope, and staff who
 * can open that building / portfolio (same team rule as the details pages,
 * without the clerk-assigned exception). Admin unscoped.
 */
const canAccessOwnerChat = async (user, conversation) => {
  if (user.role === "Owner") {
    return (
      isChatOwner(user._id, conversation) && isOwnerChatOpen(conversation)
    );
  }
  if (!INTERNAL_ROLES.includes(user.role)) return false;
  return conversation.building
    ? isBuildingInScope(user, conversation.building)
    : isPortfolioInScope(user, conversation.portfolio);
};

/**
 * Owner: the conversation's work order / service agreement must be on a
 * building in their ACTIVE portfolios (general chats have neither); an owner
 * chat must be theirs and in scope.
 * Other roles: participation is enough. Resolved per call, never cached.
 */
const isConversationInScope = async (user, conversation) => {
  // Clerk chats (any role): the clerk, or the owner while in scope
  if (isClerkChat(conversation)) return canAccessClerkChat(user, conversation);
  if (user.role !== "Owner") return true;
  if (isOwnerChat(conversation)) return canAccessOwnerChat(user, conversation);
  const { workOrder, serviceAgreement } = conversation;
  if (!workOrder && !serviceAgreement) return true;

  const { buildingIds } = await getOwnerDocumentScope(user._id);
  if (!buildingIds.length) return false;
  const building = { $in: buildingIds };

  const [woOk, saOk] = await Promise.all([
    workOrder ? WorkOrder.exists({ _id: workOrder, building }) : true,
    serviceAgreement
      ? ServiceAgreement.exists({ _id: serviceAgreement, building })
      : true,
  ]);
  return Boolean(woOk && saOk);
};

/** Same rule as a Conversation filter, for lists ({} for other roles) */
const conversationScopeFilter = async (user) => {
  if (user.role !== "Owner") return {};

  const mine = { participants: user._id };
  const [woIds, saIds, ownerScope] = await Promise.all([
    Conversation.distinct("workOrder", { ...mine, workOrder: { $ne: null } }),
    Conversation.distinct("serviceAgreement", {
      ...mine,
      serviceAgreement: { $ne: null },
    }),
    getOwnerDocumentScope(user._id),
  ]);
  const { buildingIds } = ownerScope;
  const allowed = (Model, ids) =>
    ids.length && buildingIds.length
      ? Model.distinct("_id", {
          _id: { $in: ids },
          building: { $in: buildingIds },
        })
      : [];
  const [wos, sas] = await Promise.all([
    allowed(WorkOrder, woIds),
    allowed(ServiceAgreement, saIds),
  ]);

  return {
    $or: [
      {
        portfolio: null,
        kind: null, // clerk chats only through the branch below
        workOrder: { $in: [null, ...wos] },
        serviceAgreement: { $in: [null, ...sas] },
      },
      ownerChatFilter(user._id, ownerScope),
      ownerClerkChatFilter(user._id, ownerScope),
    ],
  };
};

/**
 * Same access as GET /work-orders/:id (and its timeline). The role check
 * comes first: team scope must never be resolved for an Owner or Tenant.
 */
const canAccessRepair = async (user, sourceType, id) =>
  WORK_ORDER_AND_VENDOR_ROLES.includes(user.role) &&
  canAccessRepairEntity({ user }, sourceType, id);

/** join_workorder (id already validated) */
const canJoinWorkOrderRoom = (user, workOrderId) =>
  canAccessRepair(user, "workOrder", workOrderId);

/**
 * join_conversation: participant, and in scope for an owner.
 * Owner chats: whoever may open them (staff are not participants).
 * Vendor chats: also staff who may read them in WO / SA details.
 */
const canJoinConversation = async (user, conversationId) => {
  const conversation = await Conversation.findOne({
    _id: conversationId,
    $or: [
      { participants: user._id },
      { portfolio: { $ne: null } },
      VENDOR_CHAT_FILTER,
    ],
  })
    .select(
      "type participants workOrder serviceAgreement owner portfolio building kind clerk contact participantType unit inspectionRequest",
    )
    .lean();
  if (!conversation) return false;
  if (isClerkChat(conversation)) return canAccessClerkChat(user, conversation);
  if (isOwnerChat(conversation)) return canAccessOwnerChat(user, conversation);
  // Not a participant: only staff who can read this vendor chat
  if (!isParticipant(conversation, user._id)) {
    return canReadVendorChat(user, conversation);
  }
  return isConversationInScope(user, conversation);
};

const LABELS = {
  workOrder: "Work Order",
  serviceAgreement: "Service Agreement",
};

/**
 * May this user start a chat about this WO / SA?
 * → null when allowed (or no id given), else [message, status].
 */
const conversationTargetError = async (user, sourceType, id) => {
  if (!id) return null;
  const notFound = [`${LABELS[sourceType]} not found`, 404];
  // Work orders have no tenant link, so nothing can verify a tenant's id
  if (user.role === "Tenant") return notFound;

  const validId = toObjectIdString(id);
  if (!validId) return [`Invalid ${LABELS[sourceType].toLowerCase()} id`, 400];

  const allowed =
    user.role === "Owner"
      ? await isConversationInScope(user, { [sourceType]: validId })
      : await canAccessRepair(user, sourceType, validId);
  return allowed ? null : notFound;
};

module.exports = {
  isOwnerChat,
  ownerChatKey,
  ownerChatFilter,
  isOwnerChatOpen,
  canAccessOwnerChat,
  isParticipant,
  isConversationInScope,
  conversationScopeFilter,
  canJoinWorkOrderRoom,
  canJoinConversation,
  conversationTargetError,
};
