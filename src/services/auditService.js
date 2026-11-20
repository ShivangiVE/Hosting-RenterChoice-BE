const Audit = require("../models/Audit");
const User = require("../models/User");
const { redactChanges } = require("./audit/redact");
const { resolveAuditContext } = require("./audit/auditContext");
const { logAuditError } = require("./audit/safeLog");
const { buildChangeSummary } = require("./audit/changeSummary");


const LEGACY_ACTIONS = {
  IMPERSONATE: "impersonated",
  REACTIVATE: "reactivated",
  UPDATE_PAYMENT_INFO: "payment_info_updated",
  REVEAL_PAYMENT_INFO: "payment_info_revealed",
  PURGE_PAYMENT_INFO: "payment_info_purged",
  REQUEST_PAYMENT_INFO_CHANGE: "payment_info_change_requested",
  WITHDRAW_PAYMENT_INFO_CHANGE: "payment_info_change_withdrawn",
  APPROVE_PAYMENT_INFO_CHANGE: "payment_info_change_approved",
  REJECT_PAYMENT_INFO_CHANGE: "payment_info_change_rejected",
  REVEAL_PROPOSED_PAYMENT_INFO: "proposed_payment_info_revealed",
};

const normalizeEntry = (entry = {}) => {
  const performedBy = entry.performedBy ?? entry.userId ?? null;
  const action = String(entry.action || "");

  return {
    entityType: String(entry.entityType ?? entry.module ?? "").toLowerCase(),
    entityId: entry.entityId,
    action: LEGACY_ACTIONS[action] || action.toLowerCase(),
    actionDetails: entry.actionDetails ?? entry.description ?? "",
    changes: Array.isArray(entry.changes) ? entry.changes : [],
    performedBy,
    // No performer = automated job (e.g. the payment-info purge)
    performedByType: performedBy ? "user" : "system",
    ipAddress: entry.ipAddress || "",
    userAgent: entry.userAgent || "",
  };
};

// Detached (never awaited by callers): resolve building/portfolio context,
// store it on the row, then push "audit:new" to the matching rooms.
// Runs on the next tick so awaited callers keep their current timing.
const enrichAndEmit = (audit) => {
  setImmediate(async () => {
    try {
      const { buildingId, portfolioId } = await resolveAuditContext(
        audit.entityType,
        audit.entityId,
      );
      if (!buildingId && !portfolioId) return;

      await Audit.updateOne(
        { _id: audit._id },
        { $set: { buildingId, portfolioId } },
      );

      let io;
      try {
        io = require("../../socket").getIO();
      } catch {
        return; // socket not initialised (e.g. standalone script)
      }

      const rooms = [];
      if (buildingId) rooms.push(`building:${buildingId}`);
      if (portfolioId) rooms.push(`portfolio:${portfolioId}`);

      let performedBy = null;
      if (audit.performedBy) {
        const user = await User.findById(audit.performedBy)
          .select("preferredName")
          .lean();
        performedBy = {
          _id: audit.performedBy,
          preferredName: user?.preferredName || null,
        };
      }

      // From the redacted changes already saved; never fails the emit
      const summary = await buildChangeSummary(audit.changes, {
        entityType: audit.entityType,
      });

      io.to(rooms).emit("audit:new", {
        _id: audit._id,
        entityType: audit.entityType,
        entityId: audit.entityId,
        action: audit.action,
        actionDetails: audit.actionDetails,
        summary,
        performedBy,
        performedByType: audit.performedByType,
        buildingId,
        portfolioId,
        timestamp: audit.timestamp,
      });
    } catch (err) {
      logAuditError("enrich/emit failed", err);
    }
  });
};

class AuditService {
  static async logActivity(entry) {
    try {
      const normalized = normalizeEntry(entry);
      normalized.changes = redactChanges(normalized.changes);

      const audit = new Audit({
        ...normalized,
        timestamp: new Date(),
      });

      await audit.save();

      try {
        enrichAndEmit(audit);
      } catch (err) {
        logAuditError("enrich/emit schedule failed", err);
      }

      return audit;
    } catch (error) {
      logAuditError("logging failed", error);
      // Don't throw error to avoid breaking main functionality
    }
  }

  static async getAuditTrail({
    entityType,
    entityId,
    page = 1,
    limit = 10,
    startDate,
    endDate,
    action,
  }) {
    try {
      const query = {};

      if (entityType) query.entityType = entityType;
      if (entityId) query.entityId = entityId;
      if (action) query.action = action;

      // Date range filter
      if (startDate || endDate) {
        query.timestamp = {};
        if (startDate) query.timestamp.$gte = new Date(startDate);
        if (endDate) query.timestamp.$lte = new Date(endDate);
      }

      const skip = (page - 1) * limit;

      const [audits, total] = await Promise.all([
        Audit.find(query)
          .populate("performedBy", "preferredName email firstName lastName")
          .sort({ timestamp: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        Audit.countDocuments(query),
      ]);

      return {
        audits,
        pagination: {
          currentPage: page,
          totalPages: Math.ceil(total / limit),
          totalItems: total,
          itemsPerPage: limit,
        },
      };
    } catch (error) {
      throw new Error(`Failed to fetch audit trail: ${error.message}`);
    }
  }
}

module.exports = AuditService;
