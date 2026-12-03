const User = require("../models/User");
const PushToken = require("../models/PushToken");
const { getPasswordChangedAt } = require("./markPasswordChanged");

/**
 * Ends every session of these users on all devices: tokens issued before now
 * are rejected (protect + socket handshake), push tokens are removed and live
 * sockets are disconnected.
 *
 * Best-effort: never throws. A failed step is logged with user ids only.
 */
module.exports = async function endUserSessions(ids) {
  const userIds = [...new Set((ids || []).filter(Boolean).map(String))];
  if (!userIds.length) return;

  const attempt = async (step, fn) => {
    try {
      await fn();
    } catch {
      console.error(`endUserSessions: ${step} failed:`, userIds.join(", "));
    }
  };

  // Tokens first, so nothing can reconnect or register again after it
  await attempt("revoke tokens", () =>
    User.updateMany(
      { _id: { $in: userIds } },
      // Whole seconds, like passwordChangedAt (JWT iat is in seconds)
      { $set: { sessionsRevokedAt: getPasswordChangedAt() } },
    ),
  );
  await attempt("remove push tokens", () =>
    PushToken.deleteMany({ user: { $in: userIds } }),
  );
  await attempt("disconnect sockets", () =>
    // Required here: socket.js is not loaded in scripts
    require("../../socket")
      .getIO()
      .in(userIds.map((id) => `user:${id}`))
      .disconnectSockets(true),
  );
};
