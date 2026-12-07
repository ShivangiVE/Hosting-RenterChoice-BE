const Conversation = require("../models/Communication/Conversation");
const Message = require("../models/Communication/Message");
const User = require("../models/User");
const Notification = require("../models/Notification");
const { getOwnerDocumentScope } = require("../utils/ownerDocumentScope");
const scope = require("../utils/clerkChatScope");
const { ownerChatFilter } = require("../utils/conversationAccess");
const { toOwnerChatDTO, OWNER_CHAT_POPULATE } = require("./ownerChatService");
const { toObjectIdString } = require("./audit/auditScope");
const {
  createNotification,
  resolveNotificationsForEntity,
} = require("./notificationService");

/**
 * Inspection Clerk ↔ owner chats (/api/clerk-chats). One thread per
 * clerk + contact + building/unit + inspection request / work order.
 * Same limits as owner chats. Nothing here logs message text, names or emails.
 */

const MAX_TEXT = 2000;
const PREVIEW_LENGTH = 200;
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SENDER_FIELDS = "preferredName role profileImage";
const PERSON_FIELDS = "preferredName firstName lastName profileImage role";
const CHAT_FIELDS =
  "kind clerk contact participantType building unit inspectionRequest workOrder lastMessage lastMessageAt unread lastReadAt createdAt";

// Stored sides (shared schema with owner chats): owner = contact, staff = clerk
const CLERK_SIDE = "staff";
const CONTACT_SIDE = "owner";
const sideOf = (user) =>
  user.role === "InspectionClerk" ? CLERK_SIDE : CONTACT_SIDE;
const otherSide = (side) => (side === CLERK_SIDE ? CONTACT_SIDE : CLERK_SIDE);

// side = who WROTE the message
const TYPE_BY_SENDER = {
  [CLERK_SIDE]: "CLERK_CHAT_FROM_CLERK",
  [CONTACT_SIDE]: "CLERK_CHAT_FROM_OWNER",
};

const fail = (message, statusCode, errorCode) =>
  Object.assign(new Error(message), {
    statusCode,
    expected: true,
    ...(errorCode && { errorCode }),
  });

const failBlocked = (state) =>
  fail(state.closedReason.message, 403, "CHAT_BLOCKED");

const clamp = (value, fallback, max) =>
  Math.min(Math.max(parseInt(value, 10) || fallback, 1), max);

const requireId = (value, label) => {
  const id = toObjectIdString(typeof value === "string" ? value : "");
  if (!id) throw fail(`Invalid ${label} id`, 400);
  return id;
};
const optionalId = (value, label) =>
  value == null || value === "" ? null : requireId(value, label);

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

const plain = (doc) => (typeof doc?.toObject === "function" ? doc.toObject() : doc);

// Opaque cursor: <ms>_<id>, so equal timestamps never skip a row
const toCursor = (date, id) => `${new Date(date).getTime()}_${id}`;
const readCursor = (value) => {
  if (value === undefined || value === "") return null;
  const [, ms, id] = /^(\d{1,15})_([a-f0-9]{24})$/.exec(String(value)) || [];
  if (!id) throw fail("Invalid cursor", 400);
  return { date: new Date(Number(ms)), id };
};

// ─── DTOs ───────────────────────────────────────────────────────────────────
const usersById = async (ids) => {
  const list = scope.unique(ids);
  if (!list.length) return new Map();
  const rows = await User.find({ _id: { $in: list } })
    .select(PERSON_FIELDS)
    .lean();
  return new Map(rows.map((u) => [scope.idOf(u._id), u]));
};

const COUNTERPART_FALLBACK = { [CLERK_SIDE]: "Owner", [CONTACT_SIDE]: "Inspection Clerk" };

