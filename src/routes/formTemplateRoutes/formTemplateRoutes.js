const express = require("express");
const router = express.Router();
const { protect, authorize } = require("../../middleware/authMiddleware");
const { ALLOWED_INTERNAL_ROLES } = require("../../constants/roles");
const {
  createFormTemplate,
  updateFormTemplate,
  listTemplates,
  getActiveTemplateByType,
  deleteTemplate,
  toggleTemplateStatus,
} = require("../../controllers/formTemplate/formTemplateController");

router.use(protect);

// Templates are shared by every team: only the Master Admin changes them
const adminOnly = authorize("Admin");
// Template list: unchanged
const canList = authorize("Admin", "OfficeAdmin", "InspectionClerk");
// The active template is needed by every internal user's forms (read-only)
const canReadActive = authorize(...ALLOWED_INTERNAL_ROLES);

router.post("/", adminOnly, createFormTemplate);
router.put("/:id", adminOnly, updateFormTemplate);
router.get("/getForms", canList, listTemplates);
router.get("/type/:type", canReadActive, getActiveTemplateByType);
router.patch("/:id/status", adminOnly, toggleTemplateStatus);
router.delete("/:id", adminOnly, deleteTemplate);

module.exports = router;
