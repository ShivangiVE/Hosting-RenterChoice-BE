const User = require("../models/User");
const ForceResetRun = require("../models/ForceResetRun");
const AuditService = require("./auditService");
const { enqueueEmail } = require("./emailQueue");
const { encryptField } = require("../utils/fieldEncryption");
const { scrubSensitive } = require("../utils/maskEmail");
const {
  createResetToken,
  buildResetLink,
  getResetTokenTtlHours,
} = require("../utils/forceReset/resetToken");

// Tokens, links and email addresses are never logged or stored on the run.

const BATCH_SIZE = 200;
const STALE_RUN_MS = 30 * 60 * 1000;
const ERROR_MAX = 500;

const USER_FIELDS = "_id email role isActive preferredName technicianName";

const safeError = (err) =>
  scrubSensitive(err?.message || String(err || "Unknown error")).slice(
    0,
    ERROR_MAX,
  );

const displayName = (user) => user.preferredName || user.technicianName || "";

// Fail fast BEFORE anything is flagged: a run that flags users but can't
// email them would lock people out with no link.
function assertResetEmailConfig() {
  buildResetLink("config-check"); // FRONTEND_URL / CLIENT_URL
  encryptField("config-check"); // PAYMENT_INFO_ENCRYPTION_KEY (queue data)
}

// Live sockets: every connection joins `user:<id>` (socket.js). Disconnecting
// forces a reconnect, which the handshake rejects (PASSWORD_RESET_REQUIRED).
// Local instance only unless a Socket.IO adapter is configured.
function disconnectUserSockets(userIds) {
  if (!userIds.length) return;
  try {
    const { getIO } = require("../../socket");
    getIO()
      .in(userIds.map((id) => `user:${id}`))
      .disconnectSockets(true);
  } catch (err) {
    console.error("[ForceReset] socket disconnect failed:", safeError(err));
  }
}

/**
 * One reset token per user, written with a single bulkWrite.
 * force → also mustResetPassword + passwordChangedAt (kills every older token)
 *         and clears any forgot-password OTP requested before the reset.
 * Returns { issued: [{ user, reset }], updated }.
 */
async function applyResetTokens(users, { force, runId = null }) {
  const issued = users.map((user) => ({ user, reset: createResetToken() }));

  // Taken right at this write, so a token issued after the run started but
  // before this batch is still older than passwordChangedAt
  const changedAt = new Date();

  const result = await User.bulkWrite(
    issued.map(({ user, reset }) => ({
      updateOne: {
        filter: { _id: user._id },
        update: {
          $set: {
            resetTokenHash: reset.tokenHash,
            resetTokenExpires: reset.expiresAt,
            ...(force && {
              mustResetPassword: true,
              passwordChangedAt: changedAt,
              forceResetRun: runId,
              resetPasswordOTPAttempts: 0,
            }),
          },
          ...(force && {
            $unset: { resetPasswordOTP: 1, resetPasswordExpires: 1 },
          }),
        },
      },
    })),
    { ordered: false },
  );

  return { issued, updated: result.matchedCount };
}

// Only active users get an email (inactive users are flagged, not emailed)
async function queueResetEmails(issued, { required, runId = null }) {
  const expiresInHours = getResetTokenTtlHours();
  const results = await Promise.allSettled(
    issued
      .filter(({ user }) => user.isActive !== false && user.email)
      .map(({ user, reset }) =>
        enqueueEmail({
          to: user.email,
          template: "forceReset",
          data: {
            name: displayName(user),
            link: buildResetLink(reset.token),
            expiresInHours,
            required,
          },
          userId: user._id,
          relatedRun: runId,
        }),
      ),
  );

  const failed = results.filter((r) => r.status === "rejected");
  if (failed.length) {
    console.error(
      `[ForceReset] ${failed.length} email(s) could not be queued${runId ? ` (run ${runId})` : ""}:`,
      safeError(failed[0].reason),
    );
  }
  return results.length - failed.length;
}

