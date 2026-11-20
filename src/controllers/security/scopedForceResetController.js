const ForceResetRun = require("../../models/ForceResetRun");
const { sendError, sendSuccess } = require("../../utils/response");
const {
  resolveScopedForceResetScope,
} = require("../../utils/forceReset/scope");
const {
  checkCurrentPassword,
} = require("../../utils/forceReset/checkCurrentPassword");
const { notifyMasterAdminsOfRun } = require("../../services/forceResetNotifier");
const {
  checkScopedForceResetAccess,
} = require("../../middleware/forceResetAccess");
const {
  logError,
  validateExecuteBody,
  respondPreview,
  startForceResetRun,
  respondRunList,
  respondRun,
  respondSendResetLink,
} = require("../forceReset/forceResetHandlers");

// BrokerageAdmin / OfficeAdmin (Team Admin) scoped force reset.
// routes/security/forceResetRoutes.js: protect → authorize → requireScopedForceReset,
// which sets req.forceResetOrg ({ brokerageId } | { teamId }) server-side.

const ACTOR_LABELS = { BrokerageAdmin: "Brokerage Admin", OfficeAdmin: "Team Admin" };

const getCooldownMs = () => {
  const hours = Number.parseInt(process.env.FORCE_RESET_COOLDOWN_HOURS, 10);
  return (Number.isFinite(hours) && hours > 0 ? hours : 24) * 60 * 60 * 1000;
};

// Runs of the actor's own brokerage / team only
const orgRunFilter = (org) =>
  org.brokerageId
    ? { "scope.brokerageId": org.brokerageId }
    : { "scope.teamId": org.teamId };

const resolveScope = (req) =>
  resolveScopedForceResetScope(req.body, req.user, req.forceResetOrg);

// 24h per brokerage / team, any initiator (incl. Master Admin), any status but failed
async function cooldownCheck(res, org) {
  const since = new Date(Date.now() - getCooldownMs());
  const last = await ForceResetRun.findOne({
    ...orgRunFilter(org),
    status: { $ne: "failed" },
    startedAt: { $gt: since },
  })
    .sort({ startedAt: -1 })
    .select("startedAt")
    .lean();
  if (!last) return null;

  const retryAt = new Date(last.startedAt.getTime() + getCooldownMs());
  res.set("Retry-After", String(Math.max(1, Math.ceil((retryAt - Date.now()) / 1000))));
  return sendError(
    res,
    `A force reset already ran for your ${org.brokerageId ? "brokerage" : "team"} recently. You can run it again after ${retryAt.toISOString()}.`,
    429,
    { code: "FORCE_RESET_COOLDOWN", retryAfter: retryAt.toISOString() },
  );
}

// GET /api/security/force-reset/status → { enabled, code? }
// Declared before requireScopedForceReset; always 200 for a decided outcome,
// so the FE can show/hide the feature without handling a 403.
exports.getScopedForceResetStatus = async (req, res) => {
  try {
    const access = await checkScopedForceResetAccess(req);
    return sendSuccess(
      res,
      "Force reset status",
      access.ok ? { enabled: true } : { enabled: false, code: access.code },
    );
  } catch (err) {
    logError("scoped status", err);
    return sendError(res, "Failed to check force reset status", 500);
  }
};

// POST /api/security/force-reset/preview  { roles? }
exports.previewScopedForceReset = async (req, res) => {
  try {
    const resolved = await resolveScope(req);
    if (resolved.error) return sendError(res, resolved.error, resolved.status);
    return await respondPreview(res, resolved);
  } catch (err) {
    logError("scoped preview", err);
    return sendError(res, "Failed to preview force reset", 500);
  }
};

// POST /api/security/force-reset/execute
// { roles?, reason, expectedCount, confirmText: "RESET", currentPassword }
exports.executeScopedForceReset = async (req, res) => {
  try {
    const body = validateExecuteBody(req.body);
    if (body.error) return sendError(res, body.error, 400);

    const passwordError = await checkCurrentPassword(
      req,
      res,
      req.body?.currentPassword,
    );
    if (passwordError) return passwordError;

    const resolved = await resolveScope(req);
    if (resolved.error) return sendError(res, resolved.error, resolved.status);

    return await startForceResetRun(req, res, resolved, {
      ...body,
      initiatorRole: req.user.role,
      beforeCreate: () => cooldownCheck(res, req.forceResetOrg),
      onStarted: (run) => notifyMasterAdminsOfRun("started", run),
      onFinished: (run) => notifyMasterAdminsOfRun("finished", run),
    });
  } catch (err) {
    logError("scoped execute", err);
    if (!res.headersSent) {
      return sendError(res, "Failed to start force reset", 500);
    }
  }
};

// GET /api/security/force-reset/runs  (own brokerage / team only)
exports.listScopedForceResetRuns = async (req, res) => {
  try {
    return await respondRunList(req, res, orgRunFilter(req.forceResetOrg));
  } catch (err) {
    logError("scoped list runs", err);
    return sendError(res, "Failed to fetch force reset runs", 500);
  }
};

// GET /api/security/force-reset/runs/:id  (another org's run → 404)
exports.getScopedForceResetRun = async (req, res) => {
  try {
    return await respondRun(req, res, orgRunFilter(req.forceResetOrg));
  } catch (err) {
    logError("scoped get run", err);
    return sendError(res, "Failed to fetch force reset run", 500);
  }
};

// POST /api/security/force-reset/users/:id/send-reset-link  { force?, currentPassword? }
// Target must be inside the actor's scope (allowed roles + own org), else 404.
exports.sendScopedUserResetLink = async (req, res) => {
  try {
    // Only org + role scope here; roles/brokerageId/teamId in the body don't apply
    const resolved = await resolveScopedForceResetScope({}, req.user, req.forceResetOrg);
    if (resolved.error) return sendError(res, resolved.error, resolved.status);

    return await respondSendResetLink(req, res, {
      targetFilter: resolved.inScopeFilter,
      actorLabel: ACTOR_LABELS[req.user.role] || req.user.role,
    });
  } catch (err) {
    logError("scoped send reset link", err);
    return sendError(res, "Failed to send reset link", 500);
  }
};
