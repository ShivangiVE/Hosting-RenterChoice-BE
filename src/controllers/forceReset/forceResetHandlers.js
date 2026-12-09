const mongoose = require("mongoose");
const User = require("../../models/User");
const ForceResetRun = require("../../models/ForceResetRun");
const EmailJob = require("../../models/EmailJob");
const AuditService = require("../../services/auditService");
const { sendSuccess, sendError } = require("../../utils/response");
const { scrubSensitive } = require("../../utils/maskEmail");
const { isPendingInvite } = require("../../utils/forceReset/scope");
const { roleLabel } = require("../../constants/roles");
const {
  checkCurrentPassword,
} = require("../../utils/forceReset/checkCurrentPassword");
const {
  USER_FIELDS,
  assertResetEmailConfig,
  failStaleRuns,
  processRun,
  sendResetLinkToUser,
} = require("../../services/forceResetService");

// Shared request handlers for the Master Admin (controllers/admin/forceResetController)
// and scoped lower-admin (controllers/security/scopedForceResetController) routes.
// Each caller resolves the scope; these never trust org ids from the body.
// Responses carry counts only — never other users' emails or names.

const CONFIRM_TEXT = "RESET";
const REASON_MAX = 500;
const ALLOWED_LIMITS = [10, 25, 50, 100];
const DEFAULT_LIMIT = 10;
const EMAIL_JOB_STATUSES = ["queued", "sending", "sent", "failed"];

const EMAIL_NOT_CONFIGURED =
  "Password reset emails are not configured on the server. Nothing was changed.";
const ALREADY_RUNNING =
  "A force reset is already running. Please wait for it to finish.";

const logError = (where, err) =>
  console.error(
    `[ForceReset] ${where} failed:`,
    scrubSensitive(err?.message || String(err)),
  );

const emailConfigOk = () => {
  try {
    assertResetEmailConfig();
    return true;
  } catch (err) {
    logError("email config check", err);
    return false;
  }
};

// Execute body checks (before the password). Returns { error } or values.
function validateExecuteBody(body) {
  const { reason, expectedCount, confirmText } = body || {};
  const cleanReason = String(reason || "").trim();
  if (!cleanReason) return { error: "A reason is required" };
  if (cleanReason.length > REASON_MAX) {
    return { error: `Reason must be at most ${REASON_MAX} characters` };
  }
  if (confirmText !== CONFIRM_TEXT) {
    return { error: `Type "${CONFIRM_TEXT}" to confirm` };
  }
  if (!Number.isInteger(expectedCount) || expectedCount < 0) {
    return { error: "expectedCount (from the preview) is required" };
  }
  return { cleanReason, expectedCount };
}

// { total, byRole } for an already-resolved scope
async function respondPreview(res, resolved) {
  const rows = await User.aggregate([
    { $match: resolved.eligibleFilter },
    { $group: { _id: "$role", count: { $sum: 1 } } },
    { $sort: { _id: 1 } },
  ]);
  const byRole = Object.fromEntries(rows.map((r) => [r._id, r.count]));
  const total = rows.reduce((sum, r) => sum + r.count, 0);
  return sendSuccess(res, "Force reset preview", { total, byRole });
}

/**
 * Execute for an already-validated body, checked password and resolved scope.
 * options.beforeCreate(): optional extra check (e.g. cooldown) → error response or null
 * options.onStarted(run) / options.onFinished(run): optional notifications
 */
async function startForceResetRun(req, res, resolved, options) {
  const { cleanReason, expectedCount, initiatorRole, beforeCreate, onStarted, onFinished } =
    options;

  if (!emailConfigOk()) return sendError(res, EMAIL_NOT_CONFIGURED, 500);

  // Restart-safe: an interrupted run must not block new runs forever
  await failStaleRuns();
  if (await ForceResetRun.exists({ status: "running" })) {
    return sendError(res, ALREADY_RUNNING, 409);
  }

  if (beforeCreate) {
    const blocked = await beforeCreate();
    if (blocked) return blocked;
  }

  const [total, skipped] = await Promise.all([
    User.countDocuments(resolved.eligibleFilter),
    User.countDocuments(resolved.pendingFilter),
  ]);
  if (total !== expectedCount) {
    return sendError(res, "User count changed, preview again", 409, {
      data: { total },
    });
  }
  if (total === 0) {
    return sendError(res, "No users match this scope", 400);
  }

  let run;
  try {
    run = await ForceResetRun.create({
      initiatedBy: req.user._id,
      initiatorRole,
      scope: resolved.scope,
      reason: cleanReason,
      status: "running",
      counts: { matched: total + skipped, skipped },
      startedAt: new Date(),
    });
  } catch (err) {
    // Partial unique index on status "running": another run started meanwhile
    if (err?.code === 11000) return sendError(res, ALREADY_RUNNING, 409);
    throw err;
  }

  const audit = {
    performedBy: req.user._id,
    ipAddress: req.ip,
    userAgent: req.headers["user-agent"],
  };

  sendSuccess(res, "Force reset started", { runId: run._id }, 202);

  // Batch work after the response; processRun never throws
  setImmediate(() => {
    if (onStarted) {
      Promise.resolve()
        .then(() => onStarted(run.toObject()))
        .catch((err) => logError("onStarted", err));
    }
    processRun(run._id, resolved.eligibleFilter, audit, { onFinished }).catch(
      (err) => logError("processRun", err),
    );
  });
  return undefined;
}