/** Chat DTOs for `viewer`, batched (users, places, sources, states) */
const toChatDTOs = async (chats, viewer) => {
  if (!chats.length) return [];
  const side = sideOf(viewer);
  const lastIds = chats.map((c) => c.lastMessage).filter(Boolean);

  const [users, places, { states, sources }, lastMessages] = await Promise.all([
    usersById(chats.flatMap((c) => [c.clerk, c.contact])),
    scope.loadPlaces(chats.flatMap((c) => [c.building, c.unit])),
    scope.getChatStates(chats),
    lastIds.length
      ? Message.find({ _id: { $in: scope.unique(lastIds) } })
          .select("content createdAt sender")
          .lean()
      : [],
  ]);
  const lastById = new Map(lastMessages.map((m) => [scope.idOf(m._id), m]));

  return chats.map((c) => {
    const counterpartId = side === CLERK_SIDE ? c.contact : c.clerk;
    const counterpart = users.get(scope.idOf(counterpartId));
    const last = c.lastMessage ? lastById.get(scope.idOf(c.lastMessage)) : null;
    const src = scope.sourceOf(c);
    const srcDoc = src ? sources[src.type].get(src.id) : null;
    const state = states.get(scope.idOf(c._id));

    return {
      _id: c._id,
      kind: scope.CLERK_CHAT_KIND,
      participantType: c.participantType,
      counterpart: {
        _id: counterpartId || null,
        name: scope.personName(counterpart) || COUNTERPART_FALLBACK[side],
        role: counterpart?.role || null,
        profileImage: counterpart?.profileImage || "",
      },
      ...scope.placeDTO(places, c.building, c.unit),
      inspectionRequest:
        src?.type === "inspectionRequest"
          ? scope.sourceDTO(src.type, srcDoc) || { _id: src.id, number: "", status: null }
          : null,
      workOrder:
        src?.type === "workOrder"
          ? scope.sourceDTO(src.type, srcDoc) || { _id: src.id, number: "", status: null }
          : null,
      lastMessage: last
        ? {
            // First line only
            preview: String(last.content || "")
              .split(/\r?\n/)[0]
              .slice(0, PREVIEW_LENGTH),
            createdAt: last.createdAt,
            senderName: scope.personName(users.get(scope.idOf(last.sender))),
            fromMe: scope.sameId(last.sender, viewer._id),
          }
        : null,
      lastMessageAt: c.lastMessageAt || null,
      unreadCount: c.unread?.[side] || 0,
      canSend: state.canSend,
      closedReason: state.closedReason,
      createdAt: c.createdAt,
    };
  });
};

// ─── Loading ────────────────────────────────────────────────────────────────
/** The chat, or 404 when missing / not a clerk chat / not accessible */
const loadChat = async (user, id) => {
  const conversation = await Conversation.findById(requireId(id, "chat"))
    .select(CHAT_FIELDS)
    .lean();
  if (!conversation || !(await scope.canAccessClerkChat(user, conversation))) {
    throw fail("Chat not found", 404);
  }
  return conversation;
};

/** canSend + closedReason of one chat */
const getChatState = async (conversation) => {
  const { states } = await scope.getChatStates([conversation]);
  return states.get(scope.idOf(conversation._id));
};

/**
 * Clerk: their WO chats + IR chats whose IR is assigned to them NOW (any
 * status), so an unassigned / reassigned IR's chat is not listed.
 */
const clerkListFilter = async (clerkId) => {
  const assignedIRs = await scope.SOURCES.inspectionRequest.model.distinct(
    "_id",
    { assignedTo: clerkId },
  );
  return {
    kind: scope.CLERK_CHAT_KIND,
    clerk: clerkId,
    $or: [{ inspectionRequest: null }, { inspectionRequest: { $in: assignedIRs } }],
  };
};

const listFilterFor = async (user) =>
  user.role === "InspectionClerk"
    ? clerkListFilter(user._id)
    : scope.ownerClerkChatFilter(user._id, await getOwnerDocumentScope(user._id));

