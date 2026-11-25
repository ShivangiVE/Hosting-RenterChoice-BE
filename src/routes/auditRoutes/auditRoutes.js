const express = require("express");
const router = express.Router();
const { protect, authorize } = require("../../middleware/authMiddleware");
const { getAuditSummary, getBuildingAudit, getPortfolioAudit } = require("../../controllers/auditController/auditController");
// Master Admin only: no FE page uses these — the Building / Portfolio
// Audit tabs use the team-scoped live feed (GET /api/audits) instead
router.get("/summary", protect, authorize("Admin"), getAuditSummary);

// Specific building audit
router.get('/building/:buildingId', protect, authorize("Admin"), getBuildingAudit);

// Specific portfolio audit
router.get('/portfolio/:portfolioId',protect, authorize("Admin"), getPortfolioAudit);


module.exports = router;
