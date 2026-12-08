const mongoose = require("mongoose");
const User = require("../models/User");
const UserStatusLog = require("../models/UserStatusLog");
const { sendSuccess, sendError } = require("./response");
const endUserSessions = require("./endUserSessions");
const AuditService = require("../services/auditService");
const {
  catchUpVendorAssignmentsSafe,
} = require("../services/vendorAssignmentCatchUp");

/**
 * Master Admin deactivates an Acting Admin: restore their previous role,
 * remove the delegation and deactivate — one atomic update (the delegation
 * read is part of the filter), then end sessions and log both changes.
 * Same success response as a normal deactivation.
 */
async function deactivateActingAdmin(req, res, { targetUser, performer, reason }) {
  const delegation = targetUser.adminDelegation;
  const previousRole = delegation.previousRole;

  const updated = await User.findOneAndUpdate(
    {
      _id: targetUser._id,
      role: "OfficeAdmin",
      isActive: { $ne: false },
      "adminDelegation.teamAdminId": delegation.teamAdminId,
      "adminDelegation.grantedAt": delegation.grantedAt,
      "adminDelegation.previousRole": previousRole,
    },
    {
      $set: { role: previousRole, isActive: false, deactivatedVia: null },
      $unset: { adminDelegation: 1 },
      $inc: { internalWebSessionVersion: 1, externalWebSessionVersion: 1 },
    },
    { new: true, runValidators: true },
  ).select("_id isActive");
  if (!updated) {
    return sendError(
      res,
      "This user was changed by someone else. Refresh and try again.",
      409,
    );
  }

  // All devices: tokens, push, live sockets (never throws)
  await endUserSessions([updated._id]);

  // Status change — same log as any deactivation
  await UserStatusLog.create({
    targetUser: updated._id,
    performedBy: performer._id,
    performedByRole: performer.role,
    action: "deactivated",
    previousStatus: true,
    newStatus: false,
    reason: reason ? String(reason).trim().slice(0, 500) : null,
    ipAddress: req.ip,
    userAgent: req.headers["user-agent"],
  });

  // Role change — an audit failure never fails the request
  AuditService.logActivity({
    entityType: "user",
    entityId: updated._id,
    action: "updated",
    actionDetails:
      "Acting Team Admin access removed and user deactivated by Master Admin",
    changes: [
      { field: "role", oldValue: "OfficeAdmin", newValue: previousRole },
      { field: "isActive", oldValue: true, newValue: false },
    ],
    performedBy: performer._id,
    ipAddress: req.ip,
    userAgent: req.headers["user-agent"],
  }).catch((e) => console.error("Admin delegation audit failed:", e?.name));

  return sendSuccess(res, "User deactivated successfully", {
    userId: updated._id,
    isActive: false,
    action: "deactivated",
  });
}

/**
 * Activate / deactivate a user (shared by Master Admin + My Team).
 *
 * Body:
 *   password  (required) performer's own password — re-auth for a sensitive action
 *   reason    (optional) stored in the audit log
 *   isActive  (optional) the DESIRED status. When sent, the call is idempotent:
 *             a double-click or a stale screen can't flip the user back.
 *             When omitted it toggles (old behaviour → existing screens keep working).
 *
 * @param {Object} options
 * @param {Function} options.scopeCheck - async fn(targetUser, performer) => boolean
 *   Return true if the performer is allowed to change this target.
 */
exports.toggleUserStatus = async (req, res, options = {}) => {
  const { scopeCheck } = options;

  try {
    const { userId } = req.params;
    const { password, reason, isActive } = req.body;

    // 0. Bad id → 404 instead of a CastError 500
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return sendError(res, "User not found", 404);
    }

    if (isActive !== undefined && typeof isActive !== "boolean") {
      return sendError(res, "isActive must be true or false", 400);
    }

    // 1. Require password
    if (!password) {
      return sendError(res, "Password is required to perform this action", 400);
    }

    // 2. Verify performer's password
    const performer = await User.findById(req.user._id).select("+password");
    if (!performer) return sendError(res, "Unauthorized", 401);

    const isMatch = await performer.matchPassword(password);
    if (!isMatch) {
      return sendError(res, "Incorrect password. Action not permitted.", 403);
    }

    // 3. Find target user
    const targetUser = await User.findById(userId);
    if (!targetUser) return sendError(res, "User not found", 404);

    // 4. Prevent self-toggle
    if (targetUser._id.equals(performer._id)) {
      return sendError(res, "You cannot change your own status", 400);
    }

    // 5. Scope check (role-based authorization)
    if (scopeCheck) {
      const allowed = await scopeCheck(targetUser, performer);
      if (!allowed) {
        return sendError(res, "Not authorized to modify this user", 403);
      }
    }

    const previousStatus = targetUser.isActive !== false;
    const newStatus =
      typeof isActive === "boolean" ? isActive : !previousStatus;

    // Acting Admin: the Master Admin (not Login As) removes the admin access
    // and deactivates in one step; everyone else must remove it first
    // (My Team → Remove admin).
    if (!newStatus && previousStatus && targetUser.adminDelegation?.teamAdminId) {
      if (performer.role === "Admin" && !req.isImpersonated) {
        return deactivateActingAdmin(req, res, { targetUser, performer, reason });
      }
      return sendError(
        res,
        "This user is an Acting Admin. Remove their admin access before deactivating.",
        409,
      );
    }

    // 6. Already in the requested state → nothing to do (no log, no session kill)
    if (newStatus === previousStatus) {
      // Switched off by a team / brokerage, now also by hand → the manual
      // deactivate sticks (a later reactivation must not touch it)
      if (!newStatus && targetUser.deactivatedVia) {
        await User.updateOne(
          { _id: targetUser._id, isActive: false },
          { $set: { deactivatedVia: null } },
        );
      }
      return sendSuccess(
        res,
        `User is already ${newStatus ? "active" : "inactive"}`,
        {
          userId: targetUser._id,
          isActive: newStatus,
          action: "unchanged",
        },
      );
    }

    // 7. Change status
    targetUser.isActive = newStatus;
    // Set by hand now → a later team / brokerage reactivation must not touch it
    targetUser.deactivatedVia = null;

    // 8. Invalidate sessions if deactivating
    if (!newStatus) {
      targetUser.internalWebSessionVersion += 1;
      targetUser.externalWebSessionVersion += 1;
    }

    await targetUser.save();

    // All devices: tokens, push, live sockets (never throws)
    if (!newStatus) await endUserSessions([targetUser._id]);

    // 9. Write audit log
    const action = newStatus ? "activated" : "deactivated";
    await UserStatusLog.create({
      targetUser: targetUser._id,
      performedBy: performer._id,
      performedByRole: performer.role,
      action,
      previousStatus,
      newStatus,
      reason: reason ? String(reason).trim().slice(0, 500) : null,
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
    });

    // A re-activated vendor joins their company's assignments still awaiting acceptance
    if (newStatus && targetUser.role === "Vendor") {
      catchUpVendorAssignmentsSafe([targetUser._id]);
    }

    return sendSuccess(res, `User ${action} successfully`, {
      userId: targetUser._id,
      isActive: targetUser.isActive,
      action,
    });
  } catch (err) {
    console.error("toggleUserStatus error:", err);
    return sendError(res, "Failed to update user status", 500);
  }
};
