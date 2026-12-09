const { sendSuccess, sendError } = require("../../utils/response");
const {
  listEligibleWorkOrders,
  createStaffBill,
  updateStaffBill,
  listCompanyBills,
} = require("../../services/staffBillService");

// GET /api/accounts/bills/eligible-work-orders?company=<id>
// Work orders and open service agreements of this company the caller may bill
exports.getEligibleBillWorkOrders = async (req, res) => {
  try {
    const result = await listEligibleWorkOrders(req.user, req.query.company);
    if (result.error) {
      return sendError(res, result.error.message, result.error.status);
    }
    return sendSuccess(res, "Eligible work orders fetched", {
      workOrders: result.workOrders,
      serviceAgreements: result.serviceAgreements,
    });
  } catch (err) {
    console.error("Eligible bill work orders failed:", err.name);
    return sendError(res, "Failed to load work orders", 500);
  }
};

// POST /api/accounts/bills (multipart: fields + 0–5 "files")
// Staff-created bill for a company's work order (closes it) or service
// agreement (stays open)
exports.createBill = async (req, res) => {
  try {
    const result = await createStaffBill({
      user: req.user,
      body: req.body,
      files: req.files,
      impersonatedBy: req.impersonatedBy,
      ip: req.ip,
      userAgent: req.get("User-Agent"),
    });
    if (result.error) {
      return sendError(res, result.error.message, result.error.status);
    }
    return sendSuccess(res, "Bill created successfully", { bill: result.bill }, 201);
  } catch (err) {
    console.error("Create bill failed:", err.name);
    return sendError(res, "Failed to create bill", 500);
  }
};

// PATCH /api/accounts/bills/:id (multipart: fields + 0–5 new "files",
// removeDocumentIds JSON array). Confirmed staff bills only.
exports.updateBill = async (req, res) => {
  try {
    const result = await updateStaffBill({
      user: req.user,
      billId: req.params.id,
      body: req.body,
      files: req.files,
      impersonatedBy: req.impersonatedBy,
      ip: req.ip,
      userAgent: req.get("User-Agent"),
    });
    if (result.error) {
      return sendError(res, result.error.message, result.error.status);
    }
    return sendSuccess(res, "Bill updated successfully", { bill: result.bill });
  } catch (err) {
    console.error("Update bill failed:", err.name);
    return sendError(res, "Failed to update bill", 500);
  }
};

// GET /api/accounts/bills?company=<id>&page&limit&sortBy&sortOrder
// Company Ledger: the company's staff-created bills
exports.listBills = async (req, res) => {
  try {
    const result = await listCompanyBills(req.user, req.query);
    if (result.error) {
      return sendError(res, result.error.message, result.error.status);
    }
    return sendSuccess(res, "Bills fetched successfully", {
      records: result.records,
      pagination: result.pagination,
    });
  } catch (err) {
    console.error("List bills failed:", err.name);
    return sendError(res, "Failed to load bills", 500);
  }
};
