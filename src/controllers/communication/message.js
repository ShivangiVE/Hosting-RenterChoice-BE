const Message = require("../../models/Communication/Message");
const Conversation = require("../../models/Communication/Conversation");
const { getIO } = require("../../../socket");
const { canSendMessage } = require("../../domain/chatPolicy");
const WorkOrder = require("../../models/WorkOrder");
const User = require("../../models/User");
const {
  isOwnerChat,
  isParticipant: isConversationParticipant,
  isConversationInScope,
} = require("../../utils/conversationAccess");

/**
 * SEND MESSAGE (HTTP)
 * Vendor / RepairsTeam / Tenant
 */
exports.sendMessage = async (req, res) => {
  try {
    const sender = req.user;
    const { conversationId, content } = req.body;

    if (!conversationId || !content) {
      return res.status(400).json({
        message: "conversationId and content are required",
      });
    }

    const conversation = await Conversation.findById(conversationId);
    if (!conversation) {
      return res.status(404).json({ message: "Conversation not found" });
    }

    // Proper ObjectId comparison
    const isParticipant = isConversationParticipant(conversation, sender._id);

    //  Admin bypass option (Optional - remove if you don't want this)
    const isAdmin = sender.role === "Admin";

    if (!isParticipant && !isAdmin) {
      return res.status(403).json({ message: "Unauthorized" });
    }

    if (!(await isConversationInScope(sender, conversation))) {
      return res.status(404).json({ message: "Conversation not found" });
    }

    // Owner chats have their own endpoint (limits, unread, notifications)
    if (isOwnerChat(conversation)) {
      return res.status(400).json({
        code: "USE_OWNER_CHAT_API",
        message: "Messages in this chat can't be sent here.",
      });
    }

    // Clerk chats too (/api/clerk-chats)
    if (conversation.kind === "clerk") {
      return res.status(400).json({
        code: "USE_CLERK_CHAT_API",
        message: "Messages in this chat can't be sent here.",
      });
    }

    //  If admin is joining for first time, add them to participants
    if (isAdmin && !isParticipant) {
      conversation.participants.push(sender._id);
      await conversation.save();
    }

    /**
     *  CHAT POLICY (same as socket)
     * Block Tenant chat after WO closed
     * Allow RC chat even after closure
     */
    if (conversation.workOrder) {
      const wo = await WorkOrder.findById(conversation.workOrder).select(
        "status",
      );

      const receiverRoles = await User.find({
        _id: {
          $in: conversation.participants,
          $ne: sender._id,
        },
      }).distinct("role");

      const allowed = canSendMessage({
        senderRole: sender.role,
        receiverRoles,
        workOrderStatus: wo?.status || null,
      });

      if (!allowed) {
        return res.status(403).json({
          message:
            "Chat with tenant is disabled after work order closure. RC chat is allowed.",
        });
      }
    }

    // Create message
    const message = await Message.create({
      conversation: conversationId,
      sender: sender._id,
      content,
    });

    // update last message
    conversation.lastMessage = message._id;
    await conversation.save();

    // Populate sender for real-time display
    await message.populate("sender", "preferredName role profileImage");

    // EMIT REALTIME EVENT
    getIO().to(`conversation:${conversationId}`).emit("new_message", message);

    // Vendor chats: staff unread + notifications (no-op otherwise)
    require("../../services/vendorChatService").onMessageSaved(
      conversation,
      sender,
    );

    return res.status(201).json({
      success: true,
      message,
    });
  } catch (err) {
    console.error("Send message error:", err?.name); // never the message text
    res.status(500).json({ message: "Failed to send message" });
  }
};
