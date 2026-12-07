const jwt = require("jsonwebtoken");
const User = require("./src/models/User");
const Message = require("./src/models/Communication/Message");
const Conversation = require("./src/models/Communication/Conversation");
const WorkOrder = require("./src/models/WorkOrder");
const { canSendMessage } = require("./src/domain/chatPolicy");
const allowedOrigins = require("./src/config/corsOrigins");
const {
  ACCOUNT_DEACTIVATED,
  PASSWORD_RESET_REQUIRED,
  SESSION_REVOKED_CODE,
  getStaleTokenError,
  isAccountDeactivated,
  isTokenIssuedBeforePasswordReset,
  isTokenIssuedBeforeRevocation,
} = require("./src/utils/forceReset/sessionCheck");
const { registerAuditRoomHandlers } = require("./src/sockets/auditRooms");
const { toObjectIdString } = require("./src/services/audit/auditScope");
const {
  isOwnerChat,
  isParticipant,
  isConversationInScope,
  conversationScopeFilter,
  canJoinWorkOrderRoom,
  canJoinConversation,
} = require("./src/utils/conversationAccess");

let io;

const onlineUsers = new Map();

// Joins "<prefix>:<id>" only when canJoin(user, id) allows it. A refused join is
// silent (optional ack { ok: false }, like join_audit). Already in the room →
// no second check; refusals are never remembered.
const guardedJoin = (socket, prefix, canJoin) => async (rawId, ack) => {
  const reply = typeof ack === "function" ? ack : () => {};
  try {
    const id = toObjectIdString(rawId);
    if (!id) return reply({ ok: false });

    const room = `${prefix}:${id}`;
    if (!socket.rooms.has(room) && !(await canJoin(socket.user, id))) {
      return reply({ ok: false });
    }
    socket.join(room);
    return reply({ ok: true, room });
  } catch (err) {
    console.error(`Socket join ${prefix} failed:`, err?.name);
    return reply({ ok: false });
  }
};

