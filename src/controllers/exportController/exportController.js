const mongoose = require("mongoose");
const { generateExport } = require("../../services/exportService");
const { sendError } = require("../../utils/response");
const Building = require("../../models/Building");
const Portfolio = require("../../models/Portfolio");
const Category = require("../../models/repairCategories");
const {
  TEAM_ROLES,
  WORK_ORDER_ROLES,
  WORK_ORDER_AND_VENDOR_ROLES,
} = require("../../constants/roles");
const { getTaskScope, getTodoScope } = require("../../utils/taskScope");
const {
  getWorkOrderScope,
  getServiceAgreementScope,
  getInspectionScope,
  withScope,
  canAccessLinkedRecord,
} = require("../../utils/repairScope");
const { vendorCanAccessWorkOrder } = require("../../utils/vendorGuards");

const MAX_EXPORT_IDS = 200;
const EXPORT_FORMATS = ["pdf", "excel"];
const TASK_ROLES = ["Admin", "OfficeAdmin", ...TEAM_ROLES];

// Only the building fields exportService prints (+ portfolio for its populate)
const BUILDING_EXPORT_SELECT = "formData.address buildingAbbreviation portfolio";

/**
 * Per-module access: roles = the module's list-page authorize();
 * scope = query filter (null → unscoped, e.g. Admin);
 * canSee = per-record check for modules without a query-level scope.
 */
const EXPORT_MODULES = {
  task: {
    model: () => require("../../models/tasks/Task"),
    roles: TASK_ROLES,
    scope: (req) => getTaskScope(req.user),
  },
  todo: {
    model: () => require("../../models/tasks/Todo"),
    roles: TASK_ROLES,
    scope: (req) => getTodoScope(req.user),
  },
  note: {
    model: () => require("../../models/Notes&Documents/Note"),
    roles: TASK_ROLES,
    canSee: (req, doc) => canAccessLinkedRecord(req, doc),
  },
  workOrder: {
    model: () => require("../../models/WorkOrder"),
    roles: WORK_ORDER_AND_VENDOR_ROLES,
    // Vendors: no query scope; filtered per record below
    scope: (req) =>
      req.user.role === "Vendor" ? null : getWorkOrderScope(req.user),
    canSee: (req, doc) =>
      req.user.role === "Vendor" ? vendorCanAccessWorkOrder(doc, req.user) : true,
  },
  serviceAgreement: {
    model: () => require("../../models/ServiceAgreement"),
    roles: WORK_ORDER_ROLES,
    scope: (req) => getServiceAgreementScope(req.user),
  },
  inspectionRequest: {
    model: () => require("../../models/InspectionRequest"),
    roles: WORK_ORDER_ROLES,
    scope: (req) => getInspectionScope(req.user),
  },
};

/** ids array or "a,b,c" → trimmed, de-duplicated, valid ObjectIds only */
const normalizeIds = (idsInput) => {
  let raw = [];
  if (Array.isArray(idsInput)) raw = idsInput;
  else if (typeof idsInput === "string") raw = idsInput.split(",");

  const ids = raw
    .filter((id) => typeof id === "string" || typeof id === "number")
    .map((id) => String(id).trim())
    .filter((id) => mongoose.isValidObjectId(id));
  return [...new Set(ids)];
};

/**
 * Helper to fetch buildings & portfolios (for resolving tags)
 */
const fetchBuildingsAndPortfolios = async () => {
  const [buildings, portfolios, categories] = await Promise.all([
    Building.find().select("_id name formData"),
    Portfolio.find().select("_id name portfolioAbbreviation formData"),
    Category.find().select("_id name"),
  ]);
  return { buildings, portfolios, categories };
};

