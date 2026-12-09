const rateLimit = require("express-rate-limit");
const express = require("express");
const {
  getVendors,
  getOwners,
  getMyPortfolios,
  getSupportContact,
  getMyProfile,
  updateMyProfile,
  addMyPortfolio,
} = require("../../controllers/externlusers/externlusers");
const { protect, authorize } = require("../../middleware/authMiddleware");
const { EXTERNAL_PROFILE_ROLES } = require("../../services/profileService");
// Same internal roles as /api/companies (Admin, OfficeAdmin, ...TEAM_ROLES)
const {
  WORK_ORDER_ROLES,
  ALLOWED_INTERNAL_ROLES,
} = require("../../constants/roles");
const { createUserLimiter } = require("../../middleware/userRateLimiter");
const router = express.Router();

// Get Vendor List
router.get("/vendors", protect, authorize(...WORK_ORDER_ROLES), getVendors);

// Get Owner List (owner picker). Internal roles only; scoped in the handler.
// 120 searches per minute per user: well above debounced (500 ms) typing
const ownerSearchLimiter = createUserLimiter({
  windowMs: 60 * 1000,
  max: 120,
  message: "Too many searches. Please wait a moment and try again.",
});
router.get(
  "/owners",
  protect,
  authorize(...ALLOWED_INTERNAL_ROLES),
  ownerSearchLimiter,
  getOwners,
);

router.get("/my-portfolios", protect, authorize("Owner"), getMyPortfolios);

// Max 10 add-portfolio attempts per owner per 15 min (stops number guessing)
const addPortfolioLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => String(req.user._id), // per account, runs after protect
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    status: false,
    message: "Too many attempts. Please try again in a few minutes.",
  },
});

router.post(
  "/my-portfolios",
  protect,
  authorize("Owner"),
  addPortfolioLimiter,
  addMyPortfolio,
);

router.get("/support-contact", protect, getSupportContact);

// Own profile (external portals only)
router.get(
  "/me/profile",
  protect,
  authorize(...EXTERNAL_PROFILE_ROLES),
  getMyProfile,
);
router.patch(
  "/me/profile",
  protect,
  authorize(...EXTERNAL_PROFILE_ROLES),
  updateMyProfile,
);

module.exports = router;
