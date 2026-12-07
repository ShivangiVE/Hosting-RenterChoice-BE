const mongoose = require("mongoose");

const extensionSchema = new mongoose.Schema(
  {
    requestedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },
    requestedDate: { type: Date },
    requestedAt: { type: Date, default: Date.now }, // When the request was made
    reason: {
      type: String,
      trim: true,
      maxlength: 500,
    },
    status: {
      type: String,
      enum: ["pending", "approved", "rejected"],
      default: "pending",
    },
    reviewedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },
    reviewedAt: { type: Date },
    reviewRemarks: {
      type: String,
      trim: true,
      maxlength: 500,
    },
  },
  { _id: false },
);

const vendorResponseSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    response: {
      type: String,
      enum: ["pending", "accepted", "declined", "superseded", "expired"],
      default: "pending",
    },
    respondedAt: Date,
    seenAt: Date,
  },
  { _id: false },
);

// Uploaded file (up to 5 per work order; fileUrl mirrors the first one)
const attachmentSchema = new mongoose.Schema({
  url: { type: String, required: true },
  key: { type: String },
  name: { type: String },
  mimeType: { type: String },
  size: { type: Number },
  uploadedAt: { type: Date },
  uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
});

const workOrderSchema = new mongoose.Schema(
  {
    workOrderNumber: { type: String, required: true, unique: true },
    workOrderType: {
      type: String,
      enum: ["serviceRequest", "securityDeposit", "quoteRequest"],
      required: true,
    },
    category: { type: String, required: true },
    building: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Building",
      required: true,
    },
    // Optional unit inside a multi-unit `building` (building stays the parent)
    unit: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Building",
      default: null,
    },
    description: { type: String, required: true },

    assignmentType: {
      type: String,
      enum: ["unassigned", "direct", "company"],
      default: "direct",
    },

    // Set when assignmentType === "company"
    assignedCompany: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      index: true,
    },

    vendor: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      index: true,
      default: null,
    },

    // keyIssued: { type: Boolean, default: false },
    keyIssued: {
      type: Boolean,
      default: false,
      immutable: true,
    },

    dueDate: { type: Date },

    // Current/Active extension request
    dueDateExtension: extensionSchema,

    // History of all extension requests
    dueDateExtensionHistory: [extensionSchema],

    fileUrl: { type: String },
    attachments: { type: [attachmentSchema], default: [] },
    keyReturn: {
      status: {
        type: String,
        enum: ["not_applicable", "pending", "returned"],
        default: "not_applicable",
      },
      returnedAt: Date,
      returnedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
      },
      consentCapturedAt: Date,
    },

    invoicePending: { type: Boolean, default: false },
    invoiceUploaded: { type: Boolean, default: false },
    accountsInvoiceEscalationSent: { type: Boolean, default: false },

    invoice: { type: mongoose.Schema.Types.ObjectId, ref: "Invoice" },
    invoiceStatus: {
      type: String,
      enum: [
        "not_uploaded",
        "processing",
        "review_required",
        "confirmed",
        "posted",
      ],
      default: "not_uploaded",
    },

    status: {
      type: String,
      enum: ["open", "closed"],
      default: "open",
    },
    dynamicStatus: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "WODynamicStatus",
    },

    vendorResponses: [vendorResponseSchema],

    vendorResponse: {
      type: String,
      enum: ["pending", "accepted", "declined", "expired"],
      default: "pending",
    },

    returnVisitStatusSetAt: { type: Date, default: null },
    returnVisitAlertCount: { type: Number, default: 0 },
    lastReturnVisitAlertFiredAt: { type: Date, default: null },
    returnVisitAlertsSilencedUntil: { type: Date, default: null },
    accountsInvoiceEscalationSent: { type: Boolean, default: false }, // wait — check this one first, see below
    tenantContactConfirmedAt: { type: Date, default: null },

    acceptedAt: { type: Date, default: null },

    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    vendorSeenAt: { type: Date, default: null },
    completeDate: { type: Date },
    declinedDate: { type: Date },
    closingComments: { type: String },
    reopenComments: String,
    reopenedAt: Date,
    reopenedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },

    // Who raised it; owner requests must be approved before going further
    source: {
      type: String,
      enum: ["internal", "owner"],
      default: "internal",
      index: true,
    },
    reviewStatus: {
      type: String,
      enum: [
        "not_required",
        "pending_review",
        "approved",
        "rejected",
        "cancelled",
      ],
      default: "not_required",
      index: true,
    },
    reviewedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    reviewedAt: { type: Date, default: null },
    reviewNotes: { type: String, trim: true, maxlength: 1000 },

    // Owner cancelled their own request
    cancelledAt: { type: Date, default: null },
    cancelledBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    cancelReason: { type: String, trim: true, maxlength: 500 },
  },
  { timestamps: true },
);

workOrderSchema.index({ building: 1, status: 1, createdAt: -1 });
workOrderSchema.index(
  { unit: 1, status: 1, createdAt: -1 },
  { partialFilterExpression: { unit: { $type: "objectId" } } },
);
// Work orders a user created, per building (clerk chats)
workOrderSchema.index({ createdBy: 1, building: 1 });
// File access: stored URL → record (utils/fileAccess)
workOrderSchema.index({ "attachments.url": 1 });
workOrderSchema.index({ fileUrl: 1 }, { sparse: true });

workOrderSchema.pre("save", function (next) {
  if (this.status === "closed" && !this.invoiceUploaded) {
    return next(new Error("Cannot close work order without uploading invoice"));
  }
  if (this.invoiceUploaded === true) {
    this.invoicePending = false;
  }
  next();
});

module.exports = mongoose.model("WorkOrder", workOrderSchema);
