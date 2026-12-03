const mongoose = require("mongoose");

// Minimal platform-wide settings store: one document per key.
// Read/write through services/platformSettingService (defaults live there).
const platformSettingSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, trim: true },
    value: { type: mongoose.Schema.Types.Mixed, default: {} },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
  },
  { timestamps: true, minimize: false },
);

module.exports = mongoose.model("PlatformSetting", platformSettingSchema);
