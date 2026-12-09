const mongoose = require("mongoose");
const Invoice = require("../../../models/Accounts/Invoice");
const Category = require("../../../models/repairCategories");
const { sendSuccess, sendError } = require("../../../utils/response");
// Scope + record mapping shared with the Company Ledger (staff bills)
const {
  BUILDING_SELECT,
  buildParentFilter,
  loadBillFiles,
  toBillRecord,
  BILL_RECORD_SELECT,
  COMPANY_POPULATE,
} = require("../../../utils/billRecord");

const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 15;
const MAX_LIMIT = 100;

const ALLOWED_SORT_FIELDS = {
  amount: "confirmedData.amount",
  confirmedAt: "confirmedAt",
};

exports.getInternalTeamMoneyOut = async (req, res) => {
  try {
    const page = Math.max(
      Number.parseInt(req.query.page, 10) || DEFAULT_PAGE,
      1,
    );

    const limit = Math.min(
      Math.max(Number.parseInt(req.query.limit, 10) || DEFAULT_LIMIT, 1),
      MAX_LIMIT,
    );

    const skip = (page - 1) * limit;

    const sortField = ALLOWED_SORT_FIELDS[req.query.sortBy] || "confirmedAt";

    const sortDirection = req.query.sortOrder === "asc" ? 1 : -1;

    // Same filter for the page and the count, so total / pages match the rows
    const filter = {
      status: "confirmed",
      $or: await buildParentFilter(req.user),
    };

    // 1. Fetch invoices and total count
    const [invoices, total] = await Promise.all([
      Invoice.find(filter)
        .select(BILL_RECORD_SELECT)
        .populate(COMPANY_POPULATE)
        .populate({
          path: "workOrder",
          select: "workOrderNumber workOrderType category description building",
          populate: {
            path: "building",
            select: BUILDING_SELECT,
          },
        })
        .populate({
          path: "serviceAgreement",
          select: "serviceAgreementNumber category description building",
          populate: {
            path: "building",
            select: BUILDING_SELECT,
          },
        })
        .sort({
          [sortField]: sortDirection,
          _id: -1,
        })
        .skip(skip)
        .limit(limit)
        .lean(),

      Invoice.countDocuments(filter),
    ]);

    // Parent of each invoice: the WO, else the SA (null if it was deleted)
    const parentOf = (invoice) =>
      invoice.workOrder || invoice.serviceAgreement || null;

    // 2. Collect unique category IDs from fetched work orders / agreements
    const categoryIds = [
      ...new Set(
        invoices
          .map((invoice) => parentOf(invoice)?.category)
          .filter(Boolean)
          .map(String)
          .filter((id) => mongoose.isValidObjectId(id)),
      ),
    ];

    // 3. Fetch all required categories in ONE query (+ the bills' files)
    const [categories, filesById] = await Promise.all([
      Category.find({
        _id: { $in: categoryIds },
      })
        .select("name")
        .lean(),
      loadBillFiles(invoices),
    ]);

    // 4. Create fast lookup map:
    // categoryId -> categoryName
    const categoryMap = new Map(
      categories.map((category) => [category._id.toString(), category.name]),
    );

    // 5. Build frontend-ready records. SA rows fill the same fields:
    //    workOrderId / workOrderNumber / workOrderDescription = the SA's.
    //    Parent deleted → no row.
    const records = invoices
      .map((invoice) => toBillRecord(invoice, { categoryMap, filesById }))
      .filter(Boolean);

    return sendSuccess(
      res,
      "Internal team money-out records fetched successfully",
      {
        records,
        pagination: {
          current: page,
          pages: Math.ceil(total / limit),
          total,
          limit,
        },
      },
    );
  } catch (err) {
    console.error("Get internal team money-out error:", err);

    return sendError(
      res,
      err.message || "Failed to fetch internal team money-out records",
      500,
    );
  }
};
