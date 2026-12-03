const AuditService = require("../../services/auditService");
const { sendSuccess, sendError } = require("../../utils/response");
const { resolveForceResetScope } = require("../../utils/forceReset/scope");
const {
  checkCurrentPassword,
} = require("../../utils/forceReset/checkCurrentPassword");
const {
  getForceResetSettings,
  updateForceResetSettings,
} = require("../../services/platformSettingService");
const {
  logError,
  validateExecuteBody,
  respondPreview,
  startForceResetRun,
  respondRunList,
  respondRun,
  respondSendResetLink,
} = require("../forceReset/forceResetHandlers");

// Master Admin only (routes/admin.js: protect + authorize("Admin")).
// The shared logic lives in controllers/forceReset/forceResetHandlers.

// POST /api/admin/force-reset/preview  { roles?, brokerageId?, teamId? }
exports.previewForceReset = async (req, res) => {
  try {
    const resolved = await resolveForceResetScope(req.body, req.user);
    if (resolved.error) return sendError(res, resolved.error, resolved.status);
    return await respondPreview(res, resolved);
  } catch (err) {
    logError("preview", err);
    return sendError(res, "Failed to preview force reset", 500);
  }
};

// POST /api/admin/force-reset/execute
// { roles?, brokerageId?, teamId?, reason, expectedCount, confirmText: "RESET", currentPassword }
exports.executeForceReset = async (req, res) => {
  try {
    const body = validateExecuteBody(req.body);
    if (body.error) return sendError(res, body.error, 400);

    const passwordError = await checkCurrentPassword(
      req,
      res,
      req.body?.currentPassword,
    );
    if (passwordError) return passwordError;

    const resolved = await resolveForceResetScope(req.body, req.user);
    if (resolved.error) return sendError(res, resolved.error, resolved.status);

    return await startForceResetRun(req, res, resolved, {
      ...body,
      initiatorRole: req.user.role,
    });
  } catch (err) {
    logError("execute", err);
    if (!res.headersSent) {
      return sendError(res, "Failed to start force reset", 500);
    }
  }
};

// GET /api/admin/force-reset/runs?page=1&limit=10  (all runs, newest first)
exports.listForceResetRuns = async (req, res) => {
  try {
    return await respondRunList(req, res, {});
  } catch (err) {
    logError("list runs", err);
    return sendError(res, "Failed to fetch force reset runs", 500);
  }
};

// GET /api/admin/force-reset/runs/:id  → run + email jobs by status
exports.getForceResetRun = async (req, res) => {
  try {
    return await respondRun(req, res, {});
  } catch (err) {
    logError("get run", err);
    return sendError(res, "Failed to fetch force reset run", 500);
  }
};

// POST /api/admin/users/:id/send-reset-link  { force?: boolean, currentPassword? }
exports.sendUserResetLink = async (req, res) => {
  try {
    return await respondSendResetLink(req, res, { actorLabel: "Master Admin" });
  } catch (err) {
    logError("send reset link", err);
    return sendError(res, "Failed to send reset link", 500);
  }
};

// GET /api/admin/force-reset/settings
exports.getForceResetSettings = async (req, res) => {
  try {
    return sendSuccess(
      res,
      "Force reset settings fetched",
      await getForceResetSettings(),
    );
  } catch (err) {
    logError("get settings", err);
    return sendError(res, "Failed to fetch force reset settings", 500);
  }
};

// PUT /api/admin/force-reset/settings  { allowBrokerageAdmins?: bool, allowTeamAdmins?: bool }
exports.updateForceResetSettings = async (req, res) => {
  try {
    const patch = {};
    for (const field of ["allowBrokerageAdmins", "allowTeamAdmins"]) {
      const value = req.body?.[field];
      if (value === undefined) continue;
      if (typeof value !== "boolean") {
        return sendError(res, `${field} must be true or false`, 400);
      }
      patch[field] = value;
    }
    if (!Object.keys(patch).length) {
      return sendError(
        res,
        "Send allowBrokerageAdmins and/or allowTeamAdmins",
        400,
      );
    }

    const { before, after, settingId } = await updateForceResetSettings(
      patch,
      req.user._id,
    );

    const changes = Object.keys(after)
      .filter((k) => before[k] !== after[k])
      .map((k) => ({ field: k, oldValue: before[k], newValue: after[k] }));
    if (changes.length) {
      AuditService.logActivity({
        entityType: "settings",
        entityId: settingId,
        action: "updated",
        actionDetails: "Master Admin updated lower-admin force reset settings",
        changes,
        performedBy: req.user._id,
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"],
      }).catch(() => {});
    }

    return sendSuccess(res, "Force reset settings updated", after);
  } catch (err) {
    logError("update settings", err);
    return sendError(res, "Failed to update force reset settings", 500);
  }
};
