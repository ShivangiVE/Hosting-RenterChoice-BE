const { sendSuccess, sendError } = require("../../utils/response");
const service = require("../../services/vendorChatService");

// Expected refusals keep their status; anything else is logged by name only
// (an error object could carry message text)
const handle = (fn) => async (req, res) => {
  try {
    return await fn(req, res);
  } catch (err) {
    if (err?.expected) return sendError(res, err.message, err.statusCode);
    console.error("Vendor chat error:", err?.name);
    return sendError(res, "Something went wrong. Please try again.", 500);
  }
};

// ─── Staff lists: WO / SA details → Communication ───────────────────────────
exports.getWorkOrderChats = handle(async (req, res) =>
  sendSuccess(
    res,
    "Chats fetched",
    await service.listForSource(req.user, "workOrder", req.params.id, req.query),
  ),
);

exports.getServiceAgreementChats = handle(async (req, res) =>
  sendSuccess(
    res,
    "Chats fetched",
    await service.listForSource(
      req.user,
      "serviceAgreement",
      req.params.id,
      req.query,
    ),
  ),
);

// ─── Thread ─────────────────────────────────────────────────────────────────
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
