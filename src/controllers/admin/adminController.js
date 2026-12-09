const mongoose = require("mongoose");
const User = require("../../models/User");
const { additionalAdminFilter } = require("../../utils/teamAnchor");
const Team = require("../../models/Team");
const AuditService = require("../../services/auditService");
const { sendSuccess, sendError } = require("../../utils/response");
const generateToken = require("../../utils/generateToken");
const { toggleUserStatus } = require("../../utils/toggleUserStatus");
const { TEAM_ROLES, BROKERAGE_ROLES, roleLabel } = require("../../constants/roles");
const UserStatusLog = require("../../models/UserStatusLog");
const {
  createUserAccount,
  toCreatedUser,
} = require("../../utils/createUserAccount");
const SupportContact = require("../../models/SupportContact");
const supportContactService = require("../../services/supportContactService");
const { resolveLpmFlag, setLpmStatus } = require("../../utils/lpm");
const { buildTeamUserProfileHandlers } = require("../../utils/teamUserProfile");

const INTERNAL_ROLES = ["OfficeAdmin", ...TEAM_ROLES];
const IMPERSONATABLE_ROLES = ["OfficeAdmin", "BrokerageAdmin"];
// Acting Admins (temporary Team Admin cover) are team members, not Team Admins.
// Additional Team Admins belong to their primary's team: listed under it
// (Login As), never as a separate team in admin pickers, role fixed.
const NOT_ACTING_ADMIN = {
  "adminDelegation.teamAdminId": { $exists: false },
  teamAdminOf: { $exists: false },
};

exports.createBrokerageAdmin = async (req, res) => {
  try {
    const { user, error, status, code } = await createUserAccount(req.body, {
      role: "BrokerageAdmin",
      createdBy: req.user.id,
    });
    if (error) return sendError(res, error, status, code && { code });

    return sendSuccess(
      res,
      "Brokerage admin created successfully",
      toCreatedUser(user),
      201,
    );
  } catch (err) {
    console.error("createBrokerageAdmin error:", err);
    return sendError(res, "Failed to create brokerage admin", 500);
  }
};

// Add to getBrokerageAdmins
exports.getBrokerageAdmins = async (req, res) => {
  try {
    const brokerageAdmins = await User.find({ role: "BrokerageAdmin" }).select(
      "preferredName email isActive createdAt",
    );
    return sendSuccess(res, "Brokerage admins retrieved", { brokerageAdmins });
  } catch (err) {
    return sendError(res, "Failed to fetch brokerage admins", 500);
  }
};

// Admin creates OfficeAdmin
exports.createOfficeAdmin = async (req, res) => {
  try {
    if (req.body.role !== "OfficeAdmin") {
      return sendError(res, "Role must be OfficeAdmin only", 400);
    }

    const { user, error, status, code } = await createUserAccount(req.body, {
      role: "OfficeAdmin",
      createdBy: req.user.id,
    });
    if (error) return sendError(res, error, status, code && { code });

    return sendSuccess(
      res,
      "Team Admin created successfully",
      toCreatedUser(user),
      201,
    );
  } catch (err) {
    console.error("createOfficeAdmin error:", err);
    return sendError(res, "Failed to create Team Admin", 500);
  }
};

// Admin creates Internal Users too (LPM Yes/No, default No)
exports.createInternalUser = async (req, res) => {
  try {
    const { role } = req.body;
    if (!INTERNAL_ROLES.includes(role)) {
      return sendError(res, "Invalid internal role", 400);
    }

    const lpm = resolveLpmFlag(req.body.isLPM, role);
    if (lpm.error) return sendError(res, lpm.error, 400);

    const { user, error, status, code } = await createUserAccount(req.body, {
      role,
    });
    if (error) return sendError(res, error, status, code && { code });

    if (lpm.value === true) {
      await setLpmStatus({ user, isLPM: true, performer: req.user, req });
    }

    return sendSuccess(
      res,
      "Internal user created successfully",
      { ...toCreatedUser(user), isLPM: lpm.value === true },
      201,
    );
  } catch (err) {
    console.error("createInternalUser error:", err);
    return sendError(res, "Failed to create internal user", 500);
  }
};

