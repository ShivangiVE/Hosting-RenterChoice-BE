const Conversation = require("../models/Communication/Conversation");
const Message = require("../models/Communication/Message");
const User = require("../models/User");
const WorkOrder = require("../models/WorkOrder");
const { canSendMessage } = require("../domain/chatPolicy");
const {
  VENDOR_CHAT_READ_ROLES,
  VENDOR_CHAT_SEND_ROLES,
} = require("../constants/roles");
const {
  VENDOR_CHAT_FILTER,
  isVendorChat,
  isVendorChatSourceInScope,
  canReadVendorChat,
} = require("../utils/vendorChatAccess");
const { toObjectIdString } = require("./audit/auditScope");
const {
  notifyNewMessage,
  clearNotifications,
} = require("./vendorChatNotifier");

/**
 * Vendor ↔ RC chats for staff (WO / SA details → Communication). The vendor
 * keeps using /api/conversations + /api/messages + the socket, unchanged.
 * Only the staff side has unread / lastReadAt (never sent to the vendor).
 * Nothing here logs message text, names or emails.
 */

const MAX_TEXT = 2000;
const PREVIEW_LENGTH = 200;
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const NOT_FOUND = "Chat not found";

const fail = (message, statusCode) =>
  Object.assign(new Error(message), { statusCode, expected: true });

const clamp = (value, fallback, max) =>
  Math.min(Math.max(parseInt(value, 10) || fallback, 1), max);

const requireId = (value, label) => {
  const id = toObjectIdString(value);
  if (!id) throw fail(`Invalid ${label} id`, 400);
  return id;
};

const readMessageInput = (body) => {
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  if (!text) throw fail("Message cannot be empty", 400);
  if (text.length > MAX_TEXT) {
    throw fail(`Message must be ${MAX_TEXT} characters or fewer`, 400);
  }
  const clientId = body?.clientId;
  if (clientId == null) return { text, clientId: null };
  if (typeof clientId !== "string" || !CLIENT_ID_RE.test(clientId)) {
    throw fail("Invalid clientId", 400);
  }
  return { text, clientId };
};

const plain = (doc) =>
  typeof doc?.toObject === "function" ? doc.toObject() : doc;

const personName = (u) =>
  u?.preferredName ||
  [u?.firstName, u?.lastName].filter(Boolean).join(" ") ||
  "";

// ─── DTO ────────────────────────────────────────────────────────────────────
const CHAT_POPULATE = [
  {
    path: "participants",
    select: "preferredName firstName lastName role profileImage company",
    populate: { path: "company", select: "companyName" },
  },
  { path: "workOrder", select: "workOrderNumber status" },
  { path: "serviceAgreement", select: "serviceAgreementNumber status" },
  {
    path: "lastMessage",
    select: "content createdAt sender",
    populate: { path: "sender", select: "preferredName firstName lastName role" },
  },
];

const toChatDTO = (c) => {
  const vendor = (c.participants || []).find((p) => p?.role === "Vendor");
  return {
    _id: c._id,
    vendor: {
      _id: vendor?._id || null,
      name: personName(vendor) || "Vendor",
      companyName: vendor?.company?.companyName || "",
      profileImage: vendor?.profileImage || "",
    },
    workOrder: c.workOrder
      ? { _id: c.workOrder._id, number: c.workOrder.workOrderNumber || "" }
      : null,
    serviceAgreement: c.serviceAgreement
      ? {
          _id: c.serviceAgreement._id,
          number: c.serviceAgreement.serviceAgreementNumber || "",
        }
      : null,
    lastMessage: c.lastMessage
      ? {
          // First line only
          preview: String(c.lastMessage.content || "")
            .split(/\r?\n/)[0]
            .slice(0, PREVIEW_LENGTH),
          createdAt: c.lastMessage.createdAt,
          senderName: personName(c.lastMessage.sender),
          fromVendor: c.lastMessage.sender?.role === "Vendor",
        }
      : null,
    lastMessageAt: c.lastMessage?.createdAt || null,
    unreadCount: c.unread?.staff || 0,
    createdAt: c.createdAt,
  };
};

const time = (c) => new Date(c.lastMessage?.createdAt || 0).getTime();

