const mongoose = require("mongoose");
const {
  EMAIL_TEMPLATE_NAMES,
} = require("../services/email/templateRegistry");

const EMAIL_JOB_STATUSES = ["queued", "sending", "sent", "failed"];

// Finished jobs (sent / failed) are removed this long after completedAt
const EMAIL_JOB_RETENTION_DAYS = 30;

const emailJobSchema = new mongoose.Schema(
  {
    // One address, or a comma-separated list for multi-recipient templates
    to: { type: String, required: true, trim: true, lowercase: true },

    template: { type: String, required: true, enum: EMAIL_TEMPLATE_NAMES },

    // encryptField(JSON.stringify(data)) — may hold links/codes, so it is
    // encrypted at rest and $unset as soon as the job is sent or failed
    dataEncrypted: { type: String, select: false, default: null },

    status: {
      type: String,
      enum: EMAIL_JOB_STATUSES,
      default: "queued",
    },
    attempts: { type: Number, default: 0, min: 0 },
    nextAttemptAt: { type: Date, default: Date.now },
    lockedAt: { type: Date, default: null },

    // Truncated, with addresses masked and links removed
    lastError: { type: String, default: "", maxlength: 500 },

    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },
    // e.g. a ForceResetRun id (generic: no ref until that model exists)
    relatedRun: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
      index: true,
    },

    completedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

// Claim query: { status: "queued", nextAttemptAt: { $lte: now } }
emailJobSchema.index({ status: 1, nextAttemptAt: 1 });

// TTL: only documents with a Date completedAt expire (null = kept)
emailJobSchema.index(
  { completedAt: 1 },
  { expireAfterSeconds: EMAIL_JOB_RETENTION_DAYS * 24 * 60 * 60 },
);

module.exports = mongoose.model("EmailJob", emailJobSchema);
module.exports.EMAIL_JOB_STATUSES = EMAIL_JOB_STATUSES;
module.exports.EMAIL_JOB_RETENTION_DAYS = EMAIL_JOB_RETENTION_DAYS;