exports.exportData = async (req, res) => {
  try {
    // Accept ids from GET ?ids=1,2,3 or POST body
    const idsInput = req.body.ids || req.query.ids;

    // Accept module from GET or POST
    const documentType = req.body.module || req.query.module;

    // Accept format
    const format = req.body.format || req.query.format || "pdf";

    // Preview mode (true = inline view)
    const preview =
      req.body.preview === true ||
      req.body.preview === "true" ||
      req.query.preview === "true";

    // ---- Validate Inputs ----
    if (!documentType) {
      return sendError(res, "module (documentType) is required", 400);
    }

    const moduleConfig = Object.prototype.hasOwnProperty.call(
      EXPORT_MODULES,
      documentType,
    )
      ? EXPORT_MODULES[documentType]
      : null;
    if (!moduleConfig) {
      return sendError(res, "Invalid module", 400);
    }

    if (!moduleConfig.roles.includes(req.user.role)) {
      return sendError(res, "You do not have access to export this module", 403);
    }

    if (!EXPORT_FORMATS.includes(format)) {
      return sendError(res, "format must be 'pdf' or 'excel'", 400);
    }

    const ids = normalizeIds(idsInput);
    if (!ids.length) {
      return sendError(res, "ids array required", 400);
    }
    if (ids.length > MAX_EXPORT_IDS) {
      return sendError(
        res,
        `You can export at most ${MAX_EXPORT_IDS} records at a time`,
        400,
      );
    }

    const Model = moduleConfig.model();

    // ---- POPULATE RULES ----
    const populateMap = {
      task: [
        { path: "category", select: "name" },
        { path: "assignedTo", select: "preferredName email" },
        { path: "createdBy", select: "preferredName email" },
      ],
      todo: [
        { path: "category", select: "name" },
        { path: "assignedTo", select: "preferredName email" },
        { path: "createdBy", select: "preferredName email" },
      ],
      note: [
        { path: "category", select: "name" },
        { path: "createdBy", select: "preferredName email" },
      ],
      workOrder: [
        {
          path: "building",
          select: BUILDING_EXPORT_SELECT,
          populate: {
            path: "portfolio",
            select: "portfolioAbbreviation formData.name",
          },
        },
        // Unit-level rows: "Building · Unit X" (null → building unchanged)
        { path: "unit", select: "unitNumber buildingAbbreviation" },
        { path: "vendor", select: "companyName technicianName email" },
        { path: "dynamicStatus", select: "name description" },
        { path: "createdBy", select: "preferredName email" },
      ],
      serviceAgreement: [
        {
          path: "building",
          select: BUILDING_EXPORT_SELECT,
          populate: {
            path: "portfolio",
            select: "portfolioAbbreviation formData.name",
          },
        },
        // Unit-level rows: "Building · Unit X" (null → building unchanged)
        { path: "unit", select: "unitNumber buildingAbbreviation" },
        { path: "vendor", select: "companyName technicianName email" },
        { path: "category", select: "name" },
        { path: "createdBy", select: "preferredName email" },
      ],
      inspectionRequest: [
        {
          path: "building",
          select: BUILDING_EXPORT_SELECT,
          populate: {
            path: "portfolio",
            select: "portfolioAbbreviation formData.name",
          },
        },
        // Unit-level rows: "Building · Unit X" (null → building unchanged)
        { path: "unit", select: "unitNumber buildingAbbreviation" },
        { path: "assignedTo", select: "preferredName email" },
        { path: "createdBy", select: "preferredName email" },
      ],
    };

    // -------- Query Records (scoped; out-of-scope ids are skipped) --------
    const scope = moduleConfig.scope ? await moduleConfig.scope(req) : null;
    let query = Model.find(withScope({ _id: { $in: ids } }, scope)).sort({
      createdAt: -1,
    });

    if (populateMap[documentType]) {
      populateMap[documentType].forEach((p) => (query = query.populate(p)));
    }

    let items = await query;

    if (moduleConfig.canSee && items.length) {
      const allowed = await Promise.all(
        items.map((doc) => moduleConfig.canSee(req, doc)),
      );
      items = items.filter((_, i) => allowed[i]);
    }

    if (!items || items.length === 0) {
      return sendError(res, "No items found for provided ids", 404);
    }

    // Fetch related data
    const { buildings, portfolios, categories } =
      await fetchBuildingsAndPortfolios();

    // Generate PDF/Excel buffer
    const buffer = await generateExport({
      items,
      documentType,
      format,
      buildings,
      portfolios,
      categories,
    });

    // Final filename
    const ext = format === "pdf" ? "pdf" : "xlsx";
    const fileName = `${documentType}_export_${Date.now()}.${ext}`;

    // Headers
    res.setHeader(
      "Content-Type",
      format === "pdf"
        ? "application/pdf"
        : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );

    res.setHeader(
      "Content-Disposition",
      `${preview ? "inline" : "attachment"}; filename="${fileName}"`
    );

    res.setHeader("X-Filename", fileName);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Length", buffer.length);

    return res.send(buffer);
  } catch (err) {
    console.error("Export error:", err?.message || err);
    return sendError(res, "Failed to export", 500);
  }
};
