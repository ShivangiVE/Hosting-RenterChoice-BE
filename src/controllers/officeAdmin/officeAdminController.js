const mongoose = require("mongoose");
const { TEAM_ROLES } = require("../../constants/roles");
const User = require("../../models/User");
const {
  promoteActingAdmin,
  demoteActingAdmin,
} = require("../../services/adminDelegationService");
const {
  getTeamAnchorId,
  isActingAdmin,
  actingAdminFilter,
} = require("../../utils/teamAnchor");
const { sendSuccess, sendError } = require("../../utils/response");
const { toggleUserStatus } = require("../../utils/toggleUserStatus");
const {
  createUserAccount,
  toCreatedUser,
} = require("../../utils/createUserAccount");
const { LPM_MANAGER_ROLES, resolveLpmFlag, setLpmStatus } = require("../../utils/lpm");
const {
  INVITE_SELECT,
  trySendUserInvite,
  resendUserInvite,
  createdWithInviteMessage,
  withInvitePending,
} = require("../../utils/userInvite");

const INTERNAL_ROLES = TEAM_ROLES;

// ─── Team list helpers ──────────────────────────────────────────────────────
// Page sizes match User.itemsPerPagePreference, so the FE "items per page"
// preference always maps to an allowed value.
const ALLOWED_LIMITS = [10, 25, 50, 100];
const DEFAULT_LIMIT = 10;

// Only what the team table needs — never send password/OTP/session fields.
const TEAM_MEMBER_FIELDS =
  "preferredName legalName fullName firstName lastName email role isActive isLPM profileImage createdAt";

const STATUS_FILTERS = {
  active: { isActive: { $ne: false } },
  inactive: { isActive: false },
};

// Acting Admin info sent to the client: role it returns to + since when (no ids).
// Undefined for everyone else, so their rows/detail stay byte-identical.
const publicDelegation = (d) =>
  d?.teamAdminId
    ? { previousRole: d.previousRole, grantedAt: d.grantedAt }
    : undefined;

const withPublicDelegation = (row) => {
  const { adminDelegation, ...rest } = row;
  const pub = publicDelegation(adminDelegation);
  return pub ? { ...rest, adminDelegation: pub } : rest;
};

// Escape user input before building a RegExp (prevents ReDoS / regex injection).
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const getTeamScope = async (user) => {
  if (user.role === "Admin") return {};

  if (user.role === "BrokerageAdmin") {
    const myOfficeAdmins = await User.find({
      role: "OfficeAdmin",
      createdBy: user._id,
    })
      .select("_id")
      .lean();
    return { createdBy: { $in: myOfficeAdmins.map((a) => a._id) } };
  }

  // Acting Admin → the original Team Admin's team
  if (user.role === "OfficeAdmin")
    return { createdBy: await getTeamAnchorId(user) };

  if (INTERNAL_ROLES.includes(user.role)) {
    const self = await User.findById(user._id).select("createdBy").lean();
    return self?.createdBy ? { createdBy: self.createdBy } : null;
  }

  return null;
};

// OfficeAdmin creates internal team users
exports.createInternalUser = async (req, res) => {
  try {
    const { role } = req.body;
    if (!INTERNAL_ROLES.includes(role)) {
      return sendError(res, "Invalid role for internal creation", 400);
    }

    const lpm = resolveLpmFlag(req.body.isLPM, role);
    if (lpm.error) return sendError(res, lpm.error, 400);

    // Invite flow: body.password is ignored; the user sets their own
    // Acting Admin → new members belong to the original Team Admin's team
    const createdBy = await getTeamAnchorId(req.user);
    const { user, inviteToken, error, status, code } = await createUserAccount(
      req.body,
      { role, createdBy, invite: true },
    );
    if (error) return sendError(res, error, status, code && { code });

    if (lpm.value === true) {
      await setLpmStatus({ user, isLPM: true, performer: req.user, req });
    }

    const inviteEmailSent = await trySendUserInvite({
      user,
      token: inviteToken,
    });

    return sendSuccess(
      res,
      createdWithInviteMessage("Internal user", user.email, inviteEmailSent),
      { ...toCreatedUser(user), isLPM: lpm.value === true, inviteEmailSent },
      201,
    );
  } catch (err) {
    console.error("createInternalUser error:", err);
    return sendError(res, "Failed to create internal user", 500);
  }
};

// OfficeAdmin can list all team users
// exports.getInternalUsers = async (req, res) => {
//   try {
//     const filter = {
//       role: { $in: INTERNAL_ROLES },
//     };

//     if (req.query.createdBy) {
//       filter.createdBy = req.query.createdBy;
//     }

