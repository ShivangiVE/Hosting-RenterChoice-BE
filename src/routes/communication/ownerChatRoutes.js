const express = require("express");
const { protect, authorize } = require("../../middleware/authMiddleware");
const { createUserLimiter } = require("../../middleware/userRateLimiter");
const { INTERNAL_ROLES } = require("../../constants/roles");
const {
  getOwnerChats,
  getOptions,
  startChat,
  getPortfolioChats,
  getBuildingChats,
  getChat,
  getMessages,
  sendMessage,
  markRead,
} = require("../../controllers/communication/ownerChatController");

const router = express.Router();

const ownerOnly = [protect, authorize("Owner")];
const staffOnly = [protect, authorize(...INTERNAL_ROLES)];
const ownerOrStaff = [protect, authorize("Owner", ...INTERNAL_ROLES)];

// One counter for both ways of sending
const messageLimiter = createUserLimiter({
  windowMs: 60 * 1000,
  max: 20,
  message: "You're sending messages too quickly. Please wait a moment.",
});
const startLimiter = createUserLimiter({
  windowMs: 60 * 60 * 1000,
  max: 10,
  message: "Too many new conversations. Please try again later.",
});

// ── Owner ──
router.get("/", ...ownerOnly, getOwnerChats);
router.get("/options", ...ownerOnly, getOptions);
router.post("/", ...ownerOnly, startLimiter, messageLimiter, startChat);

// ── Staff: Portfolio / Building details → Communication ──
router.get("/portfolio/:id", ...staffOnly, getPortfolioChats);
router.get("/building/:id", ...staffOnly, getBuildingChats);

// ── Thread ──
router.get("/:id", ...ownerOrStaff, getChat);
router.get("/:id/messages", ...ownerOrStaff, getMessages);
router.post("/:id/messages", ...ownerOrStaff, messageLimiter, sendMessage);
router.post("/:id/read", ...ownerOrStaff, markRead);

module.exports = router;
