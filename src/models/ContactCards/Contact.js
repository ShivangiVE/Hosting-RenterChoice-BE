const mongoose = require("mongoose");

const contactSchema = new mongoose.Schema(
  {
    /* ================= BASIC ================= */

    contactType: {
      type: String,
      enum: ["Owner", "Tenant", "Team", "Subscriber", "Prospect"],
      required: true,
      index: true,
    },

    preferredName: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },

    preferredNameNormalized: {
      type: String,
      index: true,
    },

    legalName: String,

    primaryEmail: {
      type: String,
      lowercase: true,
      trim: true,
      index: true,
    },

    primaryEmailNormalized: {
      type: String,
    },

    alternateEmail: String,

    phones: {
      mobile: String,
      home: String,
      work: String,
      other: String,
    },

    status: {
      type: String,
      enum: ["Active", "Inactive"],
      default: "Active",
      index: true,
    },

    // Login account behind this contact (set for Owner contacts)
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },

    /* ================= TENANT ================= */

    tenantInfo: {
      bankName: String,
      homeBranch: String,

      emergencyContact: {
        name: String,
        phone: String,
      },

      insurance: {
        hasInsurance: Boolean,
        provider: String,
        policy: String,
        pocName: String,
        pocPhone: String,
      },

      notes: String,
    },

    /* ================= OWNER ================= */

    ownerInfo: {
      // "WhatsApp" kept only for existing data (FE shows it as "Text")
      preferredCommunication: {
        type: String,
        enum: ["Email", "Phone", "Text", "WhatsApp"],
      },

      insurance: {
        hasInsurance: Boolean,
        provider: String,
        policy: String,
        pocName: String,
        pocPhone: String,
      },

      additionalUnits: {
        hasUnits: Boolean,
        notes: String,
      },

      notes: String,
    },

    /* ================= TEAM ================= */

    teamInfo: {
      teamAttachedTo: String,
      teamType: String,
      userRole: String,
      permissions: String,
    },

    /* ================= FUTURE ================= */

    subscriberInfo: mongoose.Schema.Types.Mixed,

    prospectInfo: {
      prospectType: {
        type: String,
        enum: ["Owner", "Tenant"],
      },
    },

    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },

    lastUpdatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },

    lastUpdatedAt: {
      type: Date,
    },

    isActive: {
      type: Boolean,
      default: true,
      index: true,
    },
  },
  { timestamps: true },
);

contactSchema.pre("save", function (next) {
  if (this.preferredName) {
    this.preferredNameNormalized = this.preferredName.trim().toLowerCase();
  }

  if (this.primaryEmail) {
    this.primaryEmailNormalized = this.primaryEmail.trim().toLowerCase();
  }

  if (this.isModified("isActive")) {
    this.status = this.isActive ? "Active" : "Inactive";
  } else if (this.isModified("status")) {
    this.isActive = this.status === "Active";
  }

  next();
});

function syncContactStatus(next) {
  const update = this.getUpdate() || {};
  // Mongo accepts a bare update object or a $set — handle both shapes
  const hasSet = Object.prototype.hasOwnProperty.call(update, "$set");
  const target = hasSet ? { ...update.$set } : { ...update };

  if (target.isActive !== undefined) {
    target.status = target.isActive ? "Active" : "Inactive";
  } else if (target.status !== undefined) {
    target.isActive = target.status === "Active";
  }

  this.setUpdate(hasSet ? { ...update, $set: target } : target);
  next();
}

contactSchema.pre("updateMany", syncContactStatus);
contactSchema.pre("updateOne", syncContactStatus);
contactSchema.pre("findOneAndUpdate", syncContactStatus);

// One ACTIVE contact per email. Soft-deleted contacts don't block re-creating.
contactSchema.index(
  { contactType: 1, primaryEmailNormalized: 1 },
  {
    name: "uniq_active_type_primaryEmail",
    unique: true,
    partialFilterExpression: {
      isActive: true,
      primaryEmailNormalized: { $exists: true },
    },
  },
);
// Team scope for the Contacts module (contactCardScope)
contactSchema.index({ createdBy: 1 });
module.exports = mongoose.model("Contact", contactSchema);
