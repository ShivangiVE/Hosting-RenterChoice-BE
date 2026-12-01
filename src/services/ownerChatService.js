const Conversation = require("../models/Communication/Conversation");
const Message = require("../models/Communication/Message");
const Building = require("../models/Building");
const User = require("../models/User");
const { getOwnerDocumentScope } = require("../utils/ownerDocumentScope");
const {
  ownerChatKey,
  ownerChatFilter,
  isOwnerChat,
  isOwnerChatOpen,
  canAccessOwnerChat,
} = require("../utils/conversationAccess");
const { toObjectIdString } = require("./audit/auditScope");
const { toSearchRegex } = require("../utils/stringUtils");
const {
  getNewRecipients,
  notifyRecipients,
  clearNotifications,
} = require("./ownerChatNotifier");

/**
 * Owner ↔ Renter's Choice chats. One thread per owner + portfolio + building.
 * Nothing here logs message text, names or emails.
 */

const MAX_TEXT = 2000;
const PREVIEW_LENGTH = 200;
const NO_STAFF_NAME = "Support Team";
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const fail = (message, statusCode) =>
  Object.assign(new Error(message), { statusCode, expected: true });

const clamp = (value, fallback, max) =>
  Math.min(Math.max(parseInt(value, 10) || fallback, 1), max);

const requireId = (value, label) => {
  const id = toObjectIdString(value);
  if (!id) throw fail(`Invalid ${label} id`, 400);
  return id;
};

const sideOf = (user) => (user.role === "Owner" ? "owner" : "staff");
const otherSide = (side) => (side === "owner" ? "staff" : "owner");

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

// ─── Labels / DTOs ──────────────────────────────────────────────────────────
const portfolioLabel = (p) =>
  p?.portfolioName || p?.portfolioAbbreviation || "Portfolio";

// Complex: "Edwards – 12 Main St"; unit: "12 Main St - Unit 4"
const buildingLabel = (b, parentAddress) => {
  const address = b.formData?.address || parentAddress || "";
  if (b.parentBuilding) {
    return [address || "Address not set", b.unitNumber && `Unit ${b.unitNumber}`]
      .filter(Boolean)
      .join(" - ");
  }
  const name = b.formData?.buildingName || b.buildingAbbreviation || "";
  return (
    [...new Set([name, address].filter(Boolean))].join(" – ") ||
    "Address not set"
  );
};

const personName = (u) =>
  u?.preferredName ||
  [u?.firstName, u?.lastName].filter(Boolean).join(" ") ||
  "";

const CHAT_POPULATE = [
  { path: "portfolio", select: "portfolioName portfolioAbbreviation" },
  {
    path: "building",
    select:
      "buildingAbbreviation unitNumber parentBuilding formData.address formData.buildingName",
    populate: { path: "parentBuilding", select: "formData.address" },
  },
  { path: "owner", select: "preferredName firstName lastName profileImage" },
  { path: "lastStaffSender", select: "preferredName firstName lastName" },
  {
    path: "lastMessage",
    select: "content createdAt sender",
    populate: { path: "sender", select: "preferredName firstName lastName role" },
  },
];

const toChatDTO = (c, side) => ({
  _id: c._id,
  portfolio: c.portfolio
    ? { _id: c.portfolio._id, label: portfolioLabel(c.portfolio) }
    : null,
  building: c.building
    ? {
        _id: c.building._id,
        label: buildingLabel(
          c.building,
          c.building.parentBuilding?.formData?.address,
        ),
      }
    : null,
  staffName: personName(c.lastStaffSender) || NO_STAFF_NAME,
  ...(side === "staff" && {
    owner: {
      _id: c.owner?._id || null,
      name: personName(c.owner) || "Owner",
      profileImage: c.owner?.profileImage || "",
    },
  }),
  lastMessage: c.lastMessage
    ? {
        // First line only
        preview: String(c.lastMessage.content || "")
          .split(/\r?\n/)[0]
          .slice(0, PREVIEW_LENGTH),
        createdAt: c.lastMessage.createdAt,
        senderName: personName(c.lastMessage.sender),
        fromOwner: c.lastMessage.sender?.role === "Owner",
      }
    : null,
  lastMessageAt: c.lastMessageAt || null,
  unreadCount: c.unread?.[side] || 0,
  createdAt: c.createdAt,
});

