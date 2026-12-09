const express = require("express");
const router = express.Router();

const { protect, authorize } = require("../middleware/authMiddleware");
const {
  createInternalUser,
  getInternalUsers,
  deleteInternalUser,
  updateInternalUserRole,
  toggleUserStatus,
  getInternalUserDetail,
  updateInternalUser,
  resendInternalUserInvite,
  promoteTeamAdmin,
  demoteTeamAdmin,
} = require("../controllers/officeAdmin/officeAdminController");
const { INTERNAL_ROLES, TEAM_MANAGER_ROLES } = require("../constants/roles");
const { createUserLimiter } = require("../middleware/userRateLimiter");

// Promote / remove Acting Admin: password re-auth inside → per-user cap
const adminDelegationLimiter = createUserLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: "Too many admin access changes. Please try again later.",
});

// Allow both Admin and OfficeAdmin
router.use(protect, authorize(...INTERNAL_ROLES));

// Create a new internal user (team member)
router.post("/internal-users", authorize("OfficeAdmin"), createInternalUser);

// Get all internal users
router.get("/team-users", getInternalUsers);

// Single team member (Settings → My Team → details panel)
router.get(
  "/internal-users/:id",
  authorize(...TEAM_MANAGER_ROLES),
  getInternalUserDetail,
);

router.patch(
  "/internal-users/:id",
  authorize(...TEAM_MANAGER_ROLES),
  updateInternalUser,
);

// New link for a team member who hasn't set their password yet
router.post(
  "/internal-users/:id/resend-invite",
  authorize(...TEAM_MANAGER_ROLES),
  resendInternalUserInvite,
);

router.patch(
  "/users/:userId/toggle-status",
  authorize(...TEAM_MANAGER_ROLES),
  toggleUserStatus,
);

// Delete internal user
router.delete(
  "/internal-users/:id",
  authorize(...TEAM_MANAGER_ROLES),
  deleteInternalUser,
);

// Temporary Team Admin cover ("Acting Admin") — original Team Admin only
// (Acting Admin / Login As rejected in the controller)
router.post(
  "/internal-users/:id/promote-admin",
  authorize("OfficeAdmin"),
  adminDelegationLimiter,
  promoteTeamAdmin,
);
router.post(
  "/internal-users/:id/demote-admin",
  authorize("OfficeAdmin"),
  adminDelegationLimiter,
  demoteTeamAdmin,
);

// Update internal user role
router.put(
  "/internal-users/:id/role",
  authorize(...TEAM_MANAGER_ROLES),
  updateInternalUserRole,
);

module.exports = router;