//     const users = await User.find(filter).select("-password");
//     return sendSuccess(res, "Internal users retrieved successfully", { users });
//   } catch (err) {
//     return sendError(res, "Failed to retrieve internal users", 500);
//   }
// };

/**
 * GET /api/officeAdmin/team-users
 *
 * Query (all optional):
 *   page    1-based page number. If present → paginated response.
 *   limit   10 | 25 | 50 | 100 (default 10)
 *   search  matches name or email (case-insensitive)
 *   status  "active" | "inactive"
 *
 * Without `page` it behaves exactly as before (all users, same shape), so
 * existing screens keep working. With `page` it returns:
 *   { users: [...], pagination: { current, pages, total, limit } }
 */
exports.getInternalUsers = async (req, res) => {
  try {
    const scope = await getTeamScope(req.user);
    if (!scope) {
      return sendError(res, "No associated OfficeAdmin found", 403);
    }

    const filter = { role: { $in: INTERNAL_ROLES }, ...scope };

    const search = String(req.query.search || "")
      .trim()
      .slice(0, 100);
    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      filter.$or = [
        { preferredName: rx },
        { legalName: rx },
        { fullName: rx },
        { firstName: rx },
        { lastName: rx },
        { email: rx },
      ];
    }

    const statusFilter =
      STATUS_FILTERS[String(req.query.status || "").toLowerCase()];
    if (statusFilter) Object.assign(filter, statusFilter);

    // Acting Admin of this team (role OfficeAdmin) — same scope / search / status
    const actingFilter = { ...filter, ...actingAdminFilter() };

    // ── Legacy (no `page`): unchanged response for existing screens ──
    if (req.query.page === undefined) {
      const findRows = (f) =>
        User.find(f)
          .select("-password +inviteTokenHash")
          .populate("createdBy", "preferredName email role");
      const [docs, actingDocs] = await Promise.all([
        findRows(filter),
        findRows(actingFilter),
      ]);

      // Same rows as before (inviteAcceptedAt was already returned) + invitePending;
      // Acting Admin rows are appended (none → identical response)
      const users = [
        ...docs.map((doc) =>
          withInvitePending(doc.toJSON(), { keepAcceptedAt: true }),
        ),
        ...actingDocs.map((doc) =>
          withInvitePending(withPublicDelegation(doc.toJSON()), {
            keepAcceptedAt: true,
          }),
        ),
      ];

      return sendSuccess(res, "Internal users retrieved successfully", {
        users,
      });
    }

    // ── Paginated ──
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const requestedLimit = parseInt(req.query.limit, 10);
    const limit = ALLOWED_LIMITS.includes(requestedLimit)
      ? requestedLimit
      : DEFAULT_LIMIT;

    // Team members + the team's Acting Admin in one sorted page
    const { role: memberRoleFilter, ...pageFilter } = filter;
    pageFilter.$and = [
      { $or: [{ role: memberRoleFilter }, { ...actingAdminFilter() }] },
    ];

    const [rows, total] = await Promise.all([
      User.find(pageFilter)
        .select(
          `${TEAM_MEMBER_FIELDS} adminDelegation inviteAcceptedAt +inviteTokenHash`,
        )
        .sort({ createdAt: -1, _id: -1 }) // stable order across pages
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      User.countDocuments(pageFilter),
    ]);

    return sendSuccess(res, "Internal users retrieved successfully", {
      users: rows.map((row) => withInvitePending(withPublicDelegation(row))),
      pagination: {
        current: page,
        pages: Math.max(Math.ceil(total / limit), 1),
        total,
        limit,
      },
      // Team Admin viewers only (other roles: response unchanged): may they
      // promote / remove the Acting Admin? Not an Acting Admin, not Login As.
      ...(req.user.role === "OfficeAdmin" && {
        canManageAdminAccess: !isActingAdmin(req.user) && !req.isImpersonated,
      }),
    });
  } catch (err) {
    console.error(err);
    return sendError(res, "Failed to retrieve internal users", 500);
  }
};

// ─── Single team member (Settings → My Team → details panel) ────────────────
const MEMBER_DETAIL_FIELDS =
  "preferredName legalName fullName firstName lastName email role isActive isLPM lpmUpdatedAt profileImage contactInfo emailSignature printfection createdAt";
