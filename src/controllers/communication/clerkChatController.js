const { sendSuccess, sendError } = require("../../utils/response");
const service = require("../../services/clerkChatService");

// Expected refusals keep their status (+ code, e.g. CHAT_BLOCKED); anything
// else is logged by name only (an error object could carry message text)
const handle = (fn) => async (req, res) => {
  try {
    return await fn(req, res);
  } catch (err) {
    if (err?.expected) {
      return sendError(
        res,
        err.message,
        err.statusCode,
        err.errorCode ? { code: err.errorCode } : {},
      );
    }
    console.error("Clerk chat error:", err?.name);
    return sendError(res, "Something went wrong. Please try again.", 500);
  }
};

// ─── Clerk ──────────────────────────────────────────────────────────────────
exports.getContacts = handle(async (req, res) =>
  sendSuccess(
    res,
    "Contacts fetched",
    await service.getContacts(req.user, req.query),
  ),
);

exports.startChat = handle(async (req, res) =>
  sendSuccess(
    res,
    "Message sent",
    await service.startChat(req.user, req.body),
    201,
  ),
);

// ─── Owner ──────────────────────────────────────────────────────────────────
exports.getOwnerInbox = handle(async (req, res) =>
  sendSuccess(
    res,
    "Chats fetched",
    await service.listOwnerInbox(req.user, req.query),
  ),
);

// ─── Clerk + owner ──────────────────────────────────────────────────────────
exports.getChats = handle(async (req, res) =>
  sendSuccess(
    res,
    "Chats fetched",
    await service.listChats(req.user, req.query),
  ),
);

exports.getChat = handle(async (req, res) =>
  sendSuccess(res, "Chat fetched", await service.getChat(req.user, req.params.id)),
);

exports.getMessages = handle(async (req, res) =>
  sendSuccess(
    res,
    "Messages fetched",
    await service.getMessages(req.user, req.params.id, req.query),
  ),
);

exports.sendMessage = handle(async (req, res) =>
  sendSuccess(
    res,
    "Message sent",
    await service.sendMessage(req.user, req.params.id, req.body),
    201,
  ),
);

exports.markRead = handle(async (req, res) => {
  await service.markRead(req.user, req.params.id, {
    impersonated: Boolean(req.isImpersonated),
  });
  return sendSuccess(res, "Chat marked as read");
});
