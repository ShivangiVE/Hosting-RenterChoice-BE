const Audit = require("../../models/Audit");
const Building = require("../../models/Building");
const { buildingLabel } = require("../../services/audit/auditContext");
const { sendSuccess, sendError } = require("../../utils/response");
const {
  LIVE_AUDIT_ENTITY_TYPES,
  isRecordAuditType,
  toObjectIdString,
  canAccessAuditEntity,
} = require("../../services/audit/auditScope");
const { logAuditError } = require("../../services/audit/safeLog");
const { buildChangeSummary } = require("../../services/audit/changeSummary");
const {
  toPerformedBy,
  AUDIT_USER_FIELDS,
} = require("../../services/audit/displayName");

const PAGE_SIZES = [10, 25, 50, 100];
const DEFAULT_LIMIT = 10;

const CONTEXT_FIELD = {
  building: "buildingId",
  portfolio: "portfolioId",
};

const NOT_FOUND = {
  building: "Building not found",
  portfolio: "Portfolio not found",
  work_order: "Work order not found",
  service_agreement: "Service agreement not found",
  inspection_request: "Inspection request not found",
  task: "Task not found",
  todo: "Todo not found",
  company: "Company not found",
};

const parseDate = (value) => {
  if (value === undefined || value === "") return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
};

// GET /api/audits?entityType=<type>&entityId=<id>&page&limit&startDate&endDate
//   building / portfolio → every row on that building / portfolio (context)
//   record types         → that record's own rows ({ entityType, entityId })
exports.getAudits = async (req, res) => {
  try {
    const { entityType, page, limit, startDate, endDate } = req.query;

    if (!LIVE_AUDIT_ENTITY_TYPES.includes(entityType)) {
      return sendError(
        res,
        `entityType must be one of: ${LIVE_AUDIT_ENTITY_TYPES.join(", ")}`,
        400,
      );
    }

    const entityId = toObjectIdString(req.query.entityId);
    if (!entityId) return sendError(res, "Invalid entityId", 400);

    let pageNum = 1;
    if (page !== undefined && page !== "") {
      pageNum = Number(page);
      if (!Number.isInteger(pageNum) || pageNum < 1) {
        return sendError(res, "page must be a positive integer", 400);
      }
    }

    let limitNum = DEFAULT_LIMIT;
    if (limit !== undefined && limit !== "") {
      limitNum = Number(limit);
      if (!PAGE_SIZES.includes(limitNum)) {
        return sendError(res, "limit must be one of 10, 25, 50, 100", 400);
      }
    }

    const from = parseDate(startDate);
    const to = parseDate(endDate);
    if (from === null || to === null) {
      return sendError(res, "Invalid startDate or endDate", 400);
    }

    // Outside the caller's scope → 404 (don't reveal it exists)
    const allowed = await canAccessAuditEntity(req.user, entityType, entityId);
    if (!allowed) return sendError(res, NOT_FOUND[entityType], 404);

    const filter = isRecordAuditType(entityType)
      ? { entityType, entityId }
      : { [CONTEXT_FIELD[entityType]]: entityId };
    if (from || to) {
      filter.timestamp = {};
      if (from) filter.timestamp.$gte = from;
      if (to) filter.timestamp.$lte = to;
    }

    const [rows, total] = await Promise.all([
      Audit.find(filter)
        .select(
          "timestamp action actionDetails entityType entityId performedBy performedByType changes buildingId",
        )
        .populate("performedBy", AUDIT_USER_FIELDS)
        .sort({ timestamp: -1 })
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum)
        .lean(),
      Audit.countDocuments(filter),
    ]);

    // Raw `changes` are read only to build `summary` — never returned
    const summaries = await Promise.all(
      rows.map((a) =>
        buildChangeSummary(a.changes, { entityType: a.entityType }),
      ),
    );

    // One batched Building lookup per page for the building label
    const pageBuildingIds = [
      ...new Set(rows.map((a) => a.buildingId).filter(Boolean).map(String)),
    ];
    const labelById = new Map();
    if (pageBuildingIds.length) {
      const buildings = await Building.find({ _id: { $in: pageBuildingIds } })
        .select("buildingAbbreviation formData.address")
        .lean();
      buildings.forEach((b) => labelById.set(String(b._id), buildingLabel(b)));
    }

    const audits = rows.map((a, i) => ({
      _id: a._id,
      timestamp: a.timestamp,
      action: a.action,
      actionDetails: a.actionDetails,
      summary: summaries[i],
      entityType: a.entityType,
      entityId: a.entityId,
      building: a.buildingId
        ? { _id: a.buildingId, label: labelById.get(String(a.buildingId)) || null }
        : null,
      performedBy: a.performedBy
        ? toPerformedBy(a.performedBy._id, a.performedBy)
        : null,
      performedByType: a.performedByType || "user",
    }));

    return sendSuccess(res, "Audits fetched successfully", {
      audits,
      pagination: {
        currentPage: pageNum,
        totalPages: Math.ceil(total / limitNum),
        totalItems: total,
        itemsPerPage: limitNum,
      },
    });
  } catch (err) {
    logAuditError("getAudits failed", err);
    return sendError(res, "Failed to fetch audits", 500);
  }
};
