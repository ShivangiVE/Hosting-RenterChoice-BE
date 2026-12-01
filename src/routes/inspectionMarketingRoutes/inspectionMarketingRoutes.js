const express = require("express");
const router = express.Router();
const { protect, authorize } = require("../../middleware/authMiddleware");
const {
  createInspectionForm,
  createMarketingForm,
  getAllInspections,
  getInspectionDetails,
  updateInspection,
  deleteInspection,
  getAllMarketing,
  getMarketingDetails,
  updateMarketing,
  deleteMarketing,
} = require("../../controllers/inspectionMarketing/inspectionMarketingController");
const {
  TEAM_ROLES,
  INTERNAL_ROLES: ALL_INTERNAL_ROLES,
} = require("../../constants/roles");

// Internal roles allowed
const INTERNAL_ROLES = ["Admin", "OfficeAdmin", ...TEAM_ROLES];

// Reads: every internal role, brokerage staff included (never Vendor/Owner/Tenant)
const canRead = authorize(...ALL_INTERNAL_ROLES);

// ========================= Inspections =========================
router.post(
  "/inspection",
  protect,
  authorize(...INTERNAL_ROLES),
  createInspectionForm,
);

router.get("/inspections", protect, canRead, getAllInspections);
router.get("/inspection/:id", protect, canRead, getInspectionDetails);

router.put(
  "/inspection/:id",
  protect,
  authorize(...INTERNAL_ROLES),
  updateInspection,
);

router.delete(
  "/inspection/:id",
  protect,
  authorize(...INTERNAL_ROLES),
  deleteInspection,
);

// ========================= Marketing =========================
router.post(
  "/marketing",
  protect,
  authorize(...INTERNAL_ROLES),
  createMarketingForm,
);

router.get("/marketings", protect, canRead, getAllMarketing);
router.get("/marketing/:id", protect, canRead, getMarketingDetails);

router.put(
  "/marketing/:id",
  protect,
  authorize(...INTERNAL_ROLES),
  updateMarketing,
);

router.delete(
  "/marketing/:id",
  protect,
  authorize(...INTERNAL_ROLES),
  deleteMarketing,
);

module.exports = router;
