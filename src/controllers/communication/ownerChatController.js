const { sendSuccess, sendError } = require("../../utils/response");
const {
  ensureBuildingInScope,
  ensurePortfolioInScope,
} = require("../../utils/buildingScope");
const service = require("../../services/ownerChatService");

// Expected refusals keep their status; anything else is logged by name only
// (an error object could carry message text)
const handle = (fn) => async (req, res) => {
  try {
    return await fn(req, res);
  } catch (err) {
    if (err?.expected) return sendError(res, err.message, err.statusCode);
    console.error("Owner chat error:", err?.name);
    return sendError(res, "Something went wrong. Please try again.", 500);
  }
};

// ─── Owner ──────────────────────────────────────────────────────────────────
exports.getOwnerChats = handle(async (req, res) =>
  sendSuccess(
    res,
    "Chats fetched",
    await service.listForOwner(req.user, req.query),
  ),
);

exports.getOptions = handle(async (req, res) =>
  sendSuccess(
    res,
    "Options fetched",
    await service.getOptions(req.user, req.query),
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

// ─── Staff lists (same scope as the details pages) ──────────────────────────
exports.getPortfolioChats = handle(async (req, res) => {
  const { id } = req.params;
  if (!(await ensurePortfolioInScope(req, res, id))) return;
  return sendSuccess(
    res,
    "Chats fetched",
    await service.listForPortfolio(id, req.query),
  );
});

exports.getBuildingChats = handle(async (req, res) => {
  const { id } = req.params;
  if (!(await ensureBuildingInScope(req, res, id))) return;
  return sendSuccess(
    res,
    "Chats fetched",
    await service.listForBuilding(id, req.query),
  );
});

// ─── Both ───────────────────────────────────────────────────────────────────
exports.getChat = handle(async (req, res) =>
  sendSuccess(
    res,
    "Chat fetched",
    await service.getChat(req.user, req.params.id),
  ),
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
