const Conversation = require("../../models/Communication/Conversation");
const Message = require("../../models/Communication/Message");
const User = require("../../models/User");
const { canChat } = require("../../utils/chatPermissions");
const {
  conversationScopeFilter,
  conversationTargetError,
  isConversationInScope,
} = require("../../utils/conversationAccess");
const { findVendorChatStaffIds } = require("../../utils/vendorChatStaff");

// Staff-side unread state of vendor chats (/api/vendor-chats): never in these
// responses, so they stay exactly as before
const STAFF_ONLY_FIELDS = "-unread -lastReadAt";

// Staff added to a vendor chat join its live room now (not only on reconnect)
const joinConversationRoom = (conversationId, userIds) => {
  try {
    const io = require("../../../socket").getIO();
    userIds.forEach((id) =>
      io.in(`user:${id}`).socketsJoin(`conversation:${conversationId}`),
    );
  } catch {
    // socket not ready: they join on their next connect
  }
};

/**
 * CREATE or GET conversation
 * Vendor → Tenant
 * Vendor → RC
 * Tenant → RC
 */
// exports.createConversation = async (req, res) => {
//   try {
//     const sender = req.user;
//     let { receiverId, workOrderId } = req.body;

//     // Vendor → RC: auto-pick RepairsTeam
//     if (!receiverId && sender.role === "Vendor") {
//       const rcUser = await User.findOne({ role: "RepairsTeam" }).select(
//         "_id role",
//       );
//       if (!rcUser) {
//         return res.status(404).json({ message: "Repairs Team not found" });
//       }
//       receiverId = rcUser._id;
//     }

//     const receiver = await User.findById(receiverId).select("_id role");
//     if (!receiver) {
//       return res.status(404).json({ message: "Receiver not found" });
//     }

//     // Vendor → Tenant MUST have Work Order
//     if (
//       sender.role === "Vendor" &&
//       receiver.role === "Tenant" &&
//       !workOrderId
//     ) {
//       return res.status(400).json({
//         message: "Work Order is required to chat with Tenant",
//       });
//     }

//     let workOrder = null;
//     if (workOrderId) {
//       workOrder = await WorkOrder.findById(workOrderId).select("_id");
//       if (!workOrder) {
//         return res.status(404).json({
//           message: "Work Order not found",
//         });
//       }
//     }

//     //  Permission check
//     if (!canChat(sender.role, receiver.role)) {
//       return res.status(403).json({
//         message: "You are not allowed to start this chat",
//       });
//     }

//     //  Reuse existing direct conversation (Vendor ↔ RC)
//     let conversation = await Conversation.findOne({
//       participants: { $all: [sender._id, receiver._id] },
//       type: "support",
//       workOrder: workOrderId || null,
//     });

//     if (!conversation) {
//       conversation = await Conversation.create({
//         participants: [sender._id, receiver._id],
//         type: "support",
//         workOrder: workOrderId || null,
//       });
//     }

//     return res.status(200).json({
//       success: true,
//       conversation,
//     });
//   } catch (err) {
//     console.error("Create conversation error:", err);
//     res.status(500).json({ message: "Failed to create conversation" });
//   }
// };

// src/controllers/communication/conversation.js

/**
 * CREATE or GET conversation
 * - Vendor → RC (GROUP): active VENDOR_CHAT_STAFF_ROLES users in scope of
 *   the WO / SA / vendor's company, plus Admins
 * - Vendor → Tenant (direct, requires workOrder)
 * - Tenant → RC (can be group or assigned member)
 */
