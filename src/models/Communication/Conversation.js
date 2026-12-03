const mongoose = require("mongoose");

// One number / date per side of an owner chat (staff side = shared team inbox)
const perSide = (type) =>
  new mongoose.Schema({ owner: type, staff: type }, { _id: false });

const conversationSchema = new mongoose.Schema(
  {
    participants: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    type: {
      type: String,
      enum: ["direct", "group", "support"],
      default: "direct",
    },
    workOrder: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "WorkOrder",
      default: null,
    },
    serviceAgreement: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ServiceAgreement",
      default: null,
    },
    lastMessage: { type: mongoose.Schema.Types.ObjectId, ref: "Message" },

    // ── Owner chats only (services/ownerChatService). No defaults, so other
    // conversations keep exactly the fields they had. ──
    owner: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    portfolio: { type: mongoose.Schema.Types.ObjectId, ref: "Portfolio" },
    // Building or unit; null = the whole portfolio
    building: { type: mongoose.Schema.Types.ObjectId, ref: "Building" },
    lastMessageAt: Date,
    lastStaffSender: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    unread: { type: perSide(Number), default: undefined },
    lastReadAt: { type: perSide(Date), default: undefined },
  },
  { timestamps: true },
);

// A user's chats, newest first (chat list, socket connect)
conversationSchema.index({ participants: 1, updatedAt: -1 });

// Owner chats: one thread per owner + portfolio + building
conversationSchema.index(
  { owner: 1, portfolio: 1, building: 1 },
  {
    unique: true,
    partialFilterExpression: { owner: { $type: "objectId" } },
  },
);
// Staff lists (portfolio / building details)
conversationSchema.index({ portfolio: 1, lastMessageAt: -1 });
conversationSchema.index({ portfolio: 1, building: 1, lastMessageAt: -1, _id: -1 });
conversationSchema.index({ building: 1, lastMessageAt: -1 });

module.exports = mongoose.model("Conversation", conversationSchema);
