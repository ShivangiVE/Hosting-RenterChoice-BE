const mongoose = require("mongoose");
const Document = require("../models/Notes&Documents/Document");
const NoteCategory = require("../models/Notes&Documents/NoteCategory");
const Invoice = require("../models/Accounts/Invoice");
const { getFileType } = require("../utils/fileType");
const { resolveCompanyId } = require("../utils/companyScope");
const {
  workOrderHasStaffBill,
  staffBillConflict,
} = require("../utils/staffBill");

// Invoice id / ownership rejections (callers map statusCode; code below)
const INVOICE_FINALIZE_REJECTED = "INVOICE_FINALIZE_REJECTED";
const finalizeRejected = (statusCode, message) =>
  Object.assign(new Error(message), {
    statusCode,
    code: INVOICE_FINALIZE_REJECTED,
  });
exports.INVOICE_FINALIZE_REJECTED = INVOICE_FINALIZE_REJECTED;

/**
 * vendorId: the vendor the invoice must belong to (the calling vendor).
 * The invoice must also belong to this work order; anything else → 404
 * "Invoice not found" (nothing about other invoices is revealed).
 */
exports.finalizeInvoice = async (workOrder, invoiceId, userId, vendorId) => {
  if (typeof invoiceId !== "string" || !mongoose.isValidObjectId(invoiceId)) {
    throw finalizeRejected(400, "Invalid invoice id");
  }
  const session = await mongoose.startSession();
  const companyId = await resolveCompanyId({
    entity: workOrder,
    vendorId: workOrder.vendor,
  });

  try {
    let document;

    await session.withTransaction(async () => {
      // Staff already billed (and closed) this work order → never overwrite
      if (await workOrderHasStaffBill(workOrder._id, session)) {
        throw staffBillConflict();
      }

      // Same work order AND same vendor, read inside the transaction
      const invoice = await Invoice.findOne({
        _id: invoiceId,
        workOrder: workOrder._id,
        vendor: vendorId,
      }).session(session);
      if (!vendorId || !invoice) throw finalizeRejected(404, "Invoice not found");
      if (invoice.status !== "confirmed") {
        throw new Error(
          "Invoice must be confirmed before completing the work order",
        );
      }

      let invoiceCategory = await NoteCategory.findOne({
        name: "Invoice",
      }).session(session);
      if (!invoiceCategory) {
        invoiceCategory = await NoteCategory.create(
          [{ name: "Invoice", createdBy: userId }],
          { session },
        ).then((docs) => docs[0]);
      }

      const [createdDocument] = await Document.create(
        [
          {
            fileName: invoice.originalFileName,
            originalFileName: invoice.originalFileName,
            description: invoice.confirmedData.comments || "",
            category: invoiceCategory._id,
            fileType: getFileType(invoice.mimeType),
            mimeType: invoice.mimeType,
            fileSize: invoice.fileSize,
            fileUrl: invoice.fileUrl,
            workOrder: workOrder._id,
            company: companyId || undefined,
            uploadedBy: userId,
          },
        ],
        { session },
      );
      document = createdDocument;

      invoice.document = document._id;
      await invoice.save({ session });

      workOrder.invoice = invoice._id;
      workOrder.invoiceStatus = "confirmed";
      workOrder.invoiceUploaded = true;
      workOrder.invoicePending = false;
      await workOrder.save({ session });
    });

    return document;
  } finally {
    await session.endSession();
  }
};