// Get All Users
exports.getAllUsers = async (req, res) => {
  try {
    const users = await User.find().select("-password");
    return sendSuccess(res, "Users retrieved successfully", { users });
  } catch (err) {
    return sendError(res, "Failed to retrieve users", 500);
  }
};

// Get all Office Admin
exports.getOfficeAdmins = async (req, res) => {
  try {
    const admins = await User.find({ role: "OfficeAdmin", ...NOT_ACTING_ADMIN })
      .select("preferredName email team")
      .populate("team", "businessLegalName")
      .lean();

    const officeAdmins = admins
      .map((a) => ({
        _id: a._id,
        preferredName: a.preferredName,
        email: a.email,
        teamName: a.team?.businessLegalName || "",
      }))
      .sort((a, b) =>
        (a.teamName || a.preferredName).localeCompare(
          b.teamName || b.preferredName,
        ),
      );

    return sendSuccess(res, "Team Admins retrieved successfully", {
      officeAdmins,
    });
  } catch (err) {
    return sendError(res, "Failed to fetch Team Admins", 500);
  }
};

// Get Users as per office admin team
exports.getTeamsGroupedByOfficeAdmin = async (req, res) => {
  try {
    const officeAdmins = await User.find({
      role: "OfficeAdmin",
      ...NOT_ACTING_ADMIN,
    }).select("_id preferredName email");

    const result = [];

    for (const admin of officeAdmins) {
      const team = await User.find({
        createdBy: admin._id,
        role: { $in: INTERNAL_ROLES },
      }).select("preferredName email role");

      result.push({
        officeAdmin: {
          _id: admin._id,
          name: admin.preferredName,
          email: admin.email,
        },
        teamMembers: team,
      });
    }

    return sendSuccess(res, "Teams grouped successfully", { teams: result });
  } catch (error) {
    return sendError(res, "Failed to group teams", 500);
  }
};

// "Login As" list grouped the way the business is organised:
//   Brokerage (franchise) → its Brokerage Admin
//                         → each Team (expansion) → its Team Admin
//   others → admins not linked to an active team (legacy accounts)
// 3 queries in total, grouped in memory.
const toTarget = (u) =>
  u?._id
    ? {
        _id: u._id,
        preferredName: u.preferredName,
        email: u.email,
        role: u.role,
        isActive: u.isActive !== false,
      }
    : null;

