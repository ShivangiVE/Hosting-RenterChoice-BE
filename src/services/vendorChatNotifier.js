const Notification = require("../models/Notification");
const User = require("../models/User");
const WorkOrder = require("../models/WorkOrder");
const ServiceAgreement = require("../models/ServiceAgreement");
const { findVendorChatStaffIds } = require("../utils/vendorChatStaff");
const { vendorChatSource } = require("../utils/vendorChatAccess");
const {
  createNotification,
  resolveNotificationsForEntity,
} = require("./notificationService");

/**
 * Vendor chat notifications. Never contain the message text.
 * One unread notification per user per chat; reading the chat clears it.
 */

const MESSAGE = "VENDOR_CHAT_MESSAGE"; // vendor wrote → staff
const REPLY = "VENDOR_CHAT_REPLY"; // staff wrote → vendor

const activeUsers = (filter) =>
  User.find({ ...filter, isActive: { $ne: false } })
    .select("_id role")
    .lean();

const notSender = (users, sender) =>
  users.filter((u) => String(u._id) !== String(sender._id));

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

/** In-scope active staff; nobody in scope → active Admins */
const findStaff = async (conversation) => {
  const { type, id } = vendorChatSource(conversation);
  const ids = await findVendorChatStaffIds(
    type === "workOrder" ? { workOrderId: id } : { serviceAgreementId: id },
  );
  const staff = ids.length ? await activeUsers({ _id: { $in: ids } }) : [];
  return staff.length ? staff : activeUsers({ role: "Admin" });
};

const findVendors = (conversation) =>
  activeUsers({ _id: { $in: conversation.participants || [] }, role: "Vendor" });

const sourceLabel = async (conversation) => {
  const { type, id } = vendorChatSource(conversation);
  if (type === "workOrder") {
    const wo = await WorkOrder.findById(id).select("workOrderNumber").lean();
    return wo?.workOrderNumber
      ? `work order ${wo.workOrderNumber}`
      : "a work order";
  }
  const sa = await ServiceAgreement.findById(id)
    .select("serviceAgreementNumber")
    .lean();
  return sa?.serviceAgreementNumber
    ? `service agreement ${sa.serviceAgreementNumber}`
    : "a service agreement";
};

/** After a message is saved in a vendor chat. Never throws. */
const notifyNewMessage = async (conversation, sender) => {
  try {
    const fromVendor = sender.role === "Vendor";
    const type = fromVendor ? MESSAGE : REPLY;
    const everyone = fromVendor
      ? await findStaff(conversation)
      : await findVendors(conversation);
    const recipients = await withoutUnread(
      notSender(everyone, sender),
      type,
      conversation._id,
    );
    if (!recipients.length) return;

    const about = await sourceLabel(conversation);
    const vendorName = sender.preferredName || "A vendor"; // never the email
    const { type: sourceType, id } = vendorChatSource(conversation);

    const results = await Promise.allSettled(
      recipients.map((r) =>
        createNotification({
          user: r._id,
          role: r.role,
          type,
          title: fromVendor
            ? "New Vendor Message"
            : "New Message from Renter's Choice",
          message: fromVendor
            ? `${vendorName} sent a message about ${about}.`
            : `You have a new message about ${about}.`,
          entityType: "Conversation",
          entityId: conversation._id,
          metadata: {
            chatKind: "vendor",
            workOrderId: sourceType === "workOrder" ? String(id) : null,
            serviceAgreementId:
              sourceType === "serviceAgreement" ? String(id) : null,
          },
          actorId: sender._id,
        }),
      ),
    );
    results
      .filter((r) => r.status === "rejected")
      .forEach((r) =>
        console.error("Vendor chat notification failed:", r.reason?.name),
      );
  } catch (err) {
    console.error("Vendor chat notifications failed:", err?.name);
  }
};

/** Staff read the chat: clear their vendor-message notification */
const clearNotifications = (conversationId, user) =>
  resolveNotificationsForEntity(conversationId, MESSAGE, { userId: user._id });

module.exports = { notifyNewMessage, clearNotifications };