// A "running" run with no progress for 30 min was interrupted (e.g. server
// restart). updatedAt moves on every batch, so a long healthy run is kept.
async function failStaleRuns() {
  await ForceResetRun.updateMany(
    {
      status: "running",
      updatedAt: { $lte: new Date(Date.now() - STALE_RUN_MS) },
    },
    {
      $set: {
        status: "failed",
        completedAt: new Date(),
        error: "Interrupted (no progress for 30 minutes, e.g. server restart)",
      },
    },
  );
}

const auditRun = (run, audit) =>
  AuditService.logActivity({
    entityType: "force_reset_run",
    entityId: run._id,
    action: "force_reset_executed",
    actionDetails: `Force password reset ${run.status}: matched ${run.counts.matched}, flagged ${run.counts.flagged}, emails queued ${run.counts.emailsQueued}, skipped ${run.counts.skipped}`,
    changes: [
      { field: "scope", newValue: run.scope },
      { field: "reason", newValue: run.reason },
      { field: "counts", newValue: run.counts },
      { field: "status", newValue: run.status },
      { field: "initiatorRole", newValue: run.initiatorRole || null },
    ],
    performedBy: audit.performedBy,
    ipAddress: audit.ipAddress,
    userAgent: audit.userAgent,
  }).catch(() => {});

/**
 * Background part of an execute (called after the 202). Pages through the
 * eligible users by _id in batches of BATCH_SIZE. Never throws.
 * hooks.onFinished(finishedRun) runs after the audit (e.g. Master Admin notice).
 */
async function processRun(runId, eligibleFilter, audit, hooks = {}) {
  const run = await ForceResetRun.findById(runId).lean();
  if (!run) return;

  try {
    let lastId = null;
    for (;;) {
      const batch = await User.find({
        $and: [eligibleFilter, ...(lastId ? [{ _id: { $gt: lastId } }] : [])],
      })
        .select(USER_FIELDS)
        .sort({ _id: 1 })
        .limit(BATCH_SIZE)
        .lean();
      if (!batch.length) break;
      lastId = batch[batch.length - 1]._id;

      const { issued, updated } = await applyResetTokens(batch, {
        force: true,
        runId: run._id,
      });
      disconnectUserSockets(batch.map((u) => String(u._id)));
      const emailsQueued = await queueResetEmails(issued, {
        required: true,
        runId: run._id,
      });

      // Also bumps updatedAt, which the 30-min stale check looks at
      const progress = await ForceResetRun.updateOne(
        { _id: run._id, status: "running" },
        {
          $inc: { "counts.flagged": updated, "counts.emailsQueued": emailsQueued },
        },
      );
      // Marked failed meanwhile (stale check) → stop here
      if (!progress.matchedCount) throw new Error("Run is no longer running");
    }

    await ForceResetRun.updateOne(
      { _id: run._id, status: "running" },
      { $set: { status: "completed", completedAt: new Date() } },
    );
  } catch (err) {
    await ForceResetRun.updateOne(
      { _id: run._id, status: "running" },
      {
        $set: {
          status: "failed",
          completedAt: new Date(),
          error: safeError(err),
        },
      },
    ).catch(() => {});
    console.error(`[ForceReset] run ${run._id} failed:`, safeError(err));
  }

  const finished = await ForceResetRun.findById(run._id).lean().catch(() => null);
  if (finished) {
    auditRun(finished, audit);
    if (hooks.onFinished) {
      Promise.resolve()
        .then(() => hooks.onFinished(finished))
        .catch((err) => console.error("[ForceReset] onFinished failed:", safeError(err)));
    }
  }
}

/**
 * Per-user reset link (Master Admin).
 * force false → new token + email; the current password keeps working.
 * force true  → same as a one-user execute (blocked login, old tokens dead,
 *               live sockets disconnected).
 */
async function sendResetLinkToUser(user, { force }) {
  const { issued, updated } = await applyResetTokens([user], { force });
  if (!updated) return { ok: false };

  if (force) disconnectUserSockets([String(user._id)]);
  const queued = await queueResetEmails(issued, { required: force });
  return { ok: true, emailQueued: queued === 1 };
}

module.exports = {
  BATCH_SIZE,
  USER_FIELDS,
  assertResetEmailConfig,
  failStaleRuns,
  processRun,
  sendResetLinkToUser,
};
