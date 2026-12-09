const express = require("express");
const { protect, authorize } = require("../../middleware/authMiddleware");
const {
  ACCOUNTS_ROLES,
  BILL_CREATE_ROLES,
} = require("../../constants/roles");
const upload = require("../../middleware/repairUpload");
const { createUserLimiter } = require("../../middleware/userRateLimiter");
const {
  getEligibleBillWorkOrders,
  createBill,
  updateBill,
  listBills,
} = require("../../controllers/Accounts/billController");
const {
  getInternalTeamMoneyOut,
} = require("../../controllers/Accounts/InternalTeam/internalMoneyOutController");
const {
  getInvoiceFileUrl,
} = require("../../controllers/workOrder/invoiceController");
const { PERMISSION_MATRIX, MODULES } = require("../../constants/permissions");

const router = express.Router();

// ========================= Accounts — /me =========================
// Returns the logged-in user's role + what they can do in Accounts.
// Used by the FE AccountsPermissionContext on first load.
router.get("/me", protect, authorize(...ACCOUNTS_ROLES), (req, res) => {
  const modulePerms =
    PERMISSION_MATRIX[req.user.role]?.[MODULES.ACCOUNTS] || [];

  res.json({
    role: req.user.role,
    permissions: {
      canView: modulePerms.includes("view"),
      canEdit: modulePerms.includes("edit"),
      canCreate: modulePerms.includes("create"),
      canExport: modulePerms.includes("edit"), // or its own action if export is distinct
      canManageSettings: false, // Accounts module doesn't cover franchise settings; keep separate if you add that check
    },
  });
});

// Internal Team routes
// ================= Internal Team — Money Out =================
router.get(
  "/internal-team/money-out",
  protect,
  authorize(...ACCOUNTS_ROLES),
  getInternalTeamMoneyOut,
);

// ================= Invoices — File Preview =================
router.get(
  "/invoices/:invoiceId/file-url",
  protect,
  authorize(...ACCOUNTS_ROLES),
  getInvoiceFileUrl,
);

// ================= Bills — staff-created (Company Ledger → Add Bill) =================
// Per user: plenty for normal use, stops scripted bursts
const billCreateLimiter = createUserLimiter({
  windowMs: 60 * 1000,
  max: 20,
  message: "Too many bills created in a short time. Please wait a moment.",
});

router.get(
  "/bills/eligible-work-orders",
  protect,
  authorize(...BILL_CREATE_ROLES),
  getEligibleBillWorkOrders,
);

// Same upload rules as vendor invoices: JPG / PNG / PDF, 10 MB, up to 5 files
router.post(
  "/bills",
  protect,
  authorize(...BILL_CREATE_ROLES),
  billCreateLimiter,
  upload.invoiceUpload.array("files", 5),
  createBill,
);

const billUpdateLimiter = createUserLimiter({
  windowMs: 60 * 1000,
  max: 20,
  message: "Too many bill changes in a short time. Please wait a moment.",
});

// Company Ledger: the company's staff-created bills
router.get("/bills", protect, authorize(...ACCOUNTS_ROLES), listBills);

// Edit a staff bill: same upload rules as create
router.patch(
  "/bills/:id",
  protect,
  authorize(...BILL_CREATE_ROLES),
  billUpdateLimiter,
  upload.invoiceUpload.array("files", 5),
  updateBill,
);

// ========================= Summary =========================
// Phase 2 — add controller import and wire here when ready
// router.get("/summary", protect, authorize(...ACCOUNTS_ROLES), getSummary);

// ========================= Invoices =========================
// Phase 3 — add below
// router.get("/invoices", protect, authorize(...ACCOUNTS_ROLES), getInvoices);
// router.post("/invoices", protect, authorize("Admin", "BrokerageAdmin", "OfficeAdmin"), createInvoice);

// ========================= Payments =========================
// Phase 4 — add below
// router.post("/payments", protect, authorize("Admin", "OfficeAdmin"), createPayment);

// ========================= Export =========================
// Phase 5 — add below
// router.get("/export", protect, authorize("Admin", "BrokerageAdmin"), exportAccounts);

module.exports = router;