// ─── Loading ────────────────────────────────────────────────────────────────
const LOAD_FIELDS =
  "type kind portfolio workOrder serviceAgreement participants unread lastReadAt";

// Role gate before any id check: other roles always get 404
const requireReader = (user) => {
  if (!VENDOR_CHAT_READ_ROLES.includes(user?.role)) throw fail(NOT_FOUND, 404);
};

/** The chat, or 404 when missing / not a vendor chat / out of scope / role */
const loadChat = async (user, id) => {
  requireReader(user);
  const conversation = await Conversation.findById(requireId(id, "chat"))
    .select(LOAD_FIELDS)
    .lean();
  if (!conversation || !(await canReadVendorChat(user, conversation))) {
    throw fail(NOT_FOUND, 404);
  }
  return conversation;
};

/** Policy as in the socket / HTTP send (closed WO rules) */
const policyAllows = async (user, conversation, participantIds) => {
  if (!conversation.workOrder) return true;
  const [wo, receiverRoles] = await Promise.all([
    WorkOrder.findById(conversation.workOrder).select("status").lean(),
    User.find({
      _id: { $in: participantIds, $ne: user._id },
    }).distinct("role"),
  ]);
  return canSendMessage({
    senderRole: user.role,
    receiverRoles,
    workOrderStatus: wo?.status || null,
  });
};

const canReply = async (user, conversation) =>
  VENDOR_CHAT_SEND_ROLES.includes(user.role) &&
  policyAllows(user, conversation, [
    ...(conversation.participants || []),
    user._id,
  ]);

// ─── Lists ──────────────────────────────────────────────────────────────────
const SOURCE_FIELD = {
  workOrder: "workOrder",
  serviceAgreement: "serviceAgreement",
};

exports.listForSource = async (user, type, id, query = {}) => {
  requireReader(user);
  const field = SOURCE_FIELD[type];
  const label = type === "workOrder" ? "work order" : "service agreement";
  const sourceId = requireId(id, label);
  if (!field || !(await isVendorChatSourceInScope(user, type, sourceId))) {
    throw fail(NOT_FOUND, 404);
  }

  const page = clamp(query.page, 1, 100000);
  const limit = clamp(query.limit, 10, 100);
  const rows = await Conversation.find({
    ...VENDOR_CHAT_FILTER,
    [field]: sourceId,
    lastMessage: { $ne: null },
  })
    .select(`${LOAD_FIELDS} lastMessage createdAt`)
    .populate(CHAT_POPULATE)
    .lean();

  // A handful per WO / SA: newest message first, sorted here
  const sorted = rows
    .filter(isVendorChat)
    .sort((a, b) => time(b) - time(a) || String(b._id).localeCompare(String(a._id)));
  const total = sorted.length;
  return {
    chats: sorted.slice((page - 1) * limit, page * limit).map(toChatDTO),
    pagination: {
      current: page,
      pages: Math.max(Math.ceil(total / limit), 1),
      total,
      limit,
    },
  };
};

exports.getChat = async (user, id) => {
  const base = await loadChat(user, id);
  const conversation = await Conversation.findById(base._id)
    .select(`${LOAD_FIELDS} lastMessage createdAt`)
    .populate(CHAT_POPULATE)
    .lean();
  if (!conversation) throw fail(NOT_FOUND, 404);

  const canSend = await canReply(user, base);
  return {
    chat: {
      ...toChatDTO(conversation),
      canSend,
      readOnly: !canSend,
      otherSideReadAt: null, // the vendor side has no read receipts
    },
  };
};

// ─── Thread ─────────────────────────────────────────────────────────────────
// Opaque cursor: createdAt + _id, so equal timestamps never skip a message
const toCursor = (m) => `${new Date(m.createdAt).getTime()}_${m._id}`;
const readCursor = (value) => {
  if (value === undefined || value === "") return null;
  const [, ms, id] = /^(\d{1,15})_([a-f0-9]{24})$/.exec(String(value)) || [];
  if (!id) throw fail("Invalid cursor", 400);
  return { date: new Date(Number(ms)), id };
};