exports.createConversation = async (req, res) => {
  try {
    const sender = req.user;
    let { receiverId, workOrderId, serviceAgreementId } = req.body;

    // ========================================
    // CASE 1: Vendor starting chat
    // ========================================
    if (sender.role === "Vendor") {
      // The work order / service agreement must be theirs (same rule as GET by id)
      const targetError =
        !receiverId && serviceAgreementId
          ? await conversationTargetError(
              sender,
              "serviceAgreement",
              serviceAgreementId,
            )
          : await conversationTargetError(sender, "workOrder", workOrderId);
      if (targetError) {
        return res.status(targetError[1]).json({ message: targetError[0] });
      }

      // If chatting with Tenant, must have workOrderId
      if (receiverId) {
        const receiver = await User.findById(receiverId).select("_id role");

        if (!receiver) {
          return res.status(404).json({ message: "Receiver not found" });
        }

        if (receiver.role === "Tenant" && !workOrderId) {
          return res.status(400).json({
            message: "Work Order is required to chat with Tenant",
          });
        }

        // Direct chat with specific person (e.g., Tenant)
        let conversation = await Conversation.findOne({
          participants: { $all: [sender._id, receiver._id] },
          workOrder: workOrderId || null,
        });

        if (!conversation) {
          conversation = await Conversation.create({
            participants: [sender._id, receiver._id],
            type: "direct",
            workOrder: workOrderId || null,
          });
        }

        return res.status(200).json({
          success: true,
          conversation,
        });
      }

      // VENDOR → REPAIRS TEAM — SERVICE AGREEMENT (GROUP CHAT)
      if (serviceAgreementId) {
        // RC side: active Internal Team / Office Admin who can see this SA
        // (none in scope → vendor + Admins only)
        const staffIds = await findVendorChatStaffIds({ serviceAgreementId });

        const adminUsers = await User.find({ role: "Admin" }).select(
          "_id role",
        );

        const allParticipantIds = [
          sender._id,
          ...staffIds,
          ...adminUsers.map((a) => a._id),
        ];

        let conversation = await Conversation.findOne({
          type: "group",
          serviceAgreement: serviceAgreementId,
          participants: { $all: [sender._id] },
        }).select(STAFF_ONLY_FIELDS);

        if (conversation) {
          const currentParticipants = conversation.participants.map((p) =>
            p.toString(),
          );
          const newParticipants = allParticipantIds.filter(
            (id) => !currentParticipants.includes(id.toString()),
          );

          if (newParticipants.length > 0) {
            // Add only: existing participants (e.g. RepairsTeam) stay
            conversation = await Conversation.findByIdAndUpdate(
              conversation._id,
              { $addToSet: { participants: { $each: newParticipants } } },
              { new: true, projection: STAFF_ONLY_FIELDS },
            );
            joinConversationRoom(conversation._id, newParticipants);
          }
        } else {
          conversation = await Conversation.create({
            participants: allParticipantIds,
            type: "group",
            serviceAgreement: serviceAgreementId,
          });
          joinConversationRoom(conversation._id, allParticipantIds.slice(1));
        }

        return res.status(200).json({
          success: true,
          conversation,
        });
      }

      // ========================================
      // VENDOR → REPAIRS TEAM (GROUP CHAT)
      // ========================================

      // RC side: active Internal Team / Office Admin who can see this WO, or
      // (general chat) the vendor's company. None in scope → vendor + Admins
      const staffIds = await findVendorChatStaffIds(
        workOrderId ? { workOrderId } : { companyId: sender.company },
      );

      // ADD: Find all Admin users to include them
      const adminUsers = await User.find({
        role: "Admin",
      }).select("_id role");

      const allParticipantIds = [
        sender._id,
        ...staffIds,
        ...adminUsers.map((a) => a._id),
      ];

      // Check if group conversation already exists for this work order
      let conversation = await Conversation.findOne({
        type: "group",
        workOrder: workOrderId || null,
         serviceAgreement: null,
        participants: { $all: [sender._id] },
      }).select(STAFF_ONLY_FIELDS);

      if (conversation) {
        const currentParticipants = conversation.participants.map((p) =>
          p.toString(),
        );
        const newParticipants = allParticipantIds.filter(
          (id) => !currentParticipants.includes(id.toString()),
        );

        if (newParticipants.length > 0) {
          // Add only: existing participants (e.g. RepairsTeam) stay
          conversation = await Conversation.findByIdAndUpdate(
            conversation._id,
            { $addToSet: { participants: { $each: newParticipants } } },
            { new: true, projection: STAFF_ONLY_FIELDS },
          );
          joinConversationRoom(conversation._id, newParticipants);
        }
      } else {
        // Create new group conversation
        conversation = await Conversation.create({
          participants: allParticipantIds,
          type: "group",
          workOrder: workOrderId || null,
          serviceAgreement: null,
        });
        joinConversationRoom(conversation._id, allParticipantIds.slice(1));
      }

      return res.status(200).json({
        success: true,
        conversation,
      });
    }

    // ========================================
    // CASE 2: Other roles (Tenant, RC, etc.)
    // ========================================

    if (!receiverId) {
      return res.status(400).json({
        message: "Receiver ID is required for non-vendor chats",
      });
    }

    const receiver = await User.findById(receiverId).select("_id role");
    if (!receiver) {
      return res.status(404).json({ message: "Receiver not found" });
    }

    // Work order must exist and be in the sender's scope
    const targetError = await conversationTargetError(
      sender,
      "workOrder",
      workOrderId,
    );
    if (targetError) {
      return res.status(targetError[1]).json({ message: targetError[0] });
    }

    // Permission check
    if (!canChat(sender.role, receiver.role)) {
      return res.status(403).json({
        message: "You are not allowed to start this chat",
      });
    }

    // Find or create direct conversation
    let conversation = await Conversation.findOne({
      participants: { $all: [sender._id, receiver._id] },
      type: "direct",
      workOrder: workOrderId || null,
    });

    if (!conversation) {
      conversation = await Conversation.create({
        participants: [sender._id, receiver._id],
        type: "direct",
        workOrder: workOrderId || null,
      });
    }

    return res.status(200).json({
      success: true,
      conversation,
    });
  } catch (err) {
    console.error("Create conversation error:", err);
    res.status(500).json({ message: "Failed to create conversation" });
  }
};