// Shape sent to the FE. Printfection spend comes from orders, which don't
// exist in this system yet → 0 until that integration is built.
const toMemberDetail = (u) => ({
  _id: u._id,
  preferredName: u.preferredName,
  legalName: u.legalName,
  fullName: u.fullName || "",
  firstName: u.firstName,
  lastName: u.lastName,
  email: u.email,
  role: u.role,
  isActive: u.isActive,
  isLPM: Boolean(u.isLPM),
  lpmUpdatedAt: u.lpmUpdatedAt || null,
  profileImage: u.profileImage,
  contactInfo: u.contactInfo || "",
  emailSignature: u.emailSignature || "",
  printfection: {
    monthlyBudget: u.printfection?.monthlyBudget ?? 0,
    spentThisMonth: 0, // TODO(Printfection): sum of this month's orders
    addedThisMonth: 0, // TODO(Printfection): budget top-ups this month
    canIssueSwag: Boolean(u.printfection?.canIssueSwag),
  },
  // Acting Admin only (undefined → omitted from JSON for everyone else)
  adminDelegation: publicDelegation(u.adminDelegation),
});

// Team members only. includeActingAdmin: also the team's Acting Admin
// (read-only detail panel) — every change path keeps the member-only rule.
const findScopedMember = async (
  performer,
  id,
  fields = MEMBER_DETAIL_FIELDS,
  { includeActingAdmin = false } = {},
) => {
  if (!mongoose.Types.ObjectId.isValid(id)) return null;
  const scope = await getTeamScope(performer);
  if (!scope) return null;
  const roleRule = includeActingAdmin
    ? { $or: [{ role: { $in: INTERNAL_ROLES } }, actingAdminFilter()] }
    : { role: { $in: INTERNAL_ROLES } };
  return User.findOne({
    _id: id,
    ...roleRule,
    ...scope,
  }).select(fields);
};

// POST /api/officeAdmin/internal-users/:id/resend-invite
exports.resendInternalUserInvite = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return sendError(res, "Invalid user id", 400);
    }
    const member = await findScopedMember(req.user, req.params.id, INVITE_SELECT);
    if (!member) return sendError(res, "Team member not found", 404);

    const result = await resendUserInvite(member);
    return result.ok
      ? sendSuccess(res, result.message)
      : sendError(res, result.message, result.status);
  } catch (err) {
    console.error("resendInternalUserInvite error:", err?.message || err);
    return sendError(res, "Failed to resend invitation", 500);
  }
};

// GET /api/officeAdmin/internal-users/:id
exports.getInternalUserDetail = async (req, res) => {
  try {
    const member = await findScopedMember(
      req.user,
      req.params.id,
      `${MEMBER_DETAIL_FIELDS} adminDelegation`,
      { includeActingAdmin: true },
    );
    if (!member) return sendError(res, "Team member not found", 404);
    return sendSuccess(res, "Team member retrieved", toMemberDetail(member));
  } catch (err) {
    console.error(err);
    return sendError(res, "Failed to retrieve team member", 500);
  }
};

exports.updateInternalUser = async (req, res) => {
  try {
    const member = await findScopedMember(req.user, req.params.id);
    if (!member) return sendError(res, "Team member not found", 404);

    const { email, contactInfo, emailSignature, role, printfection, isLPM } =
      req.body;

    if (email !== undefined) {
      const nextEmail = String(email).toLowerCase().trim();
      if (!nextEmail) return sendError(res, "Email is required", 400);
      if (nextEmail !== member.email) {
        const taken = await User.exists({
          email: nextEmail,
          _id: { $ne: member._id },
        });
        if (taken) return sendError(res, "Email already in use", 409);
        member.email = nextEmail;
      }
    }

    if (role !== undefined) {
      if (!INTERNAL_ROLES.includes(role)) {
        return sendError(res, "Invalid role", 400);
      }
      member.role = role;
    }

    if (contactInfo !== undefined) {
      member.contactInfo = String(contactInfo).trim();
    }
    if (emailSignature !== undefined) {
      member.emailSignature = String(emailSignature).trim();
    }

    if (printfection?.canIssueSwag !== undefined) {
      member.set(
        "printfection.canIssueSwag",
        Boolean(printfection.canIssueSwag),
      );
    }

    // Validate LPM before saving anything (Team Admin / Master Admin only)
    let lpmValue;
    if (isLPM !== undefined) {
      if (!LPM_MANAGER_ROLES.includes(req.user.role)) {
        return sendError(
          res,
          "Only the Team Admin can change Licensed Property Manager status",
          403,
        );
      }
      const lpm = resolveLpmFlag(isLPM, member.role);
      if (lpm.error) return sendError(res, lpm.error, 400);
      lpmValue = lpm.value;
    }

    await member.save();

    if (lpmValue !== undefined) {
      const changed = await setLpmStatus({
        user: member,
        isLPM: lpmValue,
        performer: req.user,
        req,
      });
      if (changed) {
        member.isLPM = lpmValue;
        member.lpmUpdatedAt = new Date();
      }
    }

    return sendSuccess(
      res,
      "Team member updated successfully",
      toMemberDetail(member),
    );
  } catch (err) {
    if (err.name === "ValidationError") return sendError(res, err.message, 400);
    console.error(err);
    return sendError(res, "Failed to update team member", 500);
  }
};

