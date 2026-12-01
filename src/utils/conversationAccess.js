const Conversation = require("../models/Communication/Conversation");
const WorkOrder = require("../models/WorkOrder");
const ServiceAgreement = require("../models/ServiceAgreement");
const { WORK_ORDER_AND_VENDOR_ROLES } = require("../constants/roles");
const { canAccessRepairEntity } = require("./repairScope");
const { getOwnerDocumentScope } = require("./ownerDocumentScope");
const { toObjectIdString } = require("../services/audit/auditScope");

// Who may use a conversation / live work order room. Existing rules only.

const isParticipant = (conversation, userId) =>
  conversation.participants.some((p) => String(p) === String(userId));

/**
 * Owner: the conversation's work order / service agreement must be on a
 * building in their ACTIVE portfolios (general chats have neither).
 * Other roles: participation is enough. Resolved per call, never cached.
 */
const isConversationInScope = async (user, conversation) => {
  if (user.role !== "Owner") return true;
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
  const [woIds, saIds, { buildingIds }] = await Promise.all([
    Conversation.distinct("workOrder", { ...mine, workOrder: { $ne: null } }),
    Conversation.distinct("serviceAgreement", {
      ...mine,
      serviceAgreement: { $ne: null },
    }),
    getOwnerDocumentScope(user._id),
  ]);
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
    workOrder: { $in: [null, ...wos] },
    serviceAgreement: { $in: [null, ...sas] },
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

/** join_conversation: participant, and in scope for an owner */
const canJoinConversation = async (user, conversationId) => {
  const conversation = await Conversation.findOne({
    _id: conversationId,
    participants: user._id,
  })
    .select("workOrder serviceAgreement")
    .lean();
  return Boolean(conversation) && isConversationInScope(user, conversation);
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
  isParticipant,
  isConversationInScope,
  conversationScopeFilter,
  canJoinWorkOrderRoom,
  canJoinConversation,
  conversationTargetError,
};
