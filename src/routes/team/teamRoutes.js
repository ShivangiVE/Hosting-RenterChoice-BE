const express = require("express");
const router = express.Router();
const { protect, authorize } = require("../../middleware/authMiddleware");
const {
  createTeam,
  getBrokerages,
  getMyBrokerage,
  resendTeamAdminInvite,
  getBrokerageStructure,
  getMyBrokerageStructure,
  getTeamForEdit,
  updateTeam,
  setTeamStatus,
  promoteTeamActingAdmin,
  removeTeamActingAdmin,
} = require("../../controllers/team/teamController");
const { createUserLimiter } = require("../../middleware/userRateLimiter");

const adminDelegationLimiter = createUserLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: "Too many admin access changes. Please try again later.",
});

router.use(protect);

// Master Admin only — brokerage dropdown
router.get("/brokerages", authorize("Admin"), getBrokerages);

// Master Admin only — Office Locations: brokerage → expansions → members
router.get(
  "/brokerages/:id/structure",
  authorize("Admin"),
  getBrokerageStructure,
);

// Brokerage Admin only — the brokerage their new teams go under
router.get("/my-brokerage", authorize("BrokerageAdmin"), getMyBrokerage);

router.get(
  "/my-brokerage/structure",
  authorize("BrokerageAdmin"),
  getMyBrokerageStructure,
);

// Both roles — the controller decides what each role may create
router.post("/", authorize("Admin", "BrokerageAdmin"), createTeam);
router.post(
  "/:id/resend-invite",
  authorize("Admin", "BrokerageAdmin"),
  resendTeamAdminInvite,
);

router.patch(
  "/:id/status",
  authorize("Admin", "BrokerageAdmin"),
  setTeamStatus,
);

// Acting Team Admin — the controller limits Brokerage Admin to its own teams
router.post(
  "/:id/acting-admin",
  authorize("Admin", "BrokerageAdmin"),
  adminDelegationLimiter,
  promoteTeamActingAdmin,
);
router.post(
  "/:id/acting-admin/remove",
  authorize("Admin", "BrokerageAdmin"),
  adminDelegationLimiter,
  removeTeamActingAdmin,
);

router.get("/:id", authorize("Admin", "BrokerageAdmin"), getTeamForEdit);
router.patch("/:id", authorize("Admin", "BrokerageAdmin"), updateTeam);

module.exports = router;
