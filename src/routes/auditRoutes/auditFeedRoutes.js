const express = require("express");
const router = express.Router();
const { protect, authorize } = require("../../middleware/authMiddleware");
const { ALLOWED_INTERNAL_ROLES } = require("../../constants/roles");
const { getAudits } = require("../../controllers/auditController/auditFeedController");

// Live audit feed for one building / portfolio (scoped in the controller).
// Same role list as the building detail routes.
router.get("/", protect, authorize(...ALLOWED_INTERNAL_ROLES), getAudits);

module.exports = router;
