const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const User = require("../../models/User");
const { sendSuccess, sendError } = require("../../utils/response");
const { INTERNAL_ROLES, roleLabel } = require("../../constants/roles");

// Generate JWT
const generateToken = require("../../utils/generateToken");
const { sendPasswordChangedEmail } = require("../../services/emailService");
const {
  ACCOUNT_DEACTIVATED,
  PASSWORD_RESET_REQUIRED,
  PASSWORD_RESET_REQUIRED_MSG,
} = require("../../utils/forceReset/sessionCheck");
const {
  checkCurrentPassword,
} = require("../../utils/forceReset/checkCurrentPassword");
const {
  STRONG_PASSWORD,
  STRONG_PASSWORD_MESSAGE,
} = require("../../constants/password");
const AuditService = require("../../services/auditService");
const { markPasswordChanged } = require("../../utils/markPasswordChanged");

// Login
exports.loginInternal = async (req, res, next) => {
  try {
    const { email, password, platform = "web" } = req.body;

    const user = await User.findOne({ email: email.toLowerCase().trim() });
    if (!user || !INTERNAL_ROLES.includes(user.role)) {
      return sendError(res, "Invalid credentials", 401);
    }

    if (!user.isActive) {
      return sendError(
        res,
        "Your account has been deactivated. Please contact your administrator.",
        403,
        { code: ACCOUNT_DEACTIVATED },
      );
    }

    // Admin force reset: the old password no longer works, so say why
    if (user.mustResetPassword) {
      return sendError(res, PASSWORD_RESET_REQUIRED_MSG, 403, {
        code: PASSWORD_RESET_REQUIRED,
      });
    }

    const isMatch = await user.matchPassword(password);
    if (!isMatch) {
      return sendError(res, "Invalid credentials", 401);
    }

    if (platform === "web") {
      user.internalWebSessionVersion += 1;
      await user.save();
    }

    const token = generateToken({
      user,
      platform,
      portal: "internal",
    });

    const userData = {
      _id: user._id,
      preferredName: user.preferredName,
      profileImage: user.profileImage,
      email: user.email,
      role: user.role,
      isLPM: Boolean(user.isLPM),
      defaultRepairTab: user.defaultRepairTab,
      itemsPerPagePreference: user.itemsPerPagePreference,
      token,
    };

    return sendSuccess(res, `You are logged in as ${roleLabel(user.role)}`, userData);
  } catch (err) {
    next(err);
  }
};

// Impersonate Vendor
exports.impersonateVendor = async (req, res) => {
  try {
    const { vendorId } = req.params;

    const vendor = await User.findById(vendorId);

    if (!vendor || vendor.role !== "Vendor") {
      return sendError(res, "Vendor not found", 404);
    }

    if (!vendor.isActive) {
      return sendError(res, "Vendor account is inactive", 403);
    }

    const token = generateToken({
      user: vendor,
      platform: "impersonate",
      portal: "external",
      impersonator: req.user,
    });

    return sendSuccess(res, "Vendor impersonation successful", {
      token,
      user: {
        _id: vendor._id,
        email: vendor.email,
        technicianName: vendor.technicianName,
        role: vendor.role,
      },
    });
  } catch (error) {
    return sendError(res, "Vendor impersonation failed", 500);
  }
};

// Change Password (logged-in, internal portal)
exports.changePassword = async (req, res, next) => {
  try {
    // a. Login As session → not allowed. protect already verified the token.
    const authHeader = req.headers.authorization || "";
    const bearer = authHeader.startsWith("Bearer ")
      ? authHeader.slice(7)
      : "";
    const decoded = jwt.decode(bearer) || {};
    if (decoded.impersonatedBy) {
      return sendError(
        res,
        "Password can't be changed while signed in as another user.",
        403,
        { code: "IMPERSONATION_NOT_ALLOWED" },
      );
    }

    // b. Validate input
    const currentPassword = String(req.body?.currentPassword || "");
    const newPassword = String(req.body?.newPassword || "");
    const confirmPassword = String(req.body?.confirmPassword || "");

    if (!currentPassword || !newPassword || !confirmPassword) {
      return sendError(
        res,
        "Current password, new password and confirm password are required",
        400,
      );
    }
    if (newPassword !== confirmPassword) {
      return sendError(res, "Passwords do not match", 400);
    }
    if (!STRONG_PASSWORD.test(newPassword)) {
      return sendError(res, STRONG_PASSWORD_MESSAGE, 400);
    }

    // c. Current password (403 INVALID_CURRENT_PASSWORD, never 401)
    const passwordError = await checkCurrentPassword(
      req,
      res,
      currentPassword,
    );
    if (passwordError) return passwordError;

    const user = await User.findById(req.user._id);
    if (!user) {
      return sendError(res, "User not found", 404);
    }

    // d. New must differ from current
    if (await user.matchPassword(newPassword)) {
      return sendError(
        res,
        "New password must be different from your current password.",
        400,
      );
    }

    // e. Save (hashed by the pre-save hook) and end every other web session
    user.password = newPassword;
    markPasswordChanged(user);

    const savedUser = await user.save();

    // g. Audit (fire-and-forget, no password values)
    AuditService.logActivity({
      action: "password_changed",
      entityType: "user",
      entityId: savedUser._id,
      performedBy: savedUser._id,
      actionDetails: "Password changed",
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
    }).catch(() => {});

    sendPasswordChangedEmail({
      to: savedUser.email,
      name: savedUser.preferredName,
    }).catch((e) =>
      console.error("Password changed notice failed:", e.message),
    );

    // f. Fresh token on the new session version, so this browser stays signed in
    const token = generateToken({
      user: savedUser,
      platform: decoded.platform === "mobile" ? "mobile" : "web",
      portal: "internal",
    });

    // h.
    return sendSuccess(res, "Password updated successfully", { token });
  } catch (err) {
    next(err);
  }
};

