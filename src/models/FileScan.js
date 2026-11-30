const mongoose = require("mongoose");

// Virus-scan state of one stored file (utils/malwareScan). No row = a file
// stored before scanning existed → allowed.
const fileScanSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true }, // "uploads/…"
  status: {
    type: String,
    enum: ["pending", "clean", "infected", "unsupported", "failed"],
    default: "pending",
    required: true,
  },
  provider: { type: String, required: true },
  detail: { type: String, default: null },
  folder: { type: String },
  size: { type: Number },

  // actorId = the real person on Login As, otherwise the same as uploadedBy
  uploadedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    default: null,
  },
  actorId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },

  uploadedAt: { type: Date, required: true }, // also identifies this upload of the key
  scannedAt: { type: Date, default: null },
  lastCheckedAt: { type: Date, default: null },
  nextCheckAt: { type: Date, default: null }, // next check / follow-up; null = nothing due
  attempts: { type: Number, default: 0 },
  deletedAt: { type: Date, default: null }, // infected file removed from storage
  actionedAt: { type: Date, default: null }, // alerts sent (once, ENFORCE only)
});

fileScanSchema.index({ status: 1, nextCheckAt: 1 });

module.exports = mongoose.model("FileScan", fileScanSchema);