exports.getMessages = async (user, id, query = {}) => {
  const conversation = await loadChat(user, id);
  const cursor = readCursor(query.before);
  const limit = clamp(query.limit, 20, 50);

  const rows = await Message.find({
    conversation: conversation._id,
    ...(cursor && {
      $or: [
        { createdAt: { $lt: cursor.date } },
        { createdAt: cursor.date, _id: { $lt: cursor.id } },
      ],
    }),
  })
    .populate("sender", "preferredName role profileImage")
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit + 1)
    .lean();

  const hasMore = rows.length > limit;
  const messages = rows.slice(0, limit);
  return {
    nextCursor: hasMore ? toCursor(messages[messages.length - 1]) : null,
    hasMore,
    messages: messages.reverse(), // oldest → newest
    otherSideReadAt: null,
  };
};

// ─── Sending ────────────────────────────────────────────────────────────────
const room = (conversationId) => `conversation:${conversationId}`;

// Required here: socket.js is not loaded in scripts. Never throws.
const withIO = (fn) => {
  try {
    fn(require("../../socket").getIO());
  } catch (err) {
    console.error("Vendor chat live delivery failed:", err?.name);
  }
};

const saveMessage = async (conversationId, sender, { text, clientId }) => {
  try {
    const doc = await Message.create({
      conversation: conversationId,
      sender: sender._id,
      content: text,
      ...(clientId && { clientId }),
    });
    return { doc, duplicate: false };
  } catch (err) {
    if (err?.code !== 11000 || !clientId) throw err;
    // Retry of a send that was already saved
    const doc = await Message.findOne({
      conversation: conversationId,
      sender: sender._id,
      clientId,
    });
    if (!doc) throw err;
    return { doc, duplicate: true };
  }
};

exports.sendMessage = async (user, id, body) => {
  const input = readMessageInput(body);
  const conversation = await loadChat(user, id);
  if (!(await canReply(user, conversation))) {
    throw fail("This chat is read-only.", 409);
  }

  // The replying staff member joins the chat (the vendor sees who replied)
  const isParticipant = (conversation.participants || []).some(
    (p) => String(p) === String(user._id),
  );
  if (!isParticipant) {
    await Conversation.updateOne(
      { _id: conversation._id },
      { $addToSet: { participants: user._id } },
      { timestamps: false },
    );
  }

  const { doc, duplicate } = await saveMessage(conversation._id, user, input);
  // Same as the existing send: lastMessage + updatedAt (vendor list order)
  await Conversation.updateOne(
    { _id: conversation._id },
    { $set: { lastMessage: doc._id } },
  );

  await doc.populate("sender", "preferredName role profileImage");
  const message = plain(doc);

  if (!duplicate) {
    withIO((io) => {
      io.in(`user:${user._id}`).socketsJoin(room(conversation._id));
      io.to(room(conversation._id)).emit("new_message", message);
    });
    exports.onMessageSaved(
      { ...conversation, participants: [...conversation.participants, user._id] },
      user,
    );
  }
  return { message };
};

/** Login As never marks anything as read */
exports.markRead = async (user, id, { impersonated = false } = {}) => {
  const conversation = await loadChat(user, id);
  if (impersonated) return;

  await Conversation.updateOne(
    { _id: conversation._id },
    { $set: { "unread.staff": 0, "lastReadAt.staff": new Date() } },
    { timestamps: false }, // reading must not reorder the vendor's list
  );
  clearNotifications(conversation._id, user).catch((err) =>
    console.error("Vendor chat notifications not cleared:", err?.name),
  );
};

/**
 * Any new message in a vendor chat (this service, /api/messages, socket):
 * vendor wrote → staff unread + staff notified; staff wrote → vendor
 * notified. Fire-and-forget: never throws, never blocks the send.
 */
exports.onMessageSaved = (conversation, sender) => {
  if (!isVendorChat(conversation) || !sender) return;
  (async () => {
    if (sender.role === "Vendor") {
      await Conversation.updateOne(
        { _id: conversation._id },
        { $inc: { "unread.staff": 1 } },
        { timestamps: false },
      );
    }
    await notifyNewMessage(conversation, sender);
  })().catch((err) => console.error("Vendor chat after-send failed:", err?.name));
};
