const mongoose = require("mongoose");

const { ObjectId } = mongoose.Schema.Types;

const FORCE_RESET_RUN_STATUSES = ["running", "completed", "failed"];

// One Master Admin "force password reset" run (utils/forceReset/runService)
const forceResetRunSchema = new mongoose.Schema(
  {
    initiatedBy: { type: ObjectId, ref: "User", required: true },
    // Admin (Master Admin) | BrokerageAdmin | OfficeAdmin
    initiatorRole: { type: String, default: null },

    // Filters as requested ([] roles = every role except Master Admin)
    scope: {
      roles: { type: [String], default: [] },
      brokerageId: { type: ObjectId, ref: "Team", default: null },
      teamId: { type: ObjectId, ref: "Team", default: null },
    },

    reason: { type: String, required: true, trim: true, maxlength: 500 },

    status: {
      type: String,
      enum: FORCE_RESET_RUN_STATUSES,
      default: "running",
    },

    counts: {
      matched: { type: Number, default: 0 }, // in scope (incl. skipped)
      flagged: { type: Number, default: 0 }, // mustResetPassword set
      emailsQueued: { type: Number, default: 0 },
      skipped: { type: Number, default: 0 }, // no usable password yet (pending invite)
    },

    startedAt: { type: Date, required: true },
    completedAt: { type: Date, default: null },
    // Scrubbed (no addresses / links), truncated
    error: { type: String, default: "", maxlength: 500 },
  },
  { timestamps: true },
);

// { status: 1 }, unique for "running" only → at most one running run at a
// time, enforced by the database (a second create gets E11000 → 409)
forceResetRunSchema.index(
  { status: 1 },
  { unique: true, partialFilterExpression: { status: "running" } },
);
forceResetRunSchema.index({ createdAt: -1 });
// Scoped run lists + the 24h per-brokerage / per-team cooldown
forceResetRunSchema.index({ "scope.brokerageId": 1, createdAt: -1 });
forceResetRunSchema.index({ "scope.teamId": 1, createdAt: -1 });

module.exports = mongoose.model("ForceResetRun", forceResetRunSchema);
module.exports.FORCE_RESET_RUN_STATUSES = FORCE_RESET_RUN_STATUSES;