const PROFILE_FIELDS = [
  "legalName",
  "preferredName",
  "replyToEmail",
  "alertEmail",
  "timeZone",
  "contactInfo",
  "emailSignature",
];
const PROFILE_SELECT = `email role profileImage isLPM ${PROFILE_FIELDS.join(" ")}`;

// GET /profile → load Settings → My Profile
exports.getProfile = async (req, res, next) => {
  try {
    const user = await User.findById(req.user.id).select(PROFILE_SELECT).lean();
    if (!user) return sendError(res, "User not found", 404);
    return sendSuccess(res, "Profile fetched", {
      ...user,
      isLPM: Boolean(user.isLPM),
    });
  } catch (err) {
    next(err);
  }
};

// Update Profile
exports.updateProfile = async (req, res, next) => {
  try {
    const updates = {};
    PROFILE_FIELDS.forEach((f) => {
      if (req.body[f] !== undefined) updates[f] = String(req.body[f]).trim();
    });

    if (updates.preferredName === "") {
      return sendError(res, "Preferred name is required", 400);
    }
    if (Object.keys(updates).length === 0) {
      return sendError(res, "No valid fields provided to update", 400);
    }

    const user = await User.findByIdAndUpdate(req.user.id, updates, {
      new: true,
      runValidators: true,
    }).select(PROFILE_SELECT);

    if (!user) return sendError(res, "User not found", 404);
    return sendSuccess(res, "Profile updated successfully", user);
  } catch (err) {
    next(err);
  }
};

// Forgot Password
// exports.forgotPassword = async (req, res, next) => {
//   try {
//     const { email } = req.body;
//     const user = await User.findOne({ email });

//     if (!user || !INTERNAL_ROLES.includes(user.role)) {
//       return sendError(res, "No internal account found with that email", 404);
//     }

//     const resetToken = crypto.randomBytes(20).toString("hex");
//     const hashedToken = crypto
//       .createHash("sha256")
//       .update(resetToken)
//       .digest("hex");

//     user.resetPasswordToken = hashedToken;
//     user.resetPasswordExpires = Date.now() + 60 * 60 * 1000; // 1 hour

//     await user.save();

//     const appUrl = (process.env.CLIENT_APP_URL || process.env.CORS_ORIGIN || "")
//       .split(",")[0]
//       .trim();
//     const resetUrl = `${appUrl}/reset?token=${resetToken}`;

//     return sendSuccess(res, "Reset link generated", { resetUrl });
//   } catch (err) {
//     next(err);
//   }
// };

// Reset Password (from token)
// exports.resetPassword = async (req, res, next) => {
//   try {
//     const { token, password } = req.body;

//     const hashedToken = crypto.createHash("sha256").update(token).digest("hex");

//     const user = await User.findOne({
//       resetPasswordToken: hashedToken,
//       resetPasswordExpires: { $gt: Date.now() },
//     });

//     if (!user || !INTERNAL_ROLES.includes(user.role)) {
//       return sendError(res, "Invalid or expired reset token", 400);
//     }

//     user.password = password;

//     user.internalWebSessionVersion += 1;
//     user.externalWebSessionVersion += 1;

//     user.resetPasswordToken = undefined;
//     user.resetPasswordExpires = undefined;

//     await user.save();

//     return sendSuccess(res, "Password has been reset successfully");
//   } catch (err) {
//     next(err);
//   }
// };