const plain = (doc) => (typeof doc?.toObject === "function" ? doc.toObject() : doc);

// ─── Loading ────────────────────────────────────────────────────────────────
/** The chat, or 404 when missing / not an owner chat / not accessible */
const loadChat = async (user, id) => {
  const conversation = await Conversation.findById(requireId(id, "chat"))
    .select("owner portfolio building unread lastReadAt lastMessageAt")
    .lean();
  if (
    !conversation ||
    !isOwnerChat(conversation) ||
    !(await canAccessOwnerChat(user, conversation))
  ) {
    throw fail("Chat not found", 404);
  }
  return conversation;
};

const listChats = async (filter, side, query) => {
  const page = clamp(query.page, 1, 100000);
  const limit = clamp(query.limit, 10, 100);
  const where = { ...filter, lastMessage: { $ne: null } };

  const [rows, total] = await Promise.all([
    Conversation.find(where)
      .populate(CHAT_POPULATE)
      .sort({ lastMessageAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Conversation.countDocuments(where),
  ]);
  return {
    chats: rows.map((c) => toChatDTO(c, side)),
    pagination: {
      current: page,
      pages: Math.max(Math.ceil(total / limit), 1),
      total,
      limit,
    },
  };
};

exports.listForOwner = async (user, query) =>
  listChats(
    ownerChatFilter(user._id, await getOwnerDocumentScope(user._id)),
    "owner",
    query,
  );

const unitIdsOf = async (buildingIds) =>
  buildingIds.length
    ? Building.find({ parentBuilding: { $in: buildingIds } }).distinct("_id")
    : [];

/** Staff (scope already checked): portfolio chats + its buildings' and units' */
exports.listForPortfolio = async (portfolioId, query) => {
  const buildingIds = await Building.find({
    portfolio: portfolioId,
    parentBuilding: null,
  }).distinct("_id");
  const unitIds = await unitIdsOf(buildingIds);
  return listChats(
    {
      owner: { $ne: null },
      $or: [
        { building: null, portfolio: portfolioId },
        { building: { $in: [...buildingIds, ...unitIds] } },
      ],
    },
    "staff",
    query,
  );
};

/** Staff (scope already checked): this building + its units */
exports.listForBuilding = async (buildingId, query) =>
  listChats(
    {
      owner: { $ne: null },
      building: { $in: [buildingId, ...(await unitIdsOf([buildingId]))] },
    },
    "staff",
    query,
  );

exports.getChat = async (user, id) => {
  const base = await loadChat(user, id);
  const conversation = await Conversation.findById(base._id)
    .populate(CHAT_POPULATE)
    .lean();
  if (!conversation) throw fail("Chat not found", 404);

  const side = sideOf(user);
  const canSend = side === "owner" || (await isOwnerChatOpen(base));
  return {
    chat: {
      ...toChatDTO(conversation, side),
      canSend,
      otherSideReadAt: conversation.lastReadAt?.[otherSide(side)] || null,
    },
  };
};

// ─── Options (start screen) ─────────────────────────────────────────────────
const OPTION_FIELDS =
  "buildingAbbreviation unitNumber parentBuilding formData.address formData.buildingName";

exports.getOptions = async (user, query) => {
  const scope = await getOwnerDocumentScope(user._id);
  const portfolios = scope.portfolios
    .map((p) => ({ _id: p._id, label: portfolioLabel(p) }))
    .sort((a, b) => a.label.localeCompare(b.label));
  if (!query.portfolioId) return { portfolios, buildings: [], hasMore: false };

  const portfolioId = requireId(query.portfolioId, "portfolio");
  if (!scope.portfolioIds.some((id) => String(id) === portfolioId)) {
    throw fail("Portfolio not found", 404);
  }

  const limit = clamp(query.limit, 50, 500);
  const inPortfolio = scope.buildings.filter(
    (b) => String(b.ownerPortfolioId) === portfolioId,
  );
  const filter = { _id: { $in: inPortfolio.map((b) => b._id) } };

  const term =
    typeof query.search === "string" ? query.search.trim().slice(0, 100) : "";
  if (term) {
    const rx = toSearchRegex(term);
    const byAddress = [{ "formData.address": rx }, { "formData.fullAddress": rx }];
    // A name finds the complex, an address finds its units too
    filter.$or = [
      {
        parentBuilding: null,
        $or: [
          { buildingAbbreviation: rx },
          { "formData.buildingName": rx },
          ...byAddress,
        ],
      },
      { parentBuilding: { $ne: null }, $or: [{ unitNumber: rx }, ...byAddress] },
    ];
  }

  const rows = await Building.find(filter)
    .select(OPTION_FIELDS)
    .sort({ parentBuilding: 1, "formData.address": 1, unitNumber: 1, _id: 1 })
    .limit(limit + 1)
    .lean();

  // Units without their own address show the building's
  const addressById = new Map(
    inPortfolio.map((b) => [String(b._id), b.formData?.address]),
  );
  return {
    portfolios,
    buildings: rows.slice(0, limit).map((b) => ({
      _id: b._id,
      label: buildingLabel(b, addressById.get(String(b.parentBuilding))),
    })),
    hasMore: rows.length > limit,
  };
};

// ─── Sending ────────────────────────────────────────────────────────────────
const room = (conversation) => `conversation:${conversation._id}`;

// Required here: socket.js is not loaded in scripts. Never throws.
const withIO = (fn) => {
  try {
    fn(require("../../socket").getIO());
  } catch (err) {
    console.error("Owner chat live delivery failed:", err?.name);
  }
};

const emitMessage = (conversation, message) =>
  withIO((io) => io.to(room(conversation)).emit("new_message", message));

const joinUsers = (conversation, userIds) =>
  withIO((io) =>
    io.in(userIds.map((id) => `user:${id}`)).socketsJoin(room(conversation)),
  );

/** Live + notifications. Runs after the response is decided; never throws. */
const deliver = async ({ conversation, message, sender, side, created }) => {
  // Open sockets of the owner are not in a brand new room yet
  if (created) joinUsers(conversation, [conversation.owner]);
  else emitMessage(conversation, message);

  let recipients = [];
  try {
    recipients = await getNewRecipients(conversation, side);
  } catch (err) {
    console.error("Owner chat recipients failed:", err?.name);
  }
  if (created) {
    if (recipients.length) {
      joinUsers(
        conversation,
        recipients.map((r) => r._id),
      );
    }
    emitMessage(conversation, message);
  }
  await notifyRecipients({ conversation, recipients, sender, side });
};

const saveMessage = async (conversation, sender, { text, clientId }) => {
  try {
    const doc = await Message.create({
      conversation: conversation._id,
      sender: sender._id,
      content: text,
      ...(clientId && { clientId }),
    });
    return { doc, duplicate: false };
  } catch (err) {
    if (err?.code !== 11000 || !clientId) throw err;
    // Retry of a send that was already saved
    const doc = await Message.findOne({
      conversation: conversation._id,
      sender: sender._id,
      clientId,
    });
    if (!doc) throw err;
    return { doc, duplicate: true };
  }
};

const addMessage = async ({ conversation, sender, input, created }) => {
  const side = sideOf(sender);
  const { doc, duplicate } = await saveMessage(conversation, sender, input);

  // Newest message wins, whatever order parallel sends finish in. Also run for
  // a retry: the first attempt may have stopped before this.
  await Conversation.updateOne(
    {
      _id: conversation._id,
      $or: [{ lastMessageAt: null }, { lastMessageAt: { $lte: doc.createdAt } }],
    },
    {
      $set: {
        lastMessage: doc._id,
        lastMessageAt: doc.createdAt,
        ...(side === "staff" && { lastStaffSender: sender._id }),
      },
    },
  );
  if (!duplicate) {
    await Conversation.updateOne(
      { _id: conversation._id },
      { $inc: { [`unread.${otherSide(side)}`]: 1 } },
    );
  }

  await doc.populate("sender", "preferredName role profileImage");
  const message = plain(doc);

  if (!duplicate) {
    deliver({ conversation, message, sender, side, created }).catch((err) =>
      console.error("Owner chat delivery failed:", err?.name),
    );
  }
  return message;
};

/** Find or create the thread (two parallel starts share one) */
const findOrCreateChat = async (key) => {
  const FIELDS = "owner portfolio building lastMessageAt";
  const existing = await Conversation.findOne(key).select(FIELDS).lean();
  // No message yet = an earlier start stopped half way: treat it as new
  if (existing) {
    return { conversation: existing, created: !existing.lastMessageAt };
  }
  try {
    const doc = await Conversation.create({
      ...key,
      participants: [key.owner],
      type: "support",
      unread: { owner: 0, staff: 0 },
      lastReadAt: {},
    });
    return { conversation: plain(doc), created: true };
  } catch (err) {
    if (err?.code !== 11000) throw err;
    const raced = await Conversation.findOne(key).select(FIELDS).lean();
    if (!raced) throw err;
    return { conversation: raced, created: false };
  }
};

/** Owner: start a chat, or continue the existing one for that topic */
exports.startChat = async (user, body) => {
  const input = readMessageInput(body);
  const portfolioId = requireId(body?.portfolioId, "portfolio");
  const buildingId = body?.buildingId
    ? requireId(body.buildingId, "building")
    : null;

  const scope = await getOwnerDocumentScope(user._id);
  if (!scope.portfolioIds.some((id) => String(id) === portfolioId)) {
    throw fail("Portfolio not found", 404);
  }
  if (
    buildingId &&
    !scope.buildings.some(
      (b) =>
        String(b._id) === buildingId &&
        String(b.ownerPortfolioId) === portfolioId,
    )
  ) {
    throw fail("Building not found", 404);
  }

  const { conversation, created } = await findOrCreateChat(
    ownerChatKey(user._id, portfolioId, buildingId),
  );
  const message = await addMessage({
    conversation,
    sender: user,
    input,
    created,
  });
  const { chat } = await exports.getChat(user, String(conversation._id));
  return { chat, message, created };
};

exports.sendMessage = async (user, id, body) => {
  const input = readMessageInput(body);
  const conversation = await loadChat(user, id);
  if (user.role !== "Owner" && !(await isOwnerChatOpen(conversation))) {
    throw fail(
      "This chat is read-only: the owner no longer has access to this portfolio.",
      409,
    );
  }
  return {
    message: await addMessage({
      conversation,
      sender: user,
      input,
      created: false,
    }),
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

exports.getMessages = async (user, id, query) => {
  const cursor = readCursor(query.before);
  const limit = clamp(query.limit, 20, 50);
  const conversation = await loadChat(user, id);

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
    otherSideReadAt:
      conversation.lastReadAt?.[otherSide(sideOf(user))] || null,
  };
};

/** Login As never marks anything as read */
exports.markRead = async (user, id, { impersonated = false } = {}) => {
  const conversation = await loadChat(user, id);
  if (impersonated) return;

  const side = sideOf(user);
  await Conversation.updateOne(
    { _id: conversation._id },
    { $set: { [`unread.${side}`]: 0, [`lastReadAt.${side}`]: new Date() } },
    { timestamps: false }, // reading must not reorder lists
  );
  clearNotifications(conversation._id, user, side).catch((err) =>
    console.error("Owner chat notifications not cleared:", err?.name),
  );
};