module.exports = {
  init: (server) => {
    // Development
    // io = require("socket.io")(server, {
    //   cors: {
    //     origin: "*",
    //     methods: ["GET", "POST"],
    //   },
    // });

    // Production
    io = require("socket.io")(server, {
      cors: {
        origin: allowedOrigins,
        methods: ["GET", "POST"],
      },
       transports: ["websocket", "polling"], // added for staging
    });

    // JWT AUTH FOR SOCKET
    io.use(async (socket, next) => {
      try {
        const token = socket.handshake.auth?.token;

        if (!token) {
          const err = new Error("Authentication error");
          err.code = "NO_TOKEN";
          return next(err);
        }

        const decoded = jwt.verify(token, process.env.JWT_SECRET);

        const user = await User.findById(decoded.id).select(
          "_id role preferredName profileImage internalWebSessionVersion externalWebSessionVersion passwordChangedAt isActive sessionsRevokedAt company",
        );

        if (!user) {
          const err = new Error("User not found");
          err.code = "USER_NOT_FOUND";
          return next(err);
        }

        // ── Deactivated account (same rule as authMiddleware.protect) ────────
        if (isAccountDeactivated(user)) {
          const err = new Error("Account deactivated");
          err.code = ACCOUNT_DEACTIVATED;
          err.data = { code: ACCOUNT_DEACTIVATED };
          return next(err);
        }

        // ── Admin force reset (same rule as authMiddleware.protect) ──────────
        if (isTokenIssuedBeforePasswordReset(decoded, user)) {
          const { code } = getStaleTokenError(user);
          const err = new Error(
            code === PASSWORD_RESET_REQUIRED
              ? "Password reset required"
              : "Password changed",
          );
          err.code = code;
          // Socket.IO only sends message + data to the client
          err.data = { code };
          return next(err);
        }

        // ── Sessions ended (same rule as authMiddleware.protect) ─────────────
        // "Session expired" is the message clients already treat as SESSION_REPLACED
        if (isTokenIssuedBeforeRevocation(decoded, user)) {
          const err = new Error("Session expired");
          err.code = SESSION_REVOKED_CODE;
          err.data = { code: SESSION_REVOKED_CODE };
          return next(err);
        }

        // ── Impersonation (Login As) ───────────────────────────────────────────
        // Valid only while the Admin / BrokerageAdmin who started it is still
        // active and on the same session (same rule as the HTTP middleware).
        if (decoded.platform === "impersonate") {
          if (decoded.impersonatedBy) {
            const impersonator = await User.findById(decoded.impersonatedBy)
              .select("isActive internalWebSessionVersion")
              .lean();

            if (
              !impersonator?.isActive ||
              impersonator.internalWebSessionVersion !==
                decoded.impersonatorSessionVersion
            ) {
              const err = new Error("Session expired");
              err.code = "SESSION_REPLACED";
              return next(err);
            }
          }

          socket.user = user;
          socket.isImpersonated = true;
          return next();
        }

        // ── Web session validation — single login enforcement ─────────────────
        if (
          decoded.platform === "web" &&
          decoded.sessionVersion !== undefined
        ) {
          const versionField =
            decoded.portal === "internal"
              ? "internalWebSessionVersion"
              : "externalWebSessionVersion";

          if (user[versionField] !== decoded.sessionVersion) {
            const err = new Error("Session expired");
            err.code = "SESSION_REPLACED";
            return next(err);
          }
        }

        socket.user = user;
        next();
      } catch (err) {
        const socketError = new Error("Invalid token");
        socketError.code = "INVALID_TOKEN";
        return next(socketError);
      }
    });

    io.on("connection", (socket) => {
      const userId = socket.user._id.toString();

      console.log("Socket connected:", userId);

      onlineUsers.set(userId, socket.id);
      socket.join(`user:${userId}`);

      // ========================================
      // JOIN ALL GROUP CONVERSATIONS ON CONNECT
      // ========================================
      (async () => {
        try {
          const userConversations = await Conversation.find({
            participants: socket.user._id,
            ...(await conversationScopeFilter(socket.user)),
          }).select("_id type");

          userConversations.forEach((conv) => {
            socket.join(`conversation:${conv._id}`);
          });

          console.log(
            `User ${userId} joined ${userConversations.length} conversations`,
          );
        } catch (err) {
          console.error("Error joining conversations:", err?.name);
        }
      })();

      // JOIN WORK ORDER ROOM (Timeline updates) — same access as the HTTP timeline
      socket.on(
        "join_workorder",
        guardedJoin(socket, "workorder", canJoinWorkOrderRoom),
      );

      registerAuditRoomHandlers(socket);

      // JOIN CONVERSATION ROOM — participants only
      socket.on(
        "join_conversation",
        guardedJoin(socket, "conversation", canJoinConversation),
      );

      // SEND MESSAGE
      socket.on("send_message", async (payload) => {
        try {
          const { text } = payload || {};
          const conversationId = toObjectIdString(payload?.conversationId);
          const sender = socket.user;

          if (typeof text !== "string" || !text.trim()) {
            return socket.emit("chat_error", {
              message: "Message cannot be empty",
            });
          }

          const convo = conversationId
            ? await Conversation.findById(conversationId)
            : null;

          if (!convo) {
            return socket.emit("chat_error", {
              message: "Conversation not found",
            });
          }

          // Ensure sender is participant
          if (!isParticipant(convo, sender._id)) {
            return socket.emit("chat_error", {
              message: "Unauthorized",
            });
          }

          if (!(await isConversationInScope(sender, convo))) {
            return socket.emit("chat_error", {
              message: "Conversation not found",
            });
          }

          // Owner chats are sent over HTTP only (/api/owner-chats)
          if (isOwnerChat(convo)) {
            return socket.emit("chat_error", {
              code: "USE_OWNER_CHAT_API",
              message: "Messages in this chat can't be sent here.",
            });
          }

          // Clerk chats are sent over HTTP only (/api/clerk-chats)
          if (convo.kind === "clerk") {
            return socket.emit("chat_error", {
              code: "USE_CLERK_CHAT_API",
              message: "Messages in this chat can't be sent here.",
            });
          }

          // Fetch participant roles
          const participants = await User.find({
            _id: { $in: convo.participants },
          }).select("role preferredName");

          const receiverRoles = participants
            .filter((p) => p._id.toString() !== sender._id.toString())
            .map((p) => p.role);

          // Fetch work order status (if linked)
          let workOrderStatus = null;
          if (convo.workOrder) {
            const wo = await WorkOrder.findById(convo.workOrder).select(
              "status",
            );
            workOrderStatus = wo?.status || null;
          }

          // DOMAIN RULE CHECK
          const allowed = canSendMessage({
            senderRole: sender.role,
            receiverRoles,
            workOrderStatus,
          });

          if (!allowed) {
            return socket.emit("chat_error", {
              code: "CHAT_BLOCKED",
              message:
                "Chat with tenant is closed after work order closure. You can still contact the RC team.",
            });
          }

          // Save message
          const msg = await Message.create({
            conversation: conversationId,
            sender: sender._id,
            content: text.trim(),
          });

          convo.lastMessage = msg._id;
          await convo.save();

          // Populate sender for real-time display
          await msg.populate("sender", "preferredName role profileImage");

          // Emit to ALL participants in the conversation room
          io.to(`conversation:${conversationId}`).emit("new_message", msg);

          // Vendor chats: staff unread + notifications (no-op otherwise)
          require("./src/services/vendorChatService").onMessageSaved(
            convo,
            sender,
          );
        } catch (err) {
          console.error("Socket send_message error:", err?.name); // never the text
          socket.emit("chat_error", {
            message: "Failed to send message",
          });
        }
      });

      // TYPING INDICATOR — only into a conversation this socket has joined
      socket.on("typing", (conversationId) => {
        const id = toObjectIdString(conversationId);
        if (!id || !socket.rooms.has(`conversation:${id}`)) return;
        socket.to(`conversation:${id}`).emit("typing", {
          userId: socket.user._id,
          role: socket.user.role,
        });
      });

      socket.on("disconnect", () => {
        const userId = socket.user._id.toString();
        onlineUsers.delete(userId);
        console.log("Socket disconnected:", userId);
      });
    });

    return io;
  },

  getIO: () => {
    if (!io) throw new Error("Socket.io not initialized");
    return io;
  },

  getOnlineUsers: () => onlineUsers,
};
