const mongoose = require("mongoose");
const Invoice = require("../../models/Accounts/Invoice");
const WorkOrder = require("../../models/WorkOrder");
const ServiceAgreement = require("../../models/ServiceAgreement");
const { extractInvoiceData } = require("../../services/invoiceExtraction");
const {
  finalizeInvoice,
  INVOICE_FINALIZE_REJECTED,
} = require("../../services/invoiceFinalizeService");
const {
  uploadFile,
  deleteFile,
  getFileViewUrl,
} = require("../../utils/storageService");
const { sendError, sendSuccess } = require("../../utils/response");
const { withVendorAttachmentAccess } = require("../../utils/vendorGuards");
const {
  toKey: toFileKey,
  signFileUrl,
  canAccessInvoice,
  logAccessDecision,
} = require("../../utils/fileAccess");
const { isEnforced } = require("../../config/featureFlags");
const { scanGate, sendScanBlock } = require("../../utils/malwareScan");
const { completeWorkOrder } = require("../../domain/workOrderState");
const {
  resolveReminders,
} = require("../../services/notificationReminderService");
const {
  resolveNotificationsForEntity,
} = require("../../services/notificationService");
const {
  notifyInternalUsers,
} = require("../../services/internalNotificationService");
const {
  assignBillNumberIfMissing,
} = require("../../utils/generateAccountNumber");
const NoteCategory = require("../../models/Notes&Documents/NoteCategory");
const Document = require("../../models/Notes&Documents/Document");
const { getFileType } = require("../../utils/fileType");
const {
  verifyInvoiceFileSignature,
} = require("../../utils/fileSignatureValidator");
const fs = require("fs/promises");
const { resolveCompanyId } = require("../../utils/companyScope");
const AuditService = require("../../services/auditService");
const {
  workOrderHasStaffBill,
  STAFF_BILL_CONFLICT_MESSAGE,
  STAFF_BILL_EXISTS,
} = require("../../utils/staffBill");

const SA_INVOICE_ALREADY_UPLOADED =
  "This invoice has already been uploaded";

// Removes the multer temp file; a missing file is fine, other errors are only logged
const discardTempFile = async (file) => {
  if (!file?.path) return;
  await fs.unlink(file.path).catch((err) => {
    if (err.code !== "ENOENT") {
      console.error("Invoice temp file cleanup failed:", err.code || err.message);
    }
  });
};

exports.createInvoiceDraft = async (req, res) => {
  let fileUrl;
  try {
    const { id } = req.params;
    if (!req.file) return sendError(res, "Invoice file is required", 400);

    const workOrder = await WorkOrder.findById(id);
    if (!workOrder) {
      await discardTempFile(req.file);
      return sendError(res, "Work order not found", 404);
    }

    if (
      req.user.role === "Vendor" &&
      workOrder.vendor?.toString() !== req.user._id.toString()
    ) {
      await discardTempFile(req.file);
      return sendError(res, "Not authorized", 403);
    }

    if (workOrder.invoiceUploaded) {
      await discardTempFile(req.file);
      return sendError(
        res,
        "An invoice has already been uploaded for this work order",
        409,
      );
    }

    try {
      await verifyInvoiceFileSignature(req.file.path);
    } catch (sigErr) {
      await fs.unlink(req.file.path).catch(() => {});
      return sendError(res, sigErr.message, sigErr.statusCode || 400);
    }

    // Extract from the multer temp file BEFORE uploadFile (S3 mode deletes it)
    const extracted = await extractInvoiceData({
      filePath: req.file.path,
      mimeType: req.file.mimetype,
    });

    fileUrl = await uploadFile(req.file, "uploads/Repair/invoices", {
      uploadedBy: req.user._id,
      actorId: req.impersonatedBy || req.user._id,
    });

    const invoice = await Invoice.create({
      workOrder: id,
      vendor: workOrder.vendor,
      fileUrl,
      originalFileName: req.file.originalname,
      mimeType: req.file.mimetype,
      fileSize: req.file.size,
      status: "pending_confirmation",
      extractedData: extracted,
    });

    workOrder.invoiceStatus = "review_required";
    // A staff bill may have closed it since the check above
    workOrder.$where = { invoiceUploaded: { $ne: true } };
    try {
      await workOrder.save();
    } catch (saveErr) {
      if (saveErr.name !== "DocumentNotFoundError") throw saveErr;
      await Invoice.updateOne(
        { _id: invoice._id },
        { $set: { status: "discarded" } },
      );
      return sendError(
        res,
        "An invoice has already been uploaded for this work order",
        409,
      );
    }

    return sendSuccess(res, "Invoice processed", {
      invoiceId: invoice._id,
      workOrderNumber: workOrder.workOrderNumber,
      extracted,
    });
  } catch (err) {
    if (fileUrl) {
      await deleteFile(fileUrl).catch(() => {});
    }
    // Multer temp file (extraction / upload failed before uploadFile removed it)
    await discardTempFile(req.file);
    return sendError(res, err.message || "Invoice extraction failed", 500);
  }
};

