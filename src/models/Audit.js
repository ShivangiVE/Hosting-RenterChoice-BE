const mongoose = require("mongoose");

// Every entity type the app logs against
const AUDIT_ENTITY_TYPES = [
  "portfolio",
  "building",
  "tenancy",
  "user",
  "team",
  "company",
  "settings",
  "account",
  "force_reset_run",
  "work_order",
  "service_agreement",
  "inspection_request",
  "note",
  "document",
  "task",
  "todo",
  "file",
];

// Every action the app logs
const AUDIT_ACTIONS = [
  // generic
  "created",
  "updated",
  "deleted",
  "viewed",
  "exported",
  "activated",
  "deactivated",
  "reactivated",
  // access
  "impersonated",
  "password_reset_completed",
  "password_changed",
  "force_reset_executed",
  "force_reset_user",
  "reset_link_sent",
  // company payment info (E-Pay)
  "payment_info_updated",
  "payment_info_revealed",
  "payment_info_purged",
  "payment_info_change_requested",
  "payment_info_change_withdrawn",
  "payment_info_change_approved",
  "payment_info_change_rejected",
  "proposed_payment_info_revealed",
  "status_changed",
  "assigned",
  "accepted",
  "declined",
  "completed",
  "closed",
  "reopened",
  "uploaded",
  "file_blocked",
];

const auditSchema = new mongoose.Schema(
  {
    entityType: {
      type: String,
      required: true,
      enum: AUDIT_ENTITY_TYPES,
    },
    entityId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
    },
    action: {
      type: String,
      required: true,
      enum: AUDIT_ACTIONS,
    },
    actionDetails: {
      type: String,
      required: true,
    },
    changes: [
      {
        field: String,
        oldValue: mongoose.Schema.Types.Mixed,
        newValue: mongoose.Schema.Types.Mixed,
      },
    ],
    // null only for automated jobs (performedByType: "system")
    performedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      required: function () {
        return this.performedByType !== "system";
      },
    },
    performedByType: {
      type: String,
      enum: ["user", "system"],
      default: "user",
    },
    ipAddress: String,
    userAgent: String,
    timestamp: {
      type: Date,
      default: Date.now,
    },
    // Context resolved after save (auditService enrichAndEmit) — which
    // building / portfolio this row belongs to at the moment it was written
    buildingId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Building",
      default: null,
    },
    portfolioId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Portfolio",
      default: null,
    },
  },
  {
    timestamps: true,
  },
);

// Index for faster queries
auditSchema.index({ entityType: 1, entityId: 1, timestamp: -1 });
auditSchema.index({ timestamp: -1 });
auditSchema.index({ buildingId: 1, timestamp: -1 });
auditSchema.index({ portfolioId: 1, timestamp: -1 });

const Audit = mongoose.model("Audit", auditSchema);

module.exports = Audit;
module.exports.AUDIT_ENTITY_TYPES = AUDIT_ENTITY_TYPES;
module.exports.AUDIT_ACTIONS = AUDIT_ACTIONS;
