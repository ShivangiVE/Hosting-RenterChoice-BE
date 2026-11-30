const express = require("express");

const { protect, authorize } = require("../../middleware/authMiddleware");
const { ACCOUNTS_ROLES } = require("../../constants/roles");

const {
  createAccount,
  getAccounts,
  getAccountsDropdown,
  getSubAccounts,
  getAccountById,
  updateAccount,
  previewAccountNumber,
  archiveAccount,
  activateAccount,
} = require("../../controllers/Accounts/coaController");

const router = express.Router();

router.post("/create", protect, authorize("Admin"), createAccount);

router.get(
  "/preview-number",
  protect,
  authorize("Admin"),
  previewAccountNumber,
);

// Reads: Accounts roles only (every current caller is one)
router.get("/", protect, authorize(...ACCOUNTS_ROLES), getAccounts);

router.get(
  "/dropdown",
  protect,
  authorize(...ACCOUNTS_ROLES),
  getAccountsDropdown,
);

router.get("/:id", protect, authorize(...ACCOUNTS_ROLES), getAccountById);

router.get(
  "/:accountId/subaccounts",
  protect,
  authorize(...ACCOUNTS_ROLES),
  getSubAccounts,
);

router.put("/:id", protect, authorize("Admin"), updateAccount);

router.delete("/:id", protect, authorize("Admin"), archiveAccount);

router.patch("/:id/activate", protect, authorize("Admin"), activateAccount);

module.exports = router;
