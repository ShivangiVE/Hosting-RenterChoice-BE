const express = require("express");
const router = express.Router();

const { protect, authorize } = require("../../middleware/authMiddleware");
const { FORCE_RESET_SCOPED_ADMIN_ROLES } = require("../../constants/roles");
const { requireScopedForceReset } = require("../../middleware/forceResetAccess");
const {
  createForceResetLimiters,
} = require("../../middleware/forceResetLimiters");
const {
  getScopedForceResetStatus,
  previewScopedForceReset,
  executeScopedForceReset,
  listScopedForceResetRuns,
  getScopedForceResetRun,
  sendScopedUserResetLink,
} = require("../../controllers/security/scopedForceResetController");

// Mounted at /api/security/force-reset (app.js).
// Brokerage Admins / Team Admins, own organisation only, when enabled by the
// Master Admin (PUT /api/admin/force-reset/settings). Not available via Login As.
router.use(protect, authorize(...FORCE_RESET_SCOPED_ADMIN_ROLES));

// Before the gate: tells the FE whether the feature is available (always 200)
router.get("/status", getScopedForceResetStatus);

router.use(requireScopedForceReset);

// Own instances (separate counters from /api/admin); after protect above,
// so they key by the logged-in user
const { forceResetExecuteLimiter, sendResetLinkLimiter } =
  createForceResetLimiters();

router.post("/preview", previewScopedForceReset);
router.post("/execute", forceResetExecuteLimiter, executeScopedForceReset);
router.get("/runs", listScopedForceResetRuns);
router.get("/runs/:id", getScopedForceResetRun);
router.post(
  "/users/:id/send-reset-link",
  sendResetLinkLimiter,
  sendScopedUserResetLink,
);

module.exports = router;