/** Newest first, cursor = the last row's `nextCursor` */
exports.listChats = async (user, query) => {
  const cursor = readCursor(query.before);
  const limit = clamp(query.limit, 20, 50);

  const where = {
    $and: [
      await listFilterFor(user),
      { lastMessage: { $ne: null } },
      ...(cursor
        ? [
            {
              $or: [
                { lastMessageAt: { $lt: cursor.date } },
                { lastMessageAt: cursor.date, _id: { $lt: cursor.id } },
              ],
            },
          ]
        : []),
    ],
  };

  const rows = await Conversation.find(where)
    .select(CHAT_FIELDS)
    .sort({ lastMessageAt: -1, _id: -1 })
    .limit(limit + 1)
    .lean();
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    chats: await toChatDTOs(page, user),
    hasMore,
    nextCursor: hasMore ? toCursor(last.lastMessageAt, last._id) : null,
  };
};

/**
 * Owner Communication list: owner chats + clerk chats in ONE list, newest
 * first, page / limit with the same pagination as /api/owner-chats. Each row
 * is that kind's usual DTO plus `chatKind` ("owner" | "clerk").
 */
exports.listOwnerInbox = async (user, query) => {
  const page = clamp(query.page, 1, 100000);
  const limit = clamp(query.limit, 10, 100);
  const ownerScope = await getOwnerDocumentScope(user._id);
  const where = {
    lastMessage: { $ne: null },
    $or: [
      ownerChatFilter(user._id, ownerScope),
      scope.ownerClerkChatFilter(user._id, ownerScope),
    ],
  };

  const [rows, total] = await Promise.all([
    Conversation.find(where)
      .select("_id kind")
      .sort({ lastMessageAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Conversation.countDocuments(where),
  ]);

  const idsOf = (clerk) =>
    rows.filter((r) => scope.isClerkChat(r) === clerk).map((r) => r._id);
  const [ownerRows, clerkRows] = await Promise.all([
    idsOf(false).length
      ? Conversation.find({ _id: { $in: idsOf(false) } })
          .populate(OWNER_CHAT_POPULATE)
          .lean()
      : [],
    idsOf(true).length
      ? Conversation.find({ _id: { $in: idsOf(true) } })
          .select(CHAT_FIELDS)
          .lean()
      : [],
  ]);
  const clerkDTOs = await toChatDTOs(clerkRows, user);

  const byId = new Map([
    ...ownerRows.map((c) => [
      scope.idOf(c._id),
      { chatKind: "owner", ...toOwnerChatDTO(c, "owner") },
    ]),
    ...clerkDTOs.map((c) => [
      scope.idOf(c._id),
      { chatKind: scope.CLERK_CHAT_KIND, ...c },
    ]),
  ]);
  return {
    // Page order; a row deleted in between is left out
    chats: rows.map((r) => byId.get(scope.idOf(r._id))).filter(Boolean),
    pagination: {
      current: page,
      pages: Math.max(Math.ceil(total / limit), 1),
      total,
      limit,
    },
  };
};

exports.getChat = async (user, id) => {
  const conversation = await loadChat(user, id);
  const [dto] = await toChatDTOs([conversation], user);
  return {
    chat: {
      ...dto,
      otherSideReadAt:
        conversation.lastReadAt?.[otherSide(sideOf(user))] || null,
    },
  };
};

exports.getContacts = async (user, query) => {
  const participantType = query.participantType || "owner";
  if (!scope.PARTICIPANT_TYPES.includes(participantType)) {
    throw fail("Invalid participantType", 400);
  }
  return scope.listClerkContacts(user, {
    participantType,
    search: query.search,
    limit: clamp(query.limit, 200, 500),
  });
};

// ─── Live + notifications ───────────────────────────────────────────────────
const room = (conversation) => `conversation:${conversation._id}`;

// Required here: socket.js is not loaded in scripts. Never throws.
const withIO = (fn) => {
  try {
    fn(require("../../socket").getIO());
  } catch (err) {
    console.error("Clerk chat live delivery failed:", err?.name);
  }
};

const emitMessage = (conversation, message) =>
  withIO((io) => io.to(room(conversation)).emit("new_message", message));

const joinUsers = (conversation, userIds) =>
  withIO((io) =>
    io.in(userIds.map((id) => `user:${id}`)).socketsJoin(room(conversation)),
  );

/** The other side, when active, able to open it and not already notified */
const getRecipients = async (conversation, side) => {
  const recipientId =
    side === CLERK_SIDE ? conversation.contact : conversation.clerk;
  const recipient = await User.findOne({
    _id: recipientId,
    role: side === CLERK_SIDE ? "Owner" : "InspectionClerk",
    isActive: true,
  })
    .select("_id role")
    .lean();
  if (!recipient || !(await scope.canAccessClerkChat(recipient, conversation))) {
    return [];
  }
  const unread = await Notification.exists({
    user: recipient._id,
    type: TYPE_BY_SENDER[side],
    entityId: conversation._id,
    readAt: null,
    deletedAt: null,
    actionTakenAt: null,
  });
  return unread ? [] : [recipient];
};

const sourceAbout = async (conversation) => {
  const src = scope.sourceOf(conversation);
  if (!src) return "an inspection";
  const { model, numberField, label } = scope.SOURCES[src.type];
  const doc = await model.findById(src.id).select(numberField).lean();
  return doc?.[numberField] ? `${label} ${doc[numberField]}` : `a ${label}`;
};

/** Never contains the message text */
const notify = async ({ conversation, sender, side }) => {
  const recipients = await getRecipients(conversation, side);
  if (!recipients.length) return;
  const about = await sourceAbout(conversation);
  const fromClerk = side === CLERK_SIDE;
  const name =
    sender.preferredName || (fromClerk ? "An inspection clerk" : "An owner"); // never the email

  const results = await Promise.allSettled(
    recipients.map((r) =>
      createNotification({
        user: r._id,
        role: r.role,
        type: TYPE_BY_SENDER[side],
        title: fromClerk
          ? "New Message from Inspection Clerk"
          : "New Owner Message",
        message: `${name} sent you a message about ${about}.`,
        entityType: "Conversation",
        entityId: conversation._id,
        metadata: {
          chatKind: scope.CLERK_CHAT_KIND,
          conversationId: String(conversation._id),
          inspectionRequestId: conversation.inspectionRequest
            ? String(conversation.inspectionRequest)
            : null,
          workOrderId: conversation.workOrder
            ? String(conversation.workOrder)
            : null,
          buildingId: conversation.building ? String(conversation.building) : null,
          unitId: conversation.unit ? String(conversation.unit) : null,
        },
        actorId: sender._id,
      }),
    ),
  );
  results
    .filter((r) => r.status === "rejected")
    .forEach((r) => console.error("Clerk chat notification failed:", r.reason?.name));
};

/** Runs after the response is decided; never throws */
const deliver = async ({ conversation, message, sender, side, created }) => {
  // Open sockets are not in a brand new room yet
  if (created) joinUsers(conversation, [conversation.clerk, conversation.contact]);
  emitMessage(conversation, message);
  await notify({ conversation, sender, side });
};

// ─── Reassignment ───────────────────────────────────────────────────────────
/**
 * An IR was reassigned: its clerk chats move to the new clerk (same thread,
 * full history). One chat at a time; a chat whose move would duplicate
 * another chat's key is skipped (id logged) and the rest still move.
 * Unassigned (no new clerk): nothing moves; canAccessClerkChat already keeps
 * the old clerk out. Never throws. → { moved, skipped } (chat ids)
 */
exports.onInspectionRequestReassigned = async (inspectionRequestId, newClerkId) => {
  const result = { moved: [], skipped: [] };
  const irId = toObjectIdString(
    inspectionRequestId == null ? "" : String(inspectionRequestId),
  );
  const clerkId = toObjectIdString(newClerkId == null ? "" : String(newClerkId));
  if (!irId || !clerkId) return result;

  try {
    const chats = await Conversation.find({
      kind: scope.CLERK_CHAT_KIND,
      inspectionRequest: irId,
      clerk: { $ne: clerkId },
    })
      .select("_id clerk contact")
      .lean();

    for (const chat of chats) {
      try {
        // Filter on the old clerk: a parallel reassignment is not undone
        const { modifiedCount } = await Conversation.updateOne(
          { _id: chat._id, kind: scope.CLERK_CHAT_KIND, clerk: chat.clerk },
          { $set: { clerk: clerkId, participants: [clerkId, chat.contact] } },
          { timestamps: false }, // list order unchanged
        );
        if (modifiedCount) result.moved.push({ ...chat, oldClerk: chat.clerk });
      } catch (err) {
        if (err?.code !== 11000) throw err;
        result.skipped.push(String(chat._id));
        console.warn("Clerk chat not moved (duplicate key):", String(chat._id));
      }
    }

    if (result.moved.length) {
      withIO((io) => {
        result.moved.forEach((chat) => {
          io.in(`user:${chat.oldClerk}`).socketsLeave(room(chat));
          io.in(`user:${clerkId}`).socketsJoin(room(chat));
        });
      });
      // The old clerk's unread "from owner" notices would now open a 404
      const cleared = await Promise.allSettled(
        result.moved.map((chat) =>
          resolveNotificationsForEntity(chat._id, TYPE_BY_SENDER[CONTACT_SIDE], {
            userId: chat.oldClerk,
          }),
        ),
      );
      cleared
        .filter((r) => r.status === "rejected")
        .forEach((r) =>
          console.error("Clerk chat notifications not cleared:", r.reason?.name),
        );
    }
  } catch (err) {
    console.error("Clerk chat reassignment failed:", err?.name);
  }
  return {
    moved: result.moved.map((c) => String(c._id)),
    skipped: result.skipped,
  };
};

// ─── Sending ────────────────────────────────────────────────────────────────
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

const withSender = async (message, sender) => {
  const info = await User.findById(sender._id).select(SENDER_FIELDS).lean();
  return {
    ...message,
    sender: info || {
      _id: sender._id,
      preferredName: sender.preferredName,
      role: sender.role,
      profileImage: sender.profileImage,
    },
  };
};

const addMessage = async ({ conversation, sender, input, created }) => {
  const side = sideOf(sender);
  const { doc, duplicate } = await saveMessage(conversation, sender, input);

  // Newest message wins, whatever order parallel sends finish in. Also run
  // for a retry: the first attempt may have stopped before this.
  await Conversation.updateOne(
    {
      _id: conversation._id,
      $or: [{ lastMessageAt: null }, { lastMessageAt: { $lte: doc.createdAt } }],
    },
    { $set: { lastMessage: doc._id, lastMessageAt: doc.createdAt } },
  );
  if (!duplicate) {
    await Conversation.updateOne(
      { _id: conversation._id },
      { $inc: { [`unread.${otherSide(side)}`]: 1 } },
    );
  }

  const message = await withSender(plain(doc), sender);
  if (!duplicate) {
    deliver({ conversation, message, sender, side, created }).catch((err) =>
      console.error("Clerk chat delivery failed:", err?.name),
    );
  }
  return message;
};

const CHAT_KEY_FIELDS =
  "kind clerk contact participantType building unit inspectionRequest workOrder lastMessageAt";

/** Find or create the thread (two parallel starts share one) */
const findOrCreateChat = async (key, participantType) => {
  const existing = await Conversation.findOne(key).select(CHAT_KEY_FIELDS).lean();
  // No message yet = an earlier start stopped half way: treat it as new
  if (existing) return { conversation: existing, created: !existing.lastMessageAt };
  try {
    const doc = await Conversation.create({
      ...key,
      participantType,
      participants: [key.clerk, key.contact],
      type: "support",
      unread: { owner: 0, staff: 0 },
      lastReadAt: {},
    });
    return { conversation: plain(doc), created: true };
  } catch (err) {
    if (err?.code !== 11000) throw err;
    const raced = await Conversation.findOne(key).select(CHAT_KEY_FIELDS).lean();
    if (!raced) throw err;
    return { conversation: raced, created: false };
  }
};

/** Clerk: start a chat, or continue the existing one for that key */
exports.startChat = async (user, body) => {
  const input = readMessageInput(body);
  const participantType = body?.participantType ?? "owner";
  if (!scope.PARTICIPANT_TYPES.includes(participantType)) {
    throw fail("Invalid participantType", 400);
  }
  if (participantType === "tenant") {
    throw fail("Chats with tenants are not available yet", 400);
  }

  const ownerId = requireId(body?.ownerId, "owner");
  const buildingId = requireId(body?.buildingId, "building");
  const unitId = optionalId(body?.unitId, "unit");
  const inspectionRequestId = optionalId(
    body?.inspectionRequestId,
    "inspection request",
  );
  const workOrderId = optionalId(body?.workOrderId, "work order");
  if (Boolean(inspectionRequestId) === Boolean(workOrderId)) {
    throw fail("Send exactly one of inspectionRequestId or workOrderId", 400);
  }

  // The IR must be assigned to / the WO created by this clerk, on this place
  const source = inspectionRequestId
    ? await scope.findClerkSource(user._id, "inspectionRequest", inspectionRequestId)
    : await scope.findClerkSource(user._id, "workOrder", workOrderId);
  if (
    !source ||
    !scope.sameId(source.doc.building, buildingId) ||
    (scope.idOf(source.doc.unit) || null) !== unitId ||
    !(await scope.isOwnerOfPlace(ownerId, buildingId, unitId))
  ) {
    throw fail("Contact not found", 404);
  }
  if (source.doc.status === "closed") {
    throw failBlocked(scope.blocked("SOURCE_CLOSED", scope.SOURCES[source.type].label));
  }

  const { conversation, created } = await findOrCreateChat(
    {
      kind: scope.CLERK_CHAT_KIND,
      clerk: user._id,
      contact: ownerId,
      building: buildingId,
      unit: unitId,
      inspectionRequest: inspectionRequestId,
      workOrder: workOrderId,
    },
    participantType,
  );
  const message = await addMessage({ conversation, sender: user, input, created });
  const { chat } = await exports.getChat(user, String(conversation._id));
  return { chat, message, created };
};

exports.sendMessage = async (user, id, body) => {
  const input = readMessageInput(body);
  const conversation = await loadChat(user, id);
  const state = await getChatState(conversation);
  if (!state.canSend) throw failBlocked(state);
  return {
    message: await addMessage({ conversation, sender: user, input, created: false }),
  };
};

// ─── Thread ─────────────────────────────────────────────────────────────────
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
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit + 1)
    .lean();

  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const senders = await usersById(page.map((m) => m.sender));
  const messages = page.map((m) => {
    const s = senders.get(scope.idOf(m.sender));
    return {
      ...m,
      sender: s
        ? {
            _id: s._id,
            preferredName: s.preferredName,
            role: s.role,
            profileImage: s.profileImage,
          }
        : m.sender,
    };
  });
  const last = page[page.length - 1];
  return {
    nextCursor: hasMore ? toCursor(last.createdAt, last._id) : null,
    hasMore,
    messages: messages.reverse(), // oldest → newest
    otherSideReadAt: conversation.lastReadAt?.[otherSide(sideOf(user))] || null,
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
  // Clear the notification about the other side's messages
  resolveNotificationsForEntity(conversation._id, TYPE_BY_SENDER[otherSide(side)], {
    userId: user._id,
  }).catch((err) =>
    console.error("Clerk chat notifications not cleared:", err?.name),
  );
};
