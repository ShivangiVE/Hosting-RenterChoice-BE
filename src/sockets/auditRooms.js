// Authorised audit rooms: building:<id> / portfolio:<id> (context feeds) and
// work_order / service_agreement / inspection_request / task / todo /
// company:<id> (record feeds) — every type in LIVE_AUDIT_ENTITY_TYPES.
// Same role + team scope as GET /api/audits. A socket that fails any check
// gets ack({ ok: false }) and is never joined.
const {
  LIVE_AUDIT_ENTITY_TYPES,
  toObjectIdString,
  auditRoomName,
  canAccessAuditEntity,
} = require("../services/audit/auditScope");
const { logAuditError } = require("../services/audit/safeLog");

const parseTarget = (payload) => {
  const entityType = payload && payload.entityType;
  if (!LIVE_AUDIT_ENTITY_TYPES.includes(entityType)) return null;
  const entityId = toObjectIdString(payload.entityId);
  if (!entityId) return null;
  return { entityType, entityId };
};

const registerAuditRoomHandlers = (socket) => {
  socket.on("join_audit", async (payload, ack) => {
    const reply = typeof ack === "function" ? ack : () => {};
    try {
      const target = parseTarget(payload);
      if (!target) return reply({ ok: false });

      const allowed = await canAccessAuditEntity(
        socket.user,
        target.entityType,
        target.entityId,
      );
      if (!allowed) return reply({ ok: false });

      const room = auditRoomName(target.entityType, target.entityId);
      socket.join(room);
      return reply({ ok: true, room });
    } catch (err) {
      logAuditError("join_audit failed", err);
      return reply({ ok: false });
    }
  });

  socket.on("leave_audit", (payload, ack) => {
    const reply = typeof ack === "function" ? ack : () => {};
    try {
      const target = parseTarget(payload);
      if (!target) return reply({ ok: false });

      const room = auditRoomName(target.entityType, target.entityId);
      socket.leave(room);
      return reply({ ok: true, room });
    } catch (err) {
      logAuditError("leave_audit failed", err);
      return reply({ ok: false });
    }
  });
};

module.exports = { registerAuditRoomHandlers };