exports.createServiceAgreementInvoiceDraft = async (req, res) => {
  let fileUrl;
  try {
    const { id } = req.params;
    if (!req.file) return sendError(res, "Invoice file is required", 400);
    if (!mongoose.isValidObjectId(id)) {
      await discardTempFile(req.file);
      return sendError(res, "Invalid service agreement id", 400);
    }

    const serviceAgreement = await ServiceAgreement.findById(id);
    if (!serviceAgreement) {
      await discardTempFile(req.file);
      return sendError(res, "Service agreement not found", 404);
    }

    if (
      req.user.role === "Vendor" &&
      serviceAgreement.vendor?.toString() !== req.user._id.toString()
    ) {
      await discardTempFile(req.file);
      return sendError(res, "Not authorized", 403);
    }

    if (serviceAgreement.vendorResponse !== "accepted") {
      await discardTempFile(req.file);
      return sendError(
        res,
        "You must accept this service agreement before uploading invoices",
        403,
      );
    }

    try {
      await verifyInvoiceFileSignature(req.file.path);
    } catch (sigErr) {
      await fs.unlink(req.file.path).catch(() => {});
      return sendError(res, sigErr.message, sigErr.statusCode || 400);
    }

    // Extract from the multer temp file BEFORE uploadFile (S3 mode deletes it)
    const extracted = await extractInvoiceData({
      filePath: req.file.path,
      mimeType: req.file.mimetype,
    });

    fileUrl = await uploadFile(req.file, "uploads/Repair/invoices", {
      uploadedBy: req.user._id,
      actorId: req.impersonatedBy || req.user._id,
    });

    const invoice = await Invoice.create({
      serviceAgreement: id,
      vendor: serviceAgreement.vendor,
      fileUrl,
      originalFileName: req.file.originalname,
      mimeType: req.file.mimetype,
      fileSize: req.file.size,
      status: "pending_confirmation",
      extractedData: extracted,
    });

    return sendSuccess(res, "Invoice processed", {
      invoiceId: invoice._id,
      serviceAgreementNumber: serviceAgreement.serviceAgreementNumber,
      extracted,
    });
  } catch (err) {
    if (fileUrl) {
      await deleteFile(fileUrl).catch(() => {});
    }
    // Multer temp file (extraction / upload failed before uploadFile removed it)
    await discardTempFile(req.file);
    console.error("SA invoice draft failed:", err.name);
    return sendError(res, "Invoice extraction failed", 500);
  }
};