exports.getLoginAsTargets = async (req, res) => {
  try {
    const adminFields = "preferredName email role isActive";
    const [franchises, expansions, additionalAdmins] = await Promise.all([
      Team.find({ teamType: "franchise", status: "Active" })
        .select("businessLegalName uniqueIdNumber companyCity admin")
        .populate("admin", adminFields)
        .sort({ businessLegalName: 1 })
        .lean(),
      Team.find({ teamType: "expansion", status: "Active" })
        .select(
          "businessLegalName uniqueIdNumber companyCity admin parentBrokerage",
        )
        .populate("admin", adminFields)
        .sort({ businessLegalName: 1 })
        .lean(),
      // Additional Team Admins, grouped by their own `team` (still listed
      // when the primary Team Admin's account was deleted)
      User.find(additionalAdminFilter())
        .select(`${adminFields} team`)
        .sort({ preferredName: 1 })
        .lean(),
    ]);

    const coAdminsByTeam = new Map();
    additionalAdmins.forEach((u) => {
      const k = String(u.team);
      coAdminsByTeam.set(k, [...(coAdminsByTeam.get(k) || []), toTarget(u)]);
    });

    const teamsByBrokerage = new Map(
      franchises.map((f) => [String(f._id), []]),
    );
    const orphanTeamAdmins = []; // team whose brokerage is not active
    expansions.forEach((t) => {
      const team = {
        _id: t._id,
        name: t.businessLegalName,
        uniqueIdNumber: t.uniqueIdNumber || "",
        city: t.companyCity || "",
        admin: toTarget(t.admin),
        // Additive: only on teams with additional Team Admins
        ...(coAdminsByTeam.has(String(t._id)) && {
          coAdmins: coAdminsByTeam.get(String(t._id)),
        }),
      };
      const list = teamsByBrokerage.get(String(t.parentBrokerage));
      if (list) list.push(team);
      else {
        if (team.admin)
          orphanTeamAdmins.push({ ...team.admin, teamName: team.name });
        (team.coAdmins || []).forEach((a) =>
          orphanTeamAdmins.push({ ...a, teamName: team.name }),
        );
      }
    });

    const brokerages = franchises.map((f) => ({
      _id: f._id,
      name: f.businessLegalName,
      uniqueIdNumber: f.uniqueIdNumber || "",
      city: f.companyCity || "",
      admin: toTarget(f.admin),
      teams: teamsByBrokerage.get(String(f._id)) || [],
    }));

    // Admins that are not the admin of any active team
    const linkedIds = [...franchises, ...expansions]
      .map((t) => t.admin?._id)
      .filter(Boolean);
    const unlinked = await User.find({
      role: { $in: IMPERSONATABLE_ROLES },
      _id: { $nin: linkedIds },
      ...NOT_ACTING_ADMIN, // a team member covering, not a legacy admin
    })
      .select(adminFields)
      .sort({ preferredName: 1 })
      .lean();

    // Additional Team Admins of a team that isn't active → "others", like
    // the Team Admin of that team
    const activeTeamIds = new Set(expansions.map((t) => String(t._id)));
    const otherCoAdmins = additionalAdmins
      .filter((u) => !activeTeamIds.has(String(u.team)))
      .map(toTarget);

    return sendSuccess(res, "Login-as targets fetched", {
      brokerages,
      others: [...orphanTeamAdmins, ...unlinked.map(toTarget), ...otherCoAdmins],
    });
  } catch (err) {
    console.error("getLoginAsTargets failed:", err);
    return sendError(res, "Failed to load Login As list", 500);
  }
};

// POST /api/admin/impersonate/:officeAdminId  (Master Admin)
exports.impersonateOfficeAdmin = async (req, res) => {
  try {
    const { officeAdminId } = req.params;
    if (!mongoose.isValidObjectId(officeAdminId)) {
      return sendError(res, "User not found", 404);
    }

    const targetUser = await User.findById(officeAdminId);
    if (!targetUser || !IMPERSONATABLE_ROLES.includes(targetUser.role)) {
      return sendError(res, "User not found", 404);
    }
    if (targetUser.isActive === false) {
      return sendError(
        res,
        "This account is deactivated. Activate it before using Login As.",
        403,
      );
    }

    const token = generateToken({
      user: targetUser,
      platform: "impersonate",
      portal: "internal",
      impersonator: req.user,
    });

    // Audit trail — never block the login if logging fails
    AuditService.logActivity({
      module: "User",
      action: "IMPERSONATE",
      entityId: targetUser._id,
      userId: req.user?._id,
      description: `Master Admin logged in as ${roleLabel(targetUser.role)} ${targetUser.email}`,
    }).catch((e) => console.error("Impersonation audit log failed:", e));

    return sendSuccess(res, "Impersonation successful", {
      token,
      user: {
        _id: targetUser._id,
        email: targetUser.email,
        preferredName: targetUser.preferredName,
        role: targetUser.role,
        isLPM: Boolean(targetUser.isLPM),
      },
    });
  } catch (error) {
    return sendError(res, "Impersonation failed", 500);
  }
};

