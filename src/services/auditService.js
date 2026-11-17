const Audit = require("../models/Audit");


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

class AuditService {
  static async logActivity(entry) {
    try {
      const audit = new Audit({
        ...normalizeEntry(entry),
        timestamp: new Date(),
      });

      await audit.save();
      return audit;
    } catch (error) {
      console.error("Audit logging failed:", error);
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