exports.confirmInvoice = async (req, res) => {
  try {
    const { invoiceId } = req.params;
    const { invoiceNumber, amount, comments } = req.body;

    if (!invoiceNumber?.trim())
      return sendError(res, "Invoice number is required", 400);
    if (amount === undefined || isNaN(amount))
      return sendError(res, "A valid amount is required", 400);

    const invoice = await Invoice.findById(invoiceId);
    if (!invoice) return sendError(res, "Invoice not found", 404);

    if (["confirmed", "posted"].includes(invoice.status)) {
      return sendError(res, "This invoice has already been confirmed", 400);
    }

    if (
      req.user.role === "Vendor" &&
      invoice.vendor?.toString() !== req.user._id.toString()
    ) {
      return sendError(res, "Not authorized", 403);
    }

    // Staff already created the bill for this work order
    const parentWorkOrder = invoice.workOrder
      ? await WorkOrder.findById(invoice.workOrder).select("invoice").lean()
      : null;
    if (parentWorkOrder && (await workOrderHasStaffBill(invoice.workOrder))) {
      return sendError(res, STAFF_BILL_CONFLICT_MESSAGE, 409);
    }

    invoice.confirmedData = {
      invoiceNumber: invoiceNumber.trim(),
      amount: parseFloat(amount),
      comments: comments?.trim() || "",
    };
    invoice.status = "confirmed";
    invoice.confirmedAt = new Date();
    await invoice.validate();

    // Link it only if the work order's invoice is unchanged since the read
    // (a staff bill created meanwhile wins)
    if (parentWorkOrder) {
      const linked = await WorkOrder.findOneAndUpdate(
        { _id: invoice.workOrder, invoice: parentWorkOrder.invoice ?? null },
        { invoiceStatus: "confirmed", invoice: invoice._id },
      );
      if (!linked) {
        return sendError(res, STAFF_BILL_CONFLICT_MESSAGE, 409);
      }
    }
    await invoice.save();

    return sendSuccess(res, "Invoice confirmed", { invoice });
  } catch (err) {
    return sendError(res, err.message || "Failed to confirm invoice", 500);
  }
};

