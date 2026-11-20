const User = require("../models/User");
const { createNotification } = require("./notificationService");
const { scrubSensitive } = require("../utils/maskEmail");

// In-app notice to every active Master Admin about a scoped (lower-admin)
// force reset. Counts and ids only — never emails or names. Never throws.

const ROLE_LABELS = { BrokerageAdmin: "A Brokerage Admin", OfficeAdmin: "A Team Admin" };

function buildMessage(stage, run) {
  const who = ROLE_LABELS[run.initiatorRole] || "An admin";
  const where = run.scope?.brokerageId ? "their brokerage" : "their team";
  const c = run.counts || {};

  if (stage === "started") {
    return {
      type: "FORCE_RESET_RUN_STARTED",
      title: "Force password reset started",
      message: `${who} started a force password reset for ${where}: ${c.matched - c.skipped} user(s) in scope, ${c.skipped} skipped (pending invite).`,
    };
  }
  return {
    type: "FORCE_RESET_RUN_FINISHED",
    title: `Force password reset ${run.status}`,
    message: `${who}'s force password reset for ${where} ${run.status}: ${c.flagged} flagged, ${c.emailsQueued} email(s) queued, ${c.skipped} skipped.`,
  };
}

async function notifyMasterAdminsOfRun(stage, run) {
  try {
    const admins = await User.find({ role: "Admin", isActive: true })
      .select("_id")
      .lean();
    const { type, title, message } = buildMessage(stage, run);

    await Promise.allSettled(
      admins.map((admin) =>
        createNotification({
          user: admin._id,
          role: "Admin",
          type,
          title,
          message,
          entityType: "ForceResetRun",
          entityId: run._id,
          metadata: {
            runId: run._id,
            status: run.status,
            initiatorRole: run.initiatorRole,
            brokerageId: run.scope?.brokerageId || null,
            teamId: run.scope?.teamId || null,
            counts: run.counts,
          },
          actorId: run.initiatedBy,
        }),
      ),
    );
  } catch (err) {
    console.error(
      "[ForceReset] Master Admin notification failed:",
      scrubSensitive(err?.message || String(err)),
    );
  }
}

module.exports = { notifyMasterAdminsOfRun };
