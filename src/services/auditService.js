const Audit = require("../models/Audit");
const User = require("../models/User");
const { redactChanges } = require("./audit/redact");
const { resolveAuditContextBatch, toId, buildingLabel: labelForBuilding } = require("./audit/auditContext");
const Building = require("../models/Building");
const { logAuditError } = require("./audit/safeLog");
const { buildChangeSummary } = require("./audit/changeSummary");
const { toPerformedBy, AUDIT_USER_FIELDS } = require("./audit/displayName");
const { isRecordAuditType } = require("./audit/auditScope");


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
    // Optional context hints the caller already had in memory (no query).
    // Existing callers pass none → null, exactly the schema default.
    buildingId: toId(entry.buildingId),
    portfolioId: toId(entry.portfolioId),
  };
};

// logMany: above this many entries a single summary row is written instead
const LOG_MANY_LIMIT = 500;

// Detached (never awaited by callers): resolve building/portfolio context for
// saved rows, store only what is missing (or a unit hint normalised to its
// parent building), then push "audit:new" to the matching rooms.
// Runs on the next tick so awaited callers keep their current timing.
// One batched context pass + one user lookup, however many rows.
const enrichAndEmitMany = (audits) => {
  if (!audits?.length) return;

  setImmediate(async () => {
    try {
      const contexts = await resolveAuditContextBatch(
        audits.map((a) => ({
          entityType: a.entityType,
          entityId: a.entityId,
          buildingId: a.buildingId,
          portfolioId: a.portfolioId,
        })),
      );

      const updates = [];
      const resolved = audits.map((audit, i) => {
        const ctx = contexts[i] || {};
        const $set = {};
        for (const key of ["buildingId", "portfolioId"]) {
          if (ctx[key] && String(ctx[key]) !== String(audit[key] || "")) {
            $set[key] = ctx[key];
          }
        }
        if (Object.keys($set).length) {
          updates.push({ updateOne: { filter: { _id: audit._id }, update: { $set } } });
        }
        return {
          audit,
          buildingId: ctx.buildingId || audit.buildingId || null,
          buildingLabel: ctx.buildingLabel || null,
          portfolioId: ctx.portfolioId || audit.portfolioId || null,
        };
      });

      if (updates.length) {
        await Audit.bulkWrite(updates, { ordered: false });
      }

      // Building / portfolio rooms as before; record rows (WO / SA / IR /
      // task / todo / company) ALSO go to their own "<type>:<id>" room,
      // even when they have no building / portfolio
      const toEmit = resolved.filter(
        (r) =>
          r.buildingId || r.portfolioId || isRecordAuditType(r.audit.entityType),
      );
      if (!toEmit.length) return;

      let io;
      try {
        io = require("../../socket").getIO();
      } catch {
        return; // socket not initialised (e.g. standalone script)
      }

      // One batched lookup for building labels the context pass didn't have
      try {
        const missing = [
          ...new Set(
            toEmit.filter((r) => r.buildingId && !r.buildingLabel).map((r) => String(r.buildingId)),
          ),
        ];
        if (missing.length) {
          const buildings = await Building.find({ _id: { $in: missing } })
            .select("buildingAbbreviation formData.address")
            .lean();
          const labelById = new Map(buildings.map((b) => [String(b._id), labelForBuilding(b)]));
          toEmit.forEach((r) => {
            if (r.buildingId && !r.buildingLabel) {
              r.buildingLabel = labelById.get(String(r.buildingId)) || null;
            }
          });
        }
      } catch (err) {
        logAuditError("building label lookup failed", err); // emit with label null
      }

      const performerIds = [
        ...new Set(
          toEmit.map((r) => r.audit.performedBy).filter(Boolean).map(String),
        ),
      ];
      const users = performerIds.length
        ? await User.find({ _id: { $in: performerIds } })
            .select(AUDIT_USER_FIELDS)
            .lean()
        : [];
      const userById = new Map(users.map((u) => [String(u._id), u]));

      for (const { audit, buildingId, portfolioId, buildingLabel } of toEmit) {
        try {
          const rooms = [];
          if (buildingId) rooms.push(`building:${buildingId}`);
          if (portfolioId) rooms.push(`portfolio:${portfolioId}`);
          if (isRecordAuditType(audit.entityType) && audit.entityId) {
            rooms.push(`${audit.entityType}:${audit.entityId}`);
          }

          const performedBy = toPerformedBy(
            audit.performedBy,
            userById.get(String(audit.performedBy)),
          );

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
            building: buildingId ? { _id: buildingId, label: buildingLabel || null } : null,
            timestamp: audit.timestamp,
          });
        } catch (err) {
          logAuditError("emit failed", err);
        }
      }
    } catch (err) {
      logAuditError("enrich/emit failed", err);
    }
  });
};

const enrichAndEmit = (audit) => enrichAndEmitMany([audit]);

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

  // Bulk version of logActivity for actions touching many records.
  // One insertMany (invalid rows are skipped, valid ones still written), one
  // detached batched context pass, one "audit:new" emit per row.
  // More than LOG_MANY_LIMIT entries → one summary row, no context, no emit.
  // Callers use it fire-and-forget: AuditService.logMany([...]).catch(() => {})
  static async logMany(entries) {
    try {
      if (!Array.isArray(entries) || !entries.length) return [];
      const timestamp = new Date();

      if (entries.length > LOG_MANY_LIMIT) {
        const first = normalizeEntry(entries[0]);
        const summary = new Audit({
          ...first,
          actionDetails: `Bulk ${first.action}: ${entries.length} ${first.entityType} record(s)`,
          changes: [],
          buildingId: null,
          portfolioId: null,
          timestamp,
        });
        await summary.save();
        return [summary];
      }

      const docs = entries.map((entry) => {
        const normalized = normalizeEntry(entry);
        normalized.changes = redactChanges(normalized.changes);
        return { ...normalized, timestamp };
      });

      const inserted = await Audit.insertMany(docs, { ordered: false });

      try {
        enrichAndEmitMany(inserted);
      } catch (err) {
        logAuditError("enrich/emit schedule failed", err);
      }

      return inserted;
    } catch (error) {
      logAuditError("bulk logging failed", error);
      // Never throw — audit must not affect the main action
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