exports.finalizeInvoiceLater = async (req, res) => {
  try {
    const { id } = req.params;
    const { invoiceId } = req.body;

    const workOrder = await WorkOrder.findById(id)
      .populate("dynamicStatus", "name")
      .populate("building");
    if (!workOrder) return sendError(res, "Work order not found", 404);

    if (
      req.user.role === "Vendor" &&
      workOrder.vendor?.toString() !== req.user._id.toString()
    ) {
      return sendError(res, "Not authorized", 403);
    }

    if (workOrder.dynamicStatus?.name !== "Completed") {
      return sendError(
        res,
        "Invoice can only be uploaded after work order is completed",
        400,
      );
    }

    if (workOrder.invoiceUploaded) {
      return sendError(
        res,
        "An invoice has already been uploaded for this work order",
        409,
      );
    }

    // Invoice must be this work order's and this vendor's
    await finalizeInvoice(workOrder, invoiceId, req.user._id, req.user._id);
    // ── Assign bill number now that the invoice is finalized ──────────
    // A failure never stops completion (no number until backfilled)
    await assignBillNumberIfMissing(invoiceId).catch((err) =>
      console.error("Bill number assignment failed:", err.name),
    );

    await completeWorkOrder(workOrder, {
      invoiceUploaded: true,
      validateKey: false,
    });
    await workOrder.save();
    AuditService.logActivity({ entityType: "work_order", entityId: workOrder._id, action: "uploaded", actionDetails: `Invoice uploaded for work order ${workOrder.workOrderNumber}${workOrder.building?.formData?.address ? ` — ${workOrder.building.formData.address}` : ""}`, buildingId: workOrder.building?._id, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    await notifyInternalUsers({
      eventType: "INVOICE_UPLOADED",
      title: "Invoice Uploaded",
      message: `Invoice uploaded for ${workOrder.workOrderNumber}`,
      entityType: "WorkOrder",
      entityId: workOrder._id,
    }).catch(console.error);

    await resolveNotificationsForEntity(
      workOrder._id,
      "INVOICE_UPLOAD_PENDING",
    );

    return sendSuccess(res, "Invoice uploaded successfully", {
      workOrder: withVendorAttachmentAccess(req.user, workOrder, "workOrder"),
    });
  } catch (err) {
    if (err.code === STAFF_BILL_EXISTS) {
      return sendError(res, err.message, 409);
    }
    if (err.code === INVOICE_FINALIZE_REJECTED) {
      return sendError(res, err.message, err.statusCode);
    }
    return sendError(res, err.message || "Failed to finalize invoice", 500);
  }
};

exports.finalizeServiceAgreementInvoice = async (req, res) => {
  try {
    const { id } = req.params; // serviceAgreement id
    const { invoiceId } = req.body;
    if (!mongoose.isValidObjectId(id)) {
      return sendError(res, "Invalid service agreement id", 400);
    }
    if (typeof invoiceId !== "string" || !mongoose.isValidObjectId(invoiceId)) {
      return sendError(res, "Invalid invoice id", 400);
    }

    const found = await ServiceAgreement.findById(id);
    if (!found) return sendError(res, "Service agreement not found", 404);

    if (
      req.user.role === "Vendor" &&
      found.vendor?.toString() !== req.user._id.toString()
    ) {
      return sendError(res, "Not authorized", 403);
    }

    if (found.vendorResponse !== "accepted") {
      return sendError(
        res,
        "You must accept this service agreement before uploading invoices",
        403,
      );
    }

    const invoice = await Invoice.findById(invoiceId);
    if (!invoice) return sendError(res, "Invoice not found", 404);
    if (invoice.serviceAgreement?.toString() !== id) {
      return sendError(
        res,
        "Invoice does not belong to this service agreement",
        400,
      );
    }
    if (invoice.status !== "confirmed") {
      return sendError(res, "Invoice must be confirmed before finalizing", 400);
    }
    if (invoice.document) {
      return sendError(res, SA_INVOICE_ALREADY_UPLOADED, 409);
    }

    let invoiceCategory = await NoteCategory.findOne({ name: "Invoice" });
    if (!invoiceCategory) {
      invoiceCategory = await NoteCategory.create({
        name: "Invoice",
        createdBy: req.user._id,
      });
    }

    const companyId = await resolveCompanyId({
      entity: found,
      vendorId: invoice.vendor,
    });

    // Like the work order finalize: the invoice stays "confirmed" and gets
    // its document. Claim-once: linked only while invoice.document is empty,
    // so a second finalize gets 409 and no duplicate Document.
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        const [doc] = await Document.create(
          [
            {
              fileName: invoice.originalFileName,
              originalFileName: invoice.originalFileName,
              description: invoice.confirmedData?.comments || "",
              category: invoiceCategory._id,
              company: companyId || undefined,
              fileType: getFileType(invoice.mimeType),
              mimeType: invoice.mimeType,
              fileSize: invoice.fileSize,
              fileUrl: invoice.fileUrl,
              sourceType: "serviceAgreement",
              sourceId: id,
              uploadedBy: req.user._id,
            },
          ],
          { session },
        );

        const claim = await Invoice.updateOne(
          {
            _id: invoice._id,
            serviceAgreement: id,
            status: "confirmed",
            document: null,
          },
          { $set: { document: doc._id } },
          { session },
        );
        if (claim.matchedCount !== 1) {
          throw Object.assign(new Error(SA_INVOICE_ALREADY_UPLOADED), {
            statusCode: 409,
          });
        }

        // updateOne, not save(): a retried transaction must not push twice
        await ServiceAgreement.updateOne(
          { _id: id },
          {
            $set: { invoiceUploaded: true, lastInvoiceUploadedAt: new Date() },
            $push: { invoiceDocuments: doc._id },
          },
          { session },
        );
      });
    } finally {
      await session.endSession();
    }

    // Bill number like work order invoices. Committed already: a failure here
    // is logged, not returned (the backfill script picks it up).
    await assignBillNumberIfMissing(invoice._id).catch((err) =>
      console.error("SA invoice bill number failed:", err.name),
    );

    // Same response document as before (the updated agreement)
    const serviceAgreement = (await ServiceAgreement.findById(id)) || found;
    AuditService.logActivity({ entityType: "service_agreement", entityId: serviceAgreement._id, action: "uploaded", actionDetails: `Invoice uploaded for service agreement ${serviceAgreement.serviceAgreementNumber}`, buildingId: serviceAgreement.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    await notifyInternalUsers({
      eventType: "SERVICE_AGREEMENT_INVOICE_UPLOADED",
      title: "Service Agreement Invoice Uploaded",
      message: `An invoice was uploaded for ${serviceAgreement.serviceAgreementNumber}`,
      entityType: "ServiceAgreement",
      entityId: serviceAgreement._id,
    }).catch(console.error);

    return sendSuccess(res, "Invoice uploaded successfully", {
      serviceAgreement: withVendorAttachmentAccess(
        req.user,
        serviceAgreement,
        "serviceAgreement",
      ),
    });
  } catch (err) {
    if (err.statusCode === 409) return sendError(res, err.message, 409);
    console.error("SA invoice finalize failed:", err.name);
    return sendError(res, "Failed to finalize service agreement invoice", 500);
  }
};

exports.getInvoiceFileUrl = async (req, res) => {
  try {
    const { invoiceId } = req.params;

    const invoice = await Invoice.findById(invoiceId).select(
      "fileUrl vendor workOrder serviceAgreement originalFileName mimeType",
    );
    if (!invoice) return sendError(res, "Invoice not found", 404);

    // Authorization: vendors can only view their own invoices
    if (
      req.user.role === "Vendor" &&
      invoice.vendor?.toString() !== req.user._id.toString()
    ) {
      return sendError(res, "Not authorized", 403);
    }

    // Internal: parent WO / SA must be in the caller's team scope.
    // "Repair/invoices" not enforced → logged only (same as /api/files/access).
    if (req.user.role !== "Vendor" && !(await canAccessInvoice(req, invoice))) {
      const enforced = isEnforced("Repair/invoices");
      logAccessDecision(
        req,
        {
          folder: "Repair/invoices",
          recordType: "invoice",
          reason: "out_of_scope",
        },
        enforced,
      );
      if (enforced) return sendError(res, "Invoice not found", 404);
    }

    // Virus scan (after the access check)
    const gate = await scanGate(invoice.fileUrl);
    if (!gate.ok) return sendScanBlock(res, gate);

    // Short-lived signed link; a legacy full S3 URL keeps the old signer
    const key = toFileKey(invoice.fileUrl);
    const url = key
      ? (
          await signFileUrl(key, {
            name: invoice.originalFileName,
            mimeType: invoice.mimeType,
          })
        ).url
      : await getFileViewUrl(invoice.fileUrl);
    if (!url) return sendError(res, "No invoice file available", 404);

    return sendSuccess(res, "Invoice file URL generated", { url });
  } catch (err) {
    return sendError(res, err.message || "Failed to get invoice file", 500);
  }
};

exports.discardInvoiceDraft = async (req, res) => {
  try {
    const { invoiceId } = req.params;

    const invoice = await Invoice.findById(invoiceId);
    if (!invoice) return sendError(res, "Invoice not found", 404);

    if (invoice.status !== "pending_confirmation") {
      return sendError(res, "This invoice can no longer be discarded", 400);
    }

    if (
      req.user.role === "Vendor" &&
      invoice.vendor?.toString() !== req.user._id.toString()
    ) {
      return sendError(res, "Not authorized", 403);
    }

    const parentInvoice = invoice.workOrder
      ? (await WorkOrder.findById(invoice.workOrder).select("invoice").lean())
          ?.invoice ?? null
      : null;

    await deleteFile(invoice.fileUrl);
    await invoice.deleteOne();

    // Only if the work order's invoice is unchanged (a staff bill wins)
    await WorkOrder.updateOne(
      { _id: invoice.workOrder, invoice: parentInvoice },
      { invoiceStatus: "not_uploaded" },
    );

    return sendSuccess(res, "Invoice draft discarded");
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to discard invoice draft",
      500,
    );
  }
};