/**
 * GET user's conversations (chat list)
 */
exports.getConversations = async (req, res) => {
  try {
    const userId = req.user._id;
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const skip = (page - 1) * limit;

    const filter = {
      participants: userId,
      lastMessage: { $ne: null },
      kind: null, // clerk chats are listed by /api/clerk-chats
      ...(await conversationScopeFilter(req.user)),
    };

    const [conversations, total] = await Promise.all([
      Conversation.find(filter)
        // An owner's own owner chats keep their unread fields (as before);
        // owners are never in vendor chats
        .select(req.user.role === "Owner" ? {} : STAFF_ONLY_FIELDS)
        .populate("participants", "preferredName role profileImage")
        .populate({
          path: "workOrder",
          select: "workOrderNumber status building",
          populate: {
            path: "building",
            select: "formData.address",
          },
        })
        .populate({
          path: "serviceAgreement",
          select: "serviceAgreementNumber status building",
          populate: { path: "building", select: "formData.address" },
        })
        .populate({
          path: "lastMessage",
          populate: { path: "sender", select: "preferredName role" },
        })
        .sort({ updatedAt: -1 })
        .skip(skip)
        .limit(limit),
      Conversation.countDocuments(filter),
    ]);

    res.json({
      success: true,
      conversations,
      pagination: {
        current: page,
        pages: Math.max(Math.ceil(total / limit), 1),
        total,
      },
    });
  } catch (err) {
    console.error("Get conversations error:", err);
    res.status(500).json({ message: "Failed to load conversations" });
  }
};

/**
 * GET Conversation by Work Order
 */
exports.getConversationByWorkOrder = async (req, res) => {
  try {
    const { workOrderId } = req.params;
    const userId = req.user._id;

    const conversation = await Conversation.findOne({
      workOrder: workOrderId,
      participants: userId,
      kind: null, // a clerk chat about this WO is not this chat
    })
      .select(STAFF_ONLY_FIELDS)
      .populate("participants", "preferredName role profileImage")
      .populate("lastMessage");

    if (
      !conversation ||
      !(await isConversationInScope(req.user, conversation))
    ) {
      return res.json({ success: true, conversation: null });
    }

    return res.json({ success: true, conversation });
  } catch (err) {
    return res.status(500).json({ message: "Failed to load conversation" });
  }
};

/**
 * GET Conversation by Service Agreement
 */
exports.getConversationByServiceAgreement = async (req, res) => {
  try {
    const { serviceAgreementId } = req.params;
    const userId = req.user._id;

    const conversation = await Conversation.findOne({
      serviceAgreement: serviceAgreementId,
      participants: userId,
    })
      .select(STAFF_ONLY_FIELDS)
      .populate("participants", "preferredName role profileImage")
      .populate("lastMessage");

    if (
      !conversation ||
      !(await isConversationInScope(req.user, conversation))
    ) {
      return res.json({ success: true, conversation: null });
    }

    return res.json({ success: true, conversation });
  } catch (err) {
    return res.status(500).json({ message: "Failed to load conversation" });
  }
};

/**
 * GET messages for a conversation (history)
 */
exports.getMessages = async (req, res) => {
  try {
    const { conversationId } = req.params;
    const { before, limit = 20 } = req.query;
    const userId = req.user._id;

    const conversation = await Conversation.findById(conversationId);
    // Clerk chats are read through /api/clerk-chats
    if (!conversation || conversation.kind === "clerk") {
      return res.status(404).json({ message: "Conversation not found" });
    }

    //  Ensure user is participant
    if (!conversation.participants.includes(userId)) {
      return res.status(403).json({ message: "Unauthorized" });
    }

    if (!(await isConversationInScope(req.user, conversation))) {
      return res.status(404).json({ message: "Conversation not found" });
    }

    const query = { conversation: conversationId };

    if (before) {
      query.createdAt = { $lt: new Date(before) };
    }

    const messages = await Message.find(query)
      .populate("sender", "preferredName role profileImage")
      .sort({ createdAt: -1 })
      .limit(Number(limit) + 1);

    const hasMore = messages.length > limit;

    if (hasMore) messages.pop();

    res.json({
      success: true,
      messages: messages.reverse(),
      hasMore,
    });
  } catch (err) {
    // console.error("Get messages error:", err);
    res.status(500).json({ message: "Failed to load messages" });
  }
};
