const { sendError } = require("../utils/response");
const { scrubSensitive } = require("../utils/maskEmail");
const { resolveActorOrg } = require("../utils/forceReset/scope");
const {
  getForceResetSettings,
  isForceResetAllowedFor,
} = require("../services/platformSettingService");

/**
 * The scoped (lower-admin) force reset checks, in order. Used by the
 * requireScopedForceReset middleware and by GET /status.
 * Returns { ok: true, org } | { ok: false, code, message }.
 */
async function checkScopedForceResetAccess(req) {
  // Login As tokens must never start a reset (protect sets isImpersonated)
  if (req.isImpersonated) {
    return {
      ok: false,
      code: "IMPERSONATION_NOT_ALLOWED",
      message: "Force reset isn't available while using Login As.",
    };
  }

  const settings = await getForceResetSettings();
  if (!isForceResetAllowedFor(settings, req.user.role)) {
    return {
      ok: false,
      code: "FORCE_RESET_DISABLED",
      message:
        "Force password reset is not enabled for your role. Contact the Master Admin.",
    };
  }

  const org = await resolveActorOrg(req.user);
  if (!org) {
    return {
      ok: false,
      code: "FORCE_RESET_NO_ORG",
      message:
        req.user.role === "BrokerageAdmin"
          ? "Your account isn't linked to a brokerage. Contact the Master Admin."
          : "Your account isn't linked to a team. Contact the Master Admin.",
    };
  }

  return { ok: true, org };
}

// Scoped (lower-admin) force reset gate. Runs after protect + authorize.
// Sets req.forceResetOrg = { brokerageId } | { teamId } (server-side only).
async function requireScopedForceReset(req, res, next) {
  try {
    const access = await checkScopedForceResetAccess(req);
    if (!access.ok) {
      return sendError(res, access.message, 403, { code: access.code });
    }

    req.forceResetOrg = access.org;
    return next();
  } catch (err) {
    console.error(
      "[ForceReset] access check failed:",
      scrubSensitive(err?.message || String(err)),
    );
    return sendError(res, "Failed to check force reset access", 500);
  }
}

module.exports = { checkScopedForceResetAccess, requireScopedForceReset };