// API responses only: brokerage / team name for display
const RUN_SCOPE_POPULATE = [
  { path: "scope.brokerageId", select: "businessLegalName" },
  { path: "scope.teamId", select: "businessLegalName" },
];

// Paginated runs (newest first) matching `filter`
async function respondRunList(req, res, filter) {
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const requested = Number.parseInt(req.query.limit, 10);
  const limit = ALLOWED_LIMITS.includes(requested) ? requested : DEFAULT_LIMIT;

  const [runs, totalItems] = await Promise.all([
    ForceResetRun.find(filter)
      .populate("initiatedBy", "preferredName role")
      .populate(RUN_SCOPE_POPULATE)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    ForceResetRun.countDocuments(filter),
  ]);

  return sendSuccess(res, "Force reset runs fetched", {
    runs,
    pagination: {
      currentPage: page,
      totalPages: Math.ceil(totalItems / limit),
      totalItems,
      itemsPerPage: limit,
    },
  });
}

// One run (must also match `filter`, else 404) + email jobs by status
async function respondRun(req, res, filter) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) {
    return sendError(res, "Invalid run id", 400);
  }

  const run = await ForceResetRun.findOne({ ...filter, _id: id })
    .populate("initiatedBy", "preferredName role")
    .populate(RUN_SCOPE_POPULATE)
    .lean();
  if (!run) return sendError(res, "Force reset run not found", 404);

  const rows = await EmailJob.aggregate([
    { $match: { relatedRun: new mongoose.Types.ObjectId(String(id)) } },
    { $group: { _id: "$status", count: { $sum: 1 } } },
  ]);
  const emailJobs = Object.fromEntries(EMAIL_JOB_STATUSES.map((s) => [s, 0]));
  rows.forEach((r) => {
    emailJobs[r._id] = r.count;
  });

  return sendSuccess(res, "Force reset run fetched", { run, emailJobs });
}

/**
 * Per-user reset link.
 * options.targetFilter: extra filter the target must match (scope), {} = anyone
 * options.actorLabel:   "Master Admin" | "Brokerage Admin" | "Team Admin" (audit text)
 */
async function respondSendResetLink(req, res, { targetFilter = {}, actorLabel }) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) {
    return sendError(res, "Invalid user id", 400);
  }
  if (String(id) === String(req.user._id)) {
    return sendError(
      res,
      "You can't send a reset link to yourself. Use Change Password instead.",
      400,
    );
  }

  const { force = false, currentPassword } = req.body || {};
  if (typeof force !== "boolean") {
    return sendError(res, "force must be true or false", 400);
  }
  if (force) {
    const passwordError = await checkCurrentPassword(req, res, currentPassword);
    if (passwordError) return passwordError;
  }

  const byId = { _id: new mongoose.Types.ObjectId(String(id)) };
  const hasScope = Object.keys(targetFilter).length > 0;
  const user = await User.findOne(hasScope ? { $and: [targetFilter, byId] } : byId)
    .select(`${USER_FIELDS} accountStatus inviteAcceptedAt +inviteTokenHash`)
    .lean();
  if (!user) return sendError(res, "User not found", 404);

  if (user.isActive === false) {
    return sendError(
      res,
      "This user is deactivated. Activate them before sending a reset link.",
      400,
    );
  }
  if (isPendingInvite(user)) {
    return sendError(
      res,
      "This user hasn't set a password yet. Resend their invitation instead.",
      400,
    );
  }

  if (!emailConfigOk()) return sendError(res, EMAIL_NOT_CONFIGURED, 500);

  const result = await sendResetLinkToUser(user, { force });
  if (!result.ok) return sendError(res, "User not found", 404);

  AuditService.logActivity({
    entityType: "user",
    entityId: user._id,
    action: force ? "force_reset_user" : "reset_link_sent",
    actionDetails: force
      ? `${actorLabel} forced a password reset for this ${roleLabel(user.role)}`
      : `${actorLabel} sent a password reset link to this ${roleLabel(user.role)}`,
    changes: [{ field: "emailQueued", newValue: result.emailQueued }],
    performedBy: req.user._id,
    ipAddress: req.ip,
    userAgent: req.headers["user-agent"],
  }).catch(() => {});

  if (!result.emailQueued) {
    return sendError(
      res,
      force
        ? "The password reset was forced, but the email could not be queued. Please use Send reset link again."
        : "The reset email could not be queued. Please try again.",
      502,
    );
  }

  return sendSuccess(
    res,
    force
      ? `Password reset forced. A reset link will be emailed to ${user.email} shortly.`
      : `A password reset link will be emailed to ${user.email} shortly.`,
    { force, emailQueued: true },
  );
}

module.exports = {
  logError,
  validateExecuteBody,
  respondPreview,
  startForceResetRun,
  respondRunList,
  respondRun,
  respondSendResetLink,
};
