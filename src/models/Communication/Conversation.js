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

    // ── Clerk chats only (services/clerkChatService): Inspection Clerk ↔
    // owner (tenant later) about ONE inspection request OR ONE work order
    // (`workOrder` above). `building` = top-level building; unread / lastReadAt
    // reuse the sides: owner = contact, staff = clerk. No defaults. ──
    kind: { type: String, enum: ["clerk"] },
    clerk: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    contact: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    participantType: { type: String, enum: ["owner", "tenant"] },
    unit: { type: mongoose.Schema.Types.ObjectId, ref: "Building" },
    inspectionRequest: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "InspectionRequest",
    },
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

// Clerk chats: one thread per clerk + contact + place + IR / WO
const CLERK_CHATS_ONLY = { partialFilterExpression: { kind: "clerk" } };
conversationSchema.index(
  {
    clerk: 1,
    contact: 1,
    building: 1,
    unit: 1,
    inspectionRequest: 1,
    workOrder: 1,
  },
  { unique: true, name: "clerk_chat_key", ...CLERK_CHATS_ONLY },
);
// Lists (clerk side / owner side)
conversationSchema.index(
  { clerk: 1, lastMessageAt: -1, _id: -1 },
  CLERK_CHATS_ONLY,
);
conversationSchema.index(
  { contact: 1, lastMessageAt: -1, _id: -1 },
  CLERK_CHATS_ONLY,
);

// Vendor chats by WO / SA (staff lists in WO / SA details → Communication)
conversationSchema.index(
  { workOrder: 1 },
  { partialFilterExpression: { workOrder: { $type: "objectId" } } },
);
conversationSchema.index(
  { serviceAgreement: 1 },
  { partialFilterExpression: { serviceAgreement: { $type: "objectId" } } },
);

module.exports = mongoose.model("Conversation", conversationSchema);
