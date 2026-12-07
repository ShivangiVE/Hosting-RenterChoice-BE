const {
  VENDOR_CHAT_READ_ROLES,
  VENDOR_CHAT_SEND_ROLES,
} = require("../constants/roles");
const {
  findWorkOrderInScope,
  findServiceAgreementInScope,
} = require("./repairScope");

/**
 * Vendor ↔ RC chats (created by the vendor branch of POST /api/conversations)
 * as seen by staff in WO / SA details → Communication. Staff need not be
 * participants: the WO / SA scope decides, per call, never cached.
 */

// Only the vendor branch creates "group" chats; clerk / owner chats excluded
const VENDOR_CHAT_FILTER = { type: "group", kind: null, portfolio: null };

const isVendorChat = (conversation) =>
  Boolean(
    conversation &&
      conversation.type === "group" &&
      !conversation.kind &&
      !conversation.portfolio &&
      (conversation.workOrder || conversation.serviceAgreement),
  );

/** The WO / SA a vendor chat is about */
const vendorChatSource = (conversation) =>
  conversation.workOrder
    ? { type: "workOrder", id: conversation.workOrder }
    : { type: "serviceAgreement", id: conversation.serviceAgreement };

/** Role first: team scope is never resolved for any other role */
const isVendorChatSourceInScope = async (user, type, id) => {
  if (!VENDOR_CHAT_READ_ROLES.includes(user?.role)) return false;
  const find =
    type === "workOrder" ? findWorkOrderInScope : findServiceAgreementInScope;
  return Boolean(await find({ user }, String(id), "_id"));
};

const canReadVendorChat = async (user, conversation) => {
  if (!isVendorChat(conversation)) return false;
  const { type, id } = vendorChatSource(conversation);
  return isVendorChatSourceInScope(user, type, id);
};

const canSendVendorChat = async (user, conversation) =>
  VENDOR_CHAT_SEND_ROLES.includes(user?.role) &&
  canReadVendorChat(user, conversation);

module.exports = {
  VENDOR_CHAT_FILTER,
  isVendorChat,
  vendorChatSource,
  isVendorChatSourceInScope,
  canReadVendorChat,
  canSendVendorChat,
};
