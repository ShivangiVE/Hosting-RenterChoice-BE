const mongoose = require("mongoose");

// File fields: required unless this is a staff bill (staff may record a bill without a file)
function fileRequired() {
  return this.source !== "staff";
}

const invoiceSchema = new mongoose.Schema(
  {
    workOrder: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "WorkOrder",
      validate: {
        validator: function (value) {
          return Boolean(value) || Boolean(this.serviceAgreement);
        },
        message:
          "Invoice must belong to either a work order or a service agreement",
      },
    },
    serviceAgreement: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ServiceAgreement",
      index: true,
    },
    vendor: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    // Required for vendor invoices; a staff bill may have no file
    fileUrl: { type: String, required: fileRequired },
    originalFileName: { type: String, required: fileRequired },
    mimeType: { type: String, required: fileRequired },
    fileSize: { type: Number, required: fileRequired },

    document: { type: mongoose.Schema.Types.ObjectId, ref: "Document" },

    status: {
      type: String,
      enum: ["pending_confirmation", "confirmed", "posted", "discarded"],
      default: "pending_confirmation",
    },

    extractedData: {
      invoiceNumber: { type: String, default: null },
      amount: { type: Number, default: null },
      currency: { type: String, default: "CAD" },
      confidence: {
        invoiceNumber: { type: Number, default: 0 },
        amount: { type: Number, default: 0 },
      },
      provider: { type: String, enum: ["local", "textract"] },
    },

    confirmedData: {
      invoiceNumber: { type: String },
      amount: { type: Number },
      comments: { type: String, maxlength: 1000 },
    },

    billNumber: {
      type: String,
      unique: true,
      sparse: true,
    },

    // ── Staff-created bills (Company Ledger → Add Bill) ──────────────────
    // Absent on vendor invoices (treated as "vendor"); never set from a request
    source: { type: String, enum: ["vendor", "staff"] },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    company: { type: mongoose.Schema.Types.ObjectId, ref: "Company" },
    account: { type: mongoose.Schema.Types.ObjectId, ref: "Account" },
    // Invoice number lowercased without spaces: unique per company for staff bills
    invoiceNumberKey: { type: String },
    // Staff bills: every file of the bill (first = the file fields above).
    // Older bills don't have it: their only known file is `document`.
    // No [] default, so vendor invoices (and their responses) stay unchanged;
    // a missing value is read as [].
    documents: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: "Document" }],
      default: undefined,
    },

    confirmedAt: { type: Date },
    postedAt: { type: Date },
    postedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true },
);

invoiceSchema.index({ workOrder: 1 });
invoiceSchema.index({ status: 1 });
invoiceSchema.index({ fileUrl: 1 }); // file access: stored URL → record
// One staff bill per invoice number per company (staff bills only)
invoiceSchema.index(
  { company: 1, invoiceNumberKey: 1 },
  { unique: true, partialFilterExpression: { source: "staff" } },
);

module.exports = mongoose.model("Invoice", invoiceSchema);
