const mongoose = require("mongoose");
const Invoice = require("../../../models/Accounts/Invoice");
const WorkOrder = require("../../../models/WorkOrder");
const ServiceAgreement = require("../../../models/ServiceAgreement");
const Category = require("../../../models/repairCategories");
const { sendSuccess, sendError } = require("../../../utils/response");
const {
  getWorkOrderScope,
  getServiceAgreementScope,
} = require("../../../utils/repairScope");
const { BROKERAGE_ROLES } = require("../../../constants/roles");
const {
  brokerageParentScopes,
} = require("../../../utils/invoiceBrokerageScope");

const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 15;
const MAX_LIMIT = 100;

const ALLOWED_SORT_FIELDS = {
  amount: "confirmedData.amount",
  confirmedAt: "confirmedAt",
};

const getAddress = (building) => {
  if (!building) return "—";

  return (
    building.formData?.address ||
    building.formData?.fullAddress ||
    building.buildingAbbreviation ||
    "—"
  );
};

const BUILDING_SELECT =
  "buildingAbbreviation formData.address formData.fullAddress";

// `type` of a Service Agreement row (WO rows keep their workOrderType)
const SERVICE_AGREEMENT_TYPE = "Service Agreement";

// Any invoice with a WO or SA parent (no team filter)
const UNSCOPED_PARENT_FILTER = [
  { workOrder: { $ne: null } },
  { serviceAgreement: { $ne: null } },
];

// Scope fallback that matches no document (every doc has an _id)
const MATCH_NOTHING = { _id: null };

/** $or on invoices whose parent WO / SA matches the given filters */
const parentIdsFilter = async (woFilter, saFilter) => {
  const [woIds, saIds] = await Promise.all([
    WorkOrder.find(woFilter).distinct("_id"),
    ServiceAgreement.find(saFilter).distinct("_id"),
  ]);
  return [
    { workOrder: { $in: woIds } },
    { serviceAgreement: { $in: saIds } },
  ];
};

/**
 * Invoice parent filter ($or) for the caller — the same scope
 * canAccessInvoice applies (parent WO / SA in scope; Admin unscoped).
 */
const buildParentFilter = async (user) => {
  // BrokerageAdmin / BrokerageAccounts / BrokerageUser → their own brokerage
  // only; unresolvable brokerage (null) → nothing
  if (BROKERAGE_ROLES.includes(user.role)) {
    const scopes = await brokerageParentScopes(user);
    return parentIdsFilter(
      scopes?.wo ?? MATCH_NOTHING,
      scopes?.sa ?? MATCH_NOTHING,
    );
  }

  // Only Admin is unscoped (resolveTeamUserIds → null for Admin only)
  if (user.role === "Admin") return UNSCOPED_PARENT_FILTER;

  const [woScope, saScope] = await Promise.all([
    getWorkOrderScope(user),
    getServiceAgreementScope(user),
  ]);

  // A null scope for anyone else must never mean "everything"
  return parentIdsFilter(woScope ?? MATCH_NOTHING, saScope ?? MATCH_NOTHING);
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
        .select(
          [
            "workOrder",
            "serviceAgreement",
            "confirmedData",
            "confirmedAt",
            "fileUrl",
            "originalFileName",
            "mimeType",
            "billNumber",
            "extractedData.currency",
          ].join(" "),
        )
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

    // 3. Fetch all required categories in ONE query
    const categories = await Category.find({
      _id: { $in: categoryIds },
    })
      .select("name")
      .lean();

    // 4. Create fast lookup map:
    // categoryId -> categoryName
    const categoryMap = new Map(
      categories.map((category) => [category._id.toString(), category.name]),
    );

    // 5. Build frontend-ready records. SA rows fill the same fields:
    //    workOrderId / workOrderNumber / workOrderDescription = the SA's.
    const records = invoices
      .map((invoice) => {
        const parent = parentOf(invoice);
        if (!parent) return null; // parent WO / SA deleted
        const isWorkOrder = Boolean(invoice.workOrder);

        return {
          _id: invoice._id,
          workOrderId: parent._id,
          workOrderNumber:
            (isWorkOrder
              ? parent.workOrderNumber
              : parent.serviceAgreementNumber) || "—",
          type: isWorkOrder
            ? parent.workOrderType || "—"
            : SERVICE_AGREEMENT_TYPE,
          workOrderDescription: parent.description || "—",
          address: getAddress(parent.building),
          category:
            categoryMap.get(String(parent.category)) ||
            parent.category ||
            "—",
          comments: invoice.confirmedData?.comments || "",
          amount: invoice.confirmedData?.amount ?? null,
          currency: invoice.extractedData?.currency || "CAD",
          invoiceNumber: invoice.confirmedData?.invoiceNumber || "—",
          confirmedAt: invoice.confirmedAt,
          fileUrl: invoice.fileUrl,
          originalFileName: invoice.originalFileName,
          mimeType: invoice.mimeType,
          billNumber: invoice.billNumber || null,
        };
      })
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
