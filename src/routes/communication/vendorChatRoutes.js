const express = require("express");
const { protect } = require("../../middleware/authMiddleware");
const { createUserLimiter } = require("../../middleware/userRateLimiter");
const {
  getWorkOrderChats,
  getServiceAgreementChats,
  getChat,
  getMessages,
  sendMessage,
  markRead,
} = require("../../controllers/communication/vendorChatController");

const router = express.Router();

// Staff only. The role check (VENDOR_CHAT_READ_ROLES) is in the service so
// every other role gets 404 "Chat not found", never 403.
const messageLimiter = createUserLimiter({
  windowMs: 60 * 1000,
  max: 20,
  message: "You're sending messages too quickly. Please wait a moment.",
});

router.get("/work-order/:id", protect, getWorkOrderChats);
router.get("/service-agreement/:id", protect, getServiceAgreementChats);

router.get("/:id", protect, getChat);
router.get("/:id/messages", protect, getMessages);
router.post("/:id/messages", protect, messageLimiter, sendMessage);
router.post("/:id/read", protect, markRead);

module.exports = router;
