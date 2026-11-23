const bcrypt = require("bcryptjs");
const User = require("../../models/User");
const AuditService = require("../../services/auditService");
const { enqueueEmail } = require("../../services/emailQueue");
const { sendError, sendSuccess } = require("../../utils/response");
const { scrubSensitive } = require("../../utils/maskEmail");
const {
  STRONG_PASSWORD,
  STRONG_PASSWORD_MESSAGE,
} = require("../../constants/password");
const {
  getResetTokenTtlHours,
  getResetTokenTtlMs,
  createResetToken,
  isResetTokenFormat,
  hashResetToken,
  buildResetLink,
} = require("../../utils/forceReset/resetToken");
const {
  isSignoutAllEnabled,
  getPasswordChangedAt,
} = require("../../utils/markPasswordChanged");

// Public, shared by every user type (internal, Owner, Vendor, Tenant).
// Tokens / links are never logged or returned.

const RESEND_COOLDOWN_MS = 60 * 1000;

const RESEND_MSG =
  "If your account needs a password reset, we've emailed you a new reset link.";
const INVALID_LINK_MSG =
  "This reset link is invalid or has expired. Please request a new one from the sign-in page.";
const INVALID_LINK = { code: "RESET_LINK_INVALID" };

const normalizeEmail = (e) =>
  String(e || "")
    .trim()
    .toLowerCase();

const displayName = (user) => user.preferredName || user.technicianName || "";

const logError = (where, err) =>
  console.error(
    `[PasswordReset] ${where} failed:`,
    scrubSensitive(err?.message || String(err)),
  );

// POST /api/auth/password-reset/resend  { email }
// Same response whether or not the account exists / needs a reset.
exports.resendResetLink = async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  if (!email) return sendError(res, "Email is required", 400);

  try {
    const user = await User.findOne({
      email,
      mustResetPassword: true,
      isActive: true,
    })
      .select("_id email preferredName technicianName")
      .lean();

    if (user) {
      const reset = createResetToken();
      const link = buildResetLink(reset.token); // throws before any DB change if misconfigured

      // Atomic 60s cooldown: the current token's issue time is
      // resetTokenExpires - TTL, so "issued over 60s ago" ⇔
      // resetTokenExpires <= now - 60s + TTL. Rotating kills the old link.
      const issuedBefore = new Date(
        Date.now() - RESEND_COOLDOWN_MS + getResetTokenTtlMs(),
      );
      const { modifiedCount } = await User.updateOne(
        {
          _id: user._id,
          mustResetPassword: true,
          isActive: true,
          $or: [
            { resetTokenExpires: null },
            { resetTokenExpires: { $lte: issuedBefore } },
          ],
        },
        {
          $set: {
            resetTokenHash: reset.tokenHash,
            resetTokenExpires: reset.expiresAt,
          },
        },
      );

      if (modifiedCount) {
        await enqueueEmail({
          to: user.email,
          template: "forceReset",
          data: {
            name: displayName(user),
            link,
            expiresInHours: getResetTokenTtlHours(),
          },
          userId: user._id,
        });
      }
    }
  } catch (err) {
    // Still the generic answer: an error must not reveal the account exists
    logError("resend", err);
  }

  return sendSuccess(res, RESEND_MSG);
};

// POST /api/auth/password-reset/validate  { token }  → { name, role }
exports.validateResetToken = async (req, res) => {
  try {
    const token = String(req.body?.token || "");
    if (!isResetTokenFormat(token)) {
      return sendError(res, INVALID_LINK_MSG, 400, INVALID_LINK);
    }

    const user = await User.findOne({
      resetTokenHash: hashResetToken(token),
      resetTokenExpires: { $gt: new Date() },
      isActive: true,
    })
      .select("preferredName technicianName role")
      .lean();
    if (!user) return sendError(res, INVALID_LINK_MSG, 400, INVALID_LINK);

    return sendSuccess(res, "Reset link is valid", {
      name: displayName(user),
      role: user.role,
    });
  } catch (err) {
    logError("validate", err);
    return sendError(res, "Failed to validate the reset link", 500);
  }
};

// POST /api/auth/password-reset/complete  { token, password }
exports.completePasswordReset = async (req, res) => {
  try {
    const token = String(req.body?.token || "");
    const password = String(req.body?.password || "");

    if (!isResetTokenFormat(token)) {
      return sendError(res, INVALID_LINK_MSG, 400, INVALID_LINK);
    }
    if (!STRONG_PASSWORD.test(password)) {
      return sendError(res, STRONG_PASSWORD_MESSAGE, 400);
    }

    // findOneAndUpdate skips the pre-save hook → hash here (same cost as the model)
    const passwordHash = await bcrypt.hash(password, await bcrypt.genSalt(10));

    // One atomic, single-use update: two parallel submits can't both succeed.
    // passwordChangedAt is set here only when SIGNOUT_ALL_ON_PASSWORD_CHANGE
    // is on (same rule as markPasswordChanged); otherwise only a force reset sets it.
    const user = await User.findOneAndUpdate(
      {
        resetTokenHash: hashResetToken(token),
        resetTokenExpires: { $gt: new Date() },
        isActive: true,
      },
      {
        $set: {
          password: passwordHash,
          mustResetPassword: false,
          ...(isSignoutAllEnabled() && {
            passwordChangedAt: getPasswordChangedAt(),
          }),
        },
        $unset: { resetTokenHash: 1, resetTokenExpires: 1 },
        $inc: { internalWebSessionVersion: 1, externalWebSessionVersion: 1 },
      },
      { new: true },
    )
      .select("_id email preferredName technicianName")
      .lean();

    if (!user) return sendError(res, INVALID_LINK_MSG, 400, INVALID_LINK);

    enqueueEmail({
      to: user.email,
      template: "passwordChanged",
      data: { name: displayName(user) },
      userId: user._id,
    }).catch((e) => logError("password-changed email", e));

    AuditService.logActivity({
      entityType: "user",
      entityId: user._id,
      action: "password_reset_completed",
      actionDetails: "Password set via reset link",
      performedBy: user._id,
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
    }).catch(() => {});

    return sendSuccess(
      res,
      "Your password has been reset. Please log in with your new password.",
    );
  } catch (err) {
    logError("complete", err);
    return sendError(res, "Failed to reset password", 500);
  }
};
