const express = require("express");
const { protect, authorize } = require("../../middleware/authMiddleware");
const { createUserLimiter } = require("../../middleware/userRateLimiter");
const {
  getContacts,
  startChat,
  getOwnerInbox,
  getChats,
  getChat,
  getMessages,
  sendMessage,
  markRead,
} = require("../../controllers/communication/clerkChatController");

// Inspection Clerk ↔ owner chats. Owners reply only (they never start one).
const router = express.Router();

const clerkOnly = [protect, authorize("InspectionClerk")];
const clerkOrOwner = [protect, authorize("InspectionClerk", "Owner")];

// One counter for both ways of sending (same limits as owner chats)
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

// ── Clerk ──
router.get("/contacts", ...clerkOnly, getContacts);
router.post("/", ...clerkOnly, startLimiter, messageLimiter, startChat);

// ── Owner: owner chats + clerk chats in one list (before /:id) ──
router.get("/owner-inbox", protect, authorize("Owner"), getOwnerInbox);

// ── Both ──
router.get("/", ...clerkOrOwner, getChats);
router.get("/:id", ...clerkOrOwner, getChat);
router.get("/:id/messages", ...clerkOrOwner, getMessages);
router.post("/:id/messages", ...clerkOrOwner, messageLimiter, sendMessage);
router.post("/:id/read", ...clerkOrOwner, markRead);

module.exports = router;