// Activating and Deactivating the user.
exports.toggleUserStatus = (req, res) =>
  toggleUserStatus(req, res, {
    scopeCheck: async (targetUser, performer) => {
      if (!INTERNAL_ROLES.includes(targetUser.role)) return false;
      const scope = await getTeamScope(performer);
      if (!scope) return false;
      return Boolean(await User.exists({ _id: targetUser._id, ...scope }));
    },
  });

// OfficeAdmin can delete internal users they created (Admin: any team user).
// Scope-checked: previously ANY internal user could delete ANY user by id.
exports.deleteInternalUser = async (req, res) => {
  try {
    const target = await User.findById(req.params.id).select("role createdBy");
    if (!target) {
      return sendError(res, "User not found", 404);
    }

    if (target._id.equals(req.user._id)) {
      return sendError(res, "You can't delete your own account", 400);
    }

    const isTeamUser = INTERNAL_ROLES.includes(target.role);
    // Acting Admin → the original Team Admin's members
    const teamAnchorId = await getTeamAnchorId(req.user);
    const isCreator = target.createdBy?.equals(teamAnchorId);
    const allowed = isTeamUser && (req.user.role === "Admin" || isCreator);

    if (!allowed) {
      return sendError(
        res,
        "You can only remove members of your own team",
        403,
      );
    }

    await target.deleteOne();
    return sendSuccess(res, "Internal user deleted successfully");
  } catch (err) {
    console.error(err);
    return sendError(res, "Failed to delete internal user", 500);
  }
};

// OfficeAdmin can update internal user role
exports.updateInternalUserRole = async (req, res) => {
  try {
    const { role } = req.body;
    if (!INTERNAL_ROLES.includes(role)) {
      return sendError(res, "Invalid role", 400);
    }

    const member = await findScopedMember(req.user, req.params.id, "-password");
    if (!member) return sendError(res, "User not found", 404);

    member.role = role;
    await member.save();

    return sendSuccess(res, "Internal user role updated successfully", {
      user: member,
    });
  } catch (err) {
    return sendError(res, "Failed to update internal user role", 500);
  }
};

// ─── Acting Team Admin (Settings → My Team → Promote / Remove admin) ────────
// Only the original Team Admin (not an Acting Admin, not Login As) may change
// it, after re-entering their password. Target = an active InternalTeam member
// of their own team with an accepted invite; one Acting Admin per team.
const ACTING_ADMIN_FIELDS = `${MEMBER_DETAIL_FIELDS} adminDelegation`;

// Login As → id → self → (Acting Admin → 403) → password: see the service
const onlyOriginalTeamAdmin = async (req) =>
  isActingAdmin(req.user)
    ? { status: 403, message: "Only the Team Admin can change admin access" }
    : null;

// The primary Team Admin's team: own id for the primary, teamAdminOf for an
// additional Team Admin (same access; Acting Admins are refused above)
const ownTeam = async (req) => ({ teamAdminId: await getTeamAnchorId(req.user) });

const sendGuardError = (res, guard) =>
  sendError(res, guard.message, guard.status, guard.code && { code: guard.code });

// POST /api/officeAdmin/internal-users/:id/promote-admin  { password }
exports.promoteTeamAdmin = async (req, res) => {
  try {
    const result = await promoteActingAdmin({
      req,
      targetId: req.params.id,
      resolveTeamAdminId: () => ownTeam(req),
      actorCheck: onlyOriginalTeamAdmin,
      fields: ACTING_ADMIN_FIELDS,
    });
    if (result.error) return sendGuardError(res, result.error);

    return sendSuccess(
      res,
      "Team member is now the Acting Admin",
      toMemberDetail(result.user),
    );
  } catch (err) {
    console.error("promoteTeamAdmin error:", err?.name);
    return sendError(res, "Failed to promote team member", 500);
  }
};

// POST /api/officeAdmin/internal-users/:id/demote-admin  { password }
exports.demoteTeamAdmin = async (req, res) => {
  try {
    const result = await demoteActingAdmin({
      req,
      targetId: req.params.id,
      resolveTeamAdminId: () => ownTeam(req),
      actorCheck: onlyOriginalTeamAdmin,
      fields: ACTING_ADMIN_FIELDS,
    });
    if (result.error) return sendGuardError(res, result.error);

    return sendSuccess(
      res,
      "Acting Admin access removed",
      toMemberDetail(result.user),
    );
  } catch (err) {
    console.error("demoteTeamAdmin error:", err?.name);
    return sendError(res, "Failed to remove Acting Admin", 500);
  }
};