// Activating and Deactivating the user.
exports.toggleUserStatus = (req, res) =>
  toggleUserStatus(req, res, {
    scopeCheck: async (targetUser, performer) => {
      // Admin cannot toggle another Admin
      return targetUser.role !== "Admin";
    },
  });

exports.getUserStatusLogs = async (req, res) => {
  try {
    const { userId } = req.params;
    const logs = await UserStatusLog.find({ targetUser: userId })
      .populate("performedBy", "preferredName email role")
      .populate("targetUser", "preferredName email role")
      .sort({ createdAt: -1 })
      .limit(50);

    return sendSuccess(res, "Status logs retrieved", { logs });
  } catch (err) {
    return sendError(res, "Failed to fetch logs", 500);
  }
};

exports.deleteUser = async (req, res) => {
  try {
    await User.findByIdAndDelete(req.params.id);
    return sendSuccess(res, "User deleted successfully");
  } catch (err) {
    return sendError(res, "Failed to delete user", 500);
  }
};

exports.updateUserRole = async (req, res) => {
  try {
    const { role } = req.body;
    // An Acting Admin's role only changes through My Team → Remove admin
    const user = await User.findOneAndUpdate(
      { _id: req.params.id, ...NOT_ACTING_ADMIN },
      { role },
      { new: true },
    ).select("-password");

    if (!user) {
      const other = await User.findById(req.params.id)
        .select("teamAdminOf")
        .lean();
      if (other?.teamAdminOf) {
        return sendError(
          res,
          "This user is a Team Admin of a team with several admins. Their role can't be changed.",
          409,
        );
      }
      if (other) {
        return sendError(
          res,
          "This user is an Acting Admin. Remove their admin access in My Team first.",
          409,
        );
      }
      return sendError(res, "User not found", 404);
    }

    return sendSuccess(res, "User role updated successfully", { user });
  } catch (err) {
    return sendError(res, "Failed to update user role", 500);
  }
};

// Master Admin: update Renter's Choice support details
exports.updateSupportContact = async (req, res) => {
  try {
    const { value, errors } = supportContactService.validateSupportContact(
      req.body,
    );
    if (errors.length) return sendError(res, errors.join(", "), 400);
    if (!Object.keys(value).length)
      return sendError(res, "Nothing to update", 400);

    const before = await supportContactService.getSupportContact();

    await SupportContact.findOneAndUpdate(
      { key: "default" },
      { $set: { ...value, updatedBy: req.user._id } },
      { upsert: true, new: true, runValidators: true },
    );

    const after = await supportContactService.getSupportContact();

    // Audit — never fail the save because of logging
    AuditService.logActivity({
      entityType: "settings",
      entityId: req.user._id,
      action: "updated",
      actionDetails: "Renter's Choice support contact updated",
      changes: Object.keys(value)
        .filter((f) => before[f] !== after[f])
        .map((f) => ({ field: f, oldValue: before[f], newValue: after[f] })),
      performedBy: req.user._id,
      ipAddress: req.ip,
      userAgent: req.get("User-Agent"),
    }).catch((e) => console.error("Support contact audit failed:", e));

    return sendSuccess(res, "Support contact updated", after);
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to update support contact",
      500,
    );
  }
};

// ─── Edit team user (Brokerage Locations): name + LPM ─────────────────────
// Master Admin can edit every brokerage/team user, but never another Admin
const EDITABLE_TEAM_USER_ROLES = [
  ...BROKERAGE_ROLES,
  "OfficeAdmin",
  ...TEAM_ROLES,
];

const teamUserProfile = buildTeamUserProfileHandlers({
  canEditName: true,
  scopeCheck: async (target) => EDITABLE_TEAM_USER_ROLES.includes(target.role),
});

exports.getTeamUserProfile = teamUserProfile.getProfile;
exports.updateTeamUserProfile = teamUserProfile.updateProfile;
