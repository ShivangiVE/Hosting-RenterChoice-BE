/**
 * Staff-created bills (Company Ledger → Add Bill).
 *
 * Staff record a vendor company's invoice for one of its work orders when the
 * vendor can't upload it. The bill is an Invoice (source "staff", status
 * "confirmed") and, in the same transaction, the work order is marked
 * Completed and closed — the same end state as a vendor completing with
 * their invoice. Everything is derived on the server: company scope, the
 * work order, its vendor and location, the bill number.
 *
 * A bill can also be for an open, accepted Service Agreement: same as the
 * vendor's SA invoice upload, but the SA is never closed and can get many
 * bills (recurring services). Files are optional (0–5) for both.
 */
const mongoose = require("mongoose");
const Invoice = require("../models/Accounts/Invoice");
const Account = require("../models/Accounts/Account");
const WorkOrder = require("../models/WorkOrder");
const ServiceAgreement = require("../models/ServiceAgreement");
const WODynamicStatus = require("../models/WODynamicStatus");
const WorkOrderAppointment = require("../models/WorkOrderAppointment");
const NotificationReminderSchedule = require("../models/NotificationReminderSchedule");
const Document = require("../models/Notes&Documents/Document");
const Note = require("../models/Notes&Documents/Note");
const NoteCategory = require("../models/Notes&Documents/NoteCategory");
const resolveCompanyVendorIds = require("../utils/resolveCompanyVendorIds");
const { findCompanyInScope } = require("../utils/contactCardScope");
const {
  getWorkOrderScope,
  getServiceAgreementScope,
} = require("../utils/repairScope");
const { generateBillNumber } = require("../utils/generateAccountNumber");
const { uploadFile, deleteFile } = require("../utils/storageService");
const {
  verifyInvoiceFileSignature,
} = require("../utils/fileSignatureValidator");
const { getFileType } = require("../utils/fileType");
const {
  resolveNotificationsForEntity,
  createNotification,
} = require("./notificationService");
const AuditService = require("./auditService");
const { scheduleKeyReturnReminder } = require("./workOrderReminderService");
const Category = require("../models/repairCategories");
require("../models/Portfolio"); // ledger: building → portfolio populate
const {
  BUILDING_SELECT,
  buildParentFilter,
  billFileIds,
  billFiles,
  loadBillFiles,
  toBillRecord,
  BILL_RECORD_SELECT,
  COMPANY_POPULATE,
} = require("../utils/billRecord");

const MAX_INVOICE_NUMBER_LENGTH = 50;
const MAX_COMMENTS_LENGTH = 1000; // Invoice.confirmedData.comments maxlength
const MAX_AMOUNT = 99999999.99;
const AMOUNT_RE = /^\d+(\.\d{1,2})?$/;
const MAX_FILES = 5;

// Invoices that count as "the work order has an invoice"
const SETTLED_INVOICE_STATUSES = ["confirmed", "posted"];
// Work orders under review / rejected / cancelled can't be billed
const BLOCKING_REVIEW_STATUSES = ["pending_review", "rejected", "cancelled"];
const ACTIVE_APPOINTMENT_STATUSES = ["scheduled", "rescheduled"];
// Kept after closing: the key is still out and must stay trackable
const KEEP_REMINDER_TYPES = ["KEY_RETURN_PENDING"];
// In-app actions that no longer apply once the work order is closed
const RESOLVED_NOTIFICATION_TYPES = [
  "INVOICE_UPLOAD_PENDING",
  "WORK_ORDER_TENANT_CONTACT_REMINDER",
  "WORK_ORDER_TENANT_CONTACT_EXPIRED",
];

const NOT_ELIGIBLE_MESSAGE = "Work order not found or it can't be billed";
const HAS_INVOICE_MESSAGE = "This work order already has an invoice";
const DUPLICATE_NUMBER_MESSAGE =
  "This invoice number is already used for this company";
const BUSY_MESSAGE =
  "This work order was updated at the same time. Please refresh and try again.";
const SA_NOT_ELIGIBLE_MESSAGE =
  "Service agreement not found or it can't be billed";
const SA_BUSY_MESSAGE =
  "This service agreement was updated at the same time. Please refresh and try again.";
const BILL_NOT_FOUND_MESSAGE = "Bill not found";
const STALE_BILL_MESSAGE =
  "This bill was changed by someone else. Please reload and try again.";

const MATCH_NOTHING = { _id: null };

const fail = (status, message) => ({ error: { status, message } });
const httpError = (status, message) =>
  Object.assign(new Error(message), { statusCode: status });

/** Invoice number → comparison key: lowercase, no whitespace */
const normalizeInvoiceNumber = (value) =>
  String(value).replace(/\s+/g, "").toLowerCase();

const withSession = (query, session) =>
  session ? query.session(session) : query;

/** Building address (+ unit) of a work order with building / unit populated */
const locationOf = (workOrder) => {
  const b = workOrder.building;
  const address =
    b?.formData?.address ||
    b?.formData?.fullAddress ||
    b?.buildingAbbreviation ||
    "";
  const unit = workOrder.unit?.unitNumber;
  return [address, unit ? `Unit ${unit}` : null].filter(Boolean).join(", ") || "—";
};

/**
 * Filter for the company's work orders this caller may bill:
 * company pool or one of its vendors, accepted, open, not declined /
 * cancelled / under review, no invoice yet, inside the caller's team scope.
 */
async function eligibleWorkOrderFilter(user, companyId) {
  const [scope, vendorIds, declinedIds] = await Promise.all([
    getWorkOrderScope(user),
    resolveCompanyVendorIds(companyId, { includeInactive: true }),
    WODynamicStatus.find({ name: "Declined" }).distinct("_id"),
  ]);

  const and = [
    {
      $or: [
        { assignedCompany: companyId },
        ...(vendorIds.length ? [{ vendor: { $in: vendorIds } }] : []),
      ],
    },
  ];
  // Only Admin is unscoped; a null scope for anyone else matches nothing
  if (scope) and.push(scope);
  else if (user.role !== "Admin") and.push(MATCH_NOTHING);

  return {
    $and: and,
    vendor: { $ne: null },
    vendorResponse: "accepted",
    status: "open",
    cancelledAt: null,
    reviewStatus: { $nin: BLOCKING_REVIEW_STATUSES },
    dynamicStatus: { $nin: declinedIds },
    invoiceUploaded: { $ne: true },
    invoice: null,
  };
}

/**
 * Filter for the company's service agreements this caller may bill:
 * company pool or one of its vendors, a vendor accepted it, still open,
 * inside the caller's team scope. Never filtered on invoiceUploaded —
 * an SA can get many bills.
 */
async function eligibleServiceAgreementFilter(user, companyId) {
  const [scope, vendorIds] = await Promise.all([
    getServiceAgreementScope(user),
    resolveCompanyVendorIds(companyId, { includeInactive: true }),
  ]);

  const and = [
    {
      $or: [
        { assignedCompany: companyId },
        ...(vendorIds.length ? [{ vendor: { $in: vendorIds } }] : []),
      ],
    },
  ];
  // Only Admin is unscoped; a null scope for anyone else matches nothing
  if (scope) and.push(scope);
  else if (user.role !== "Admin") and.push(MATCH_NOTHING);

  return {
    $and: and,
    vendor: { $ne: null },
    vendorResponse: "accepted",
    status: "open",
  };
}

/** Company id if the company is in the caller's scope, else null */
async function companyInScope(user, companyId) {
  if (!mongoose.isValidObjectId(companyId)) return null;
  const company = await findCompanyInScope({ user }, companyId);
  return company ? company._id : null;
}

const BILL_BUILDING_SELECT =
  "buildingAbbreviation formData.address formData.fullAddress";

/**
 * GET eligible parents → { workOrders, serviceAgreements } or { error }.
 * workOrders items keep their original shape.
 */
async function listEligibleWorkOrders(user, companyIdRaw) {
  if (typeof companyIdRaw !== "string" || !mongoose.isValidObjectId(companyIdRaw)) {
    return fail(400, "A valid company is required");
  }
  const companyId = await companyInScope(user, companyIdRaw);
  if (!companyId) return fail(404, "Company not found");

  const [woFilter, saFilter] = await Promise.all([
    eligibleWorkOrderFilter(user, companyId),
    eligibleServiceAgreementFilter(user, companyId),
  ]);
  const [rows, saRows] = await Promise.all([
    WorkOrder.find(woFilter)
      .select("workOrderNumber building unit")
      .populate("building", BILL_BUILDING_SELECT)
      .populate("unit", "unitNumber")
      .sort({ createdAt: -1 })
      .limit(500)
      .lean(),
    ServiceAgreement.find(saFilter)
      .select("serviceAgreementNumber building unit")
      .populate("building", BILL_BUILDING_SELECT)
      .populate("unit", "unitNumber")
      .sort({ createdAt: -1 })
      .limit(500)
      .lean(),
  ]);

  return {
    workOrders: rows.map((wo) => ({
      _id: wo._id,
      workOrderNumber: wo.workOrderNumber,
      location: locationOf(wo),
    })),
    serviceAgreements: saRows.map((sa) => ({
      _id: sa._id,
      type: "serviceAgreement",
      serviceAgreementNumber: sa.serviceAgreementNumber,
      location: locationOf(sa),
    })),
  };
}

/**
 * True when the company already has this invoice number: a staff bill
 * (unique index) or a confirmed / posted vendor invoice on one of the
 * company's work orders or service agreements. Case and spaces are ignored.
 */
async function isInvoiceNumberTaken(companyId, key, session, { excludeInvoiceId } = {}) {
  // Edit: the bill itself never counts as a duplicate
  const notSelf = excludeInvoiceId ? { _id: { $ne: excludeInvoiceId } } : {};
  const staffTaken = await withSession(
    Invoice.exists({
      company: companyId,
      invoiceNumberKey: key,
      source: "staff",
      ...notSelf,
    }),
    session,
  );
  if (staffTaken) return true;

  const vendorIds = await resolveCompanyVendorIds(companyId, {
    includeInactive: true,
  });
  const companyMatch = {
    $or: [
      { assignedCompany: companyId },
      ...(vendorIds.length ? [{ vendor: { $in: vendorIds } }] : []),
    ],
  };
  // One after the other: a transaction session can't run queries in parallel
  const workOrderIds = await withSession(
    WorkOrder.find(companyMatch),
    session,
  ).distinct("_id");
  const serviceAgreementIds = await withSession(
    ServiceAgreement.find(companyMatch),
    session,
  ).distinct("_id");

  const parents = [
    ...(workOrderIds.length ? [{ workOrder: { $in: workOrderIds } }] : []),
    ...(serviceAgreementIds.length
      ? [{ serviceAgreement: { $in: serviceAgreementIds } }]
      : []),
  ];
  if (parents.length === 0) return false;

  const invoices = await withSession(
    Invoice.find({
      $or: parents,
      status: { $in: SETTLED_INVOICE_STATUSES },
      ...notSelf,
    }).select("confirmedData.invoiceNumber"),
    session,
  ).lean();
  return invoices.some(
    (inv) =>
      inv.confirmedData?.invoiceNumber &&
      normalizeInvoiceNumber(inv.confirmedData.invoiceNumber) === key,
  );
}

const isObjectIdString = (v) =>
  typeof v === "string" && mongoose.isValidObjectId(v);

/** Validates the request body → { value } or { error } */
function parseBillInput(body = {}) {
  const {
    company,
    workOrder,
    serviceAgreement,
    account,
    invoiceNumber,
    amount,
    comments,
  } = body;

  if (!isObjectIdString(company)) return fail(400, "A valid company is required");
  // Exactly one parent: a work order or a service agreement
  const hasServiceAgreement =
    serviceAgreement !== undefined && serviceAgreement !== null && serviceAgreement !== "";
  if (hasServiceAgreement) {
    if (workOrder !== undefined && workOrder !== null && workOrder !== "") {
      return fail(400, "Select either a work order or a service agreement");
    }
    if (!isObjectIdString(serviceAgreement)) {
      return fail(400, "Select a service agreement");
    }
  } else if (!isObjectIdString(workOrder)) {
    return fail(400, "Select a work order");
  }

  const fields = parseBillFields({ account, invoiceNumber, amount, comments });
  if (fields.error) return fields;

  return {
    value: {
      companyId: company,
      workOrderId: hasServiceAgreement ? null : workOrder,
      serviceAgreementId: hasServiceAgreement ? serviceAgreement : null,
      ...fields.value,
    },
  };
}

/**
 * The bill's editable fields (create and edit, same rules) → { value } or
 * { error }: account, invoice number (+ key), amount, comments.
 */
function parseBillFields({ account, invoiceNumber, amount, comments }) {
  if (!isObjectIdString(account)) return fail(400, "Select an account");

  if (typeof invoiceNumber !== "string" || !invoiceNumber.trim()) {
    return fail(400, "Invoice number is required");
  }
  const number = invoiceNumber.trim();
  if (number.length > MAX_INVOICE_NUMBER_LENGTH) {
    return fail(
      400,
      `Invoice number can be at most ${MAX_INVOICE_NUMBER_LENGTH} characters`,
    );
  }

  const amountText =
    typeof amount === "number" ? String(amount) : typeof amount === "string" ? amount.trim() : "";
  if (!AMOUNT_RE.test(amountText)) {
    return fail(400, "Enter a valid amount with at most 2 decimals");
  }
  const amountValue = Number(amountText);
  if (!(amountValue > 0) || amountValue > MAX_AMOUNT) {
    return fail(400, "Amount must be greater than 0");
  }

  if (comments !== undefined && comments !== null && typeof comments !== "string") {
    return fail(400, "Comments must be text");
  }
  const commentText = (comments || "").trim();
  if (commentText.length > MAX_COMMENTS_LENGTH) {
    return fail(400, `Comments can be at most ${MAX_COMMENTS_LENGTH} characters`);
  }

  return {
    value: {
      accountId: account,
      invoiceNumber: number,
      invoiceNumberKey: normalizeInvoiceNumber(number),
      amount: amountValue,
      comments: commentText,
    },
  };
}

/** Removes multer temp files (missing files are fine) */
const discardTempFiles = async (files) => {
  const fs = require("fs/promises");
  await Promise.all(
    (files || [])
      .filter((f) => f?.path)
      .map((f) => fs.unlink(f.path).catch(() => {})),
  );
};

/** Invoice category (Notes & Documents), created on first use */
async function invoiceCategoryId(userId, session) {
  let category = await NoteCategory.findOne({ name: "Invoice" }).session(session);
  if (!category) {
    [category] = await NoteCategory.create(
      [{ name: "Invoice", createdBy: userId }],
      { session },
    );
  }
  return category._id;
}

/** Invoice-category Documents for the bill's files ([] when there are none) */
async function createBillDocuments({
  files,
  uploadedUrls,
  link, // { workOrder } or { sourceType, sourceId }
  description,
  categoryId,
  companyId,
  userId,
  session,
}) {
  if (files.length === 0) return [];
  return Document.create(
    files.map((file, i) => ({
      fileName: file.originalname,
      originalFileName: file.originalname,
      description,
      category: categoryId,
      fileType: getFileType(file.mimetype),
      mimeType: file.mimetype,
      fileSize: file.size,
      fileUrl: uploadedUrls[i],
      ...link,
      company: companyId,
      uploadedBy: userId,
    })),
    { session, ordered: true },
  );
}

/** Invoice file fields from the first file; none when the bill has no file */
const invoiceFileFields = (files, uploadedUrls, documents) =>
  files.length
    ? {
        fileUrl: uploadedUrls[0],
        originalFileName: files[0].originalname,
        mimeType: files[0].mimetype,
        fileSize: files[0].size,
        document: documents[0]._id,
      }
    : {};

/** Uploads the bill's files (outside any transaction) into uploadedUrls */
async function uploadBillFiles(files, uploadedUrls, user, impersonatedBy) {
  for (const file of files) {
    uploadedUrls.push(
      await uploadFile(file, "uploads/Repair/invoices", {
        uploadedBy: user._id,
        actorId: impersonatedBy || user._id,
      }),
    );
  }
}

/** " (via Login As by user <id>)" when someone else is acting, else "" */
const loginAsSuffix = (user, impersonatedBy) =>
  impersonatedBy && String(impersonatedBy) !== String(user._id)
    ? ` (via Login As by user ${impersonatedBy})`
    : "";

/**
 * Tells the assigned vendor user that staff created the bill. Called once,
 * after the transaction committed; never awaited by the request. An
 * inactive vendor gets nothing (createNotification skips them).
 */
function notifyVendorBillCreated({
  vendorId,
  entityType, // "WorkOrder" | "ServiceAgreement"
  entityId,
  number,
  billNumber,
  invoiceNumber,
  user,
}) {
  if (!vendorId) return;
  const isWorkOrder = entityType === "WorkOrder";
  const message = isWorkOrder
    ? `Renter's Choice staff created ${billNumber} for work order ${number} (invoice ${invoiceNumber}). No invoice upload is needed for it.`
    : `Renter's Choice staff created ${billNumber} for service agreement ${number} (invoice ${invoiceNumber}).`;
  createNotification({
    user: vendorId,
    role: "Vendor",
    type: "STAFF_BILL_CREATED",
    title: "Bill created by Renter's Choice",
    message,
    entityType,
    entityId,
    metadata: {
      billNumber,
      [isWorkOrder ? "workOrderId" : "serviceAgreementId"]: entityId,
    },
    actorId: user._id,
  }).catch((err) => console.error("Staff bill vendor notification failed:", err.name));
}

/**
 * POST a staff bill → { bill } or { error }.
 * files: multer files (invoiceUpload), 0–5. Temp files are always cleaned up.
 */
async function createStaffBill({
  user,
  body,
  files: rawFiles,
  impersonatedBy,
  ip,
  userAgent,
}) {
  const files = Array.isArray(rawFiles) ? rawFiles : [];
  const parsed = parseBillInput(body);
  if (parsed.error) {
    await discardTempFiles(files);
    return parsed;
  }
  const input = parsed.value;

  if (files.length > MAX_FILES) {
    await discardTempFiles(files);
    return fail(400, `You can attach up to ${MAX_FILES} files`);
  }

  const uploadedUrls = [];
  try {
    // Same file checks as vendor invoice uploads (content, not just the name)
    for (const file of files) {
      try {
        await verifyInvoiceFileSignature(file.path);
      } catch (sigErr) {
        await discardTempFiles(files);
        return fail(sigErr.statusCode || 400, sigErr.message);
      }
    }

    const companyId = await companyInScope(user, input.companyId);
    if (!companyId) {
      await discardTempFiles(files);
      return fail(404, "Company not found");
    }

    const accountOk = await Account.exists({
      _id: input.accountId,
      isActive: true,
      deletedAt: null,
    });
    if (!accountOk) {
      await discardTempFiles(files);
      return fail(400, "Select an active account");
    }

    // Service agreement bill: own path (never closes the SA, no WO guards).
    // It fills uploadedUrls, so a failure below still removes the files.
    if (input.serviceAgreementId) {
      return await createServiceAgreementBill({
        user,
        input,
        files,
        companyId,
        uploadedUrls,
        impersonatedBy,
        ip,
        userAgent,
      });
    }

    const eligible = await eligibleWorkOrderFilter(user, companyId);
    const workOrderFilter = { _id: input.workOrderId, ...eligible };
    const preCheck = await WorkOrder.findOne(workOrderFilter).select("_id").lean();
    if (!preCheck) {
      await discardTempFiles(files);
      return fail(404, NOT_ELIGIBLE_MESSAGE);
    }
    if (
      await Invoice.exists({
        workOrder: input.workOrderId,
        status: { $in: SETTLED_INVOICE_STATUSES },
      })
    ) {
      await discardTempFiles(files);
      return fail(409, HAS_INVOICE_MESSAGE);
    }
    if (await isInvoiceNumberTaken(companyId, input.invoiceNumberKey)) {
      await discardTempFiles(files);
      return fail(409, DUPLICATE_NUMBER_MESSAGE);
    }

    const completedStatus = await WODynamicStatus.findOne({ name: "Completed" })
      .select("_id")
      .lean();
    if (!completedStatus) {
      await discardTempFiles(files);
      return fail(500, "Completed status missing");
    }

    // Files first (outside the transaction); removed again if anything fails
    await uploadBillFiles(files, uploadedUrls, user, impersonatedBy);

    // Generated once (a retried transaction must not use up numbers)
    const billNumber = await generateBillNumber();
    const billId = new mongoose.Types.ObjectId();
    const now = new Date();
    const startOfToday = new Date(now);
    startOfToday.setUTCHours(0, 0, 0, 0);

    let workOrder;
    let noteId;
    let keyPending = false;
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        workOrder = await WorkOrder.findOne(workOrderFilter)
          .select(
            "workOrderNumber vendor building unit dynamicStatus completeDate keyIssued keyReturn",
          )
          .session(session)
          .lean();
        if (!workOrder) throw httpError(409, HAS_INVOICE_MESSAGE);

        if (
          await Invoice.exists({
            workOrder: workOrder._id,
            status: { $in: SETTLED_INVOICE_STATUSES },
          }).session(session)
        ) {
          throw httpError(409, HAS_INVOICE_MESSAGE);
        }
        if (await isInvoiceNumberTaken(companyId, input.invoiceNumberKey, session)) {
          throw httpError(409, DUPLICATE_NUMBER_MESSAGE);
        }

        // Completed + closed. Already Completed → keep its completeDate.
        const alreadyCompleted =
          String(workOrder.dynamicStatus || "") === String(completedStatus._id) &&
          workOrder.completeDate;
        const set = {
          dynamicStatus: completedStatus._id,
          completeDate: alreadyCompleted ? workOrder.completeDate : now,
          status: "closed",
          invoiceUploaded: true,
          invoicePending: false,
          invoiceStatus: "confirmed",
          invoice: billId,
        };
        // Key still out → stays trackable as pending (never marked returned)
        const keyStatus = workOrder.keyReturn?.status;
        if (workOrder.keyIssued === true && !["pending", "returned"].includes(keyStatus)) {
          set.keyReturn = { status: "pending" };
        }
        keyPending = (set.keyReturn?.status || keyStatus) === "pending";

        // Claim: only if nothing changed since the read (vendor racing us)
        const claim = await WorkOrder.updateOne(
          {
            ...workOrderFilter,
            dynamicStatus: workOrder.dynamicStatus ?? null,
          },
          { $set: set },
          { session },
        );
        if (claim.matchedCount !== 1) throw httpError(409, BUSY_MESSAGE);

        // An unconfirmed vendor draft doesn't block: it's discarded
        await Invoice.updateMany(
          { workOrder: workOrder._id, status: "pending_confirmation" },
          { $set: { status: "discarded" } },
          { session },
        );

        const categoryId = await invoiceCategoryId(user._id, session);
        const documents = await createBillDocuments({
          files,
          uploadedUrls,
          link: { workOrder: workOrder._id },
          description: input.comments,
          categoryId,
          companyId,
          userId: user._id,
          session,
        });

        await Invoice.create(
          [
            {
              _id: billId,
              workOrder: workOrder._id,
              vendor: workOrder.vendor,
              ...invoiceFileFields(files, uploadedUrls, documents),
              documents: documents.map((d) => d._id),
              status: "confirmed",
              confirmedData: {
                invoiceNumber: input.invoiceNumber,
                amount: input.amount,
                comments: input.comments,
              },
              confirmedAt: now,
              billNumber,
              source: "staff",
              createdBy: user._id,
              company: companyId,
              account: input.accountId,
              invoiceNumberKey: input.invoiceNumberKey,
            },
          ],
          { session },
        );

        // Timeline entry (Notes) — no notification
        const [note] = await Note.create(
          [
            {
              workOrder: workOrder._id,
              category: categoryId,
              subject: "Bill created",
              description: `${billNumber} created by Renter's Choice staff for invoice ${input.invoiceNumber}. Work order closed.`,
              createdBy: user._id,
            },
          ],
          { session },
        );
        noteId = note._id;

        // Future appointments can't happen on a closed work order
        await WorkOrderAppointment.updateMany(
          {
            $or: [
              { workOrder: workOrder._id },
              { entityType: "WorkOrder", entityId: workOrder._id },
            ],
            status: { $in: ACTIVE_APPOINTMENT_STATUSES },
            scheduledDate: { $gte: startOfToday },
          },
          {
            $set: {
              status: "cancelled",
              cancelledAt: now,
              cancelledBy: user._id,
              cancellationReason: "Work order closed: bill created by staff",
            },
          },
          { session },
        );
      });
    } finally {
      await session.endSession();
    }

    // ── After commit: side effects that must never fail the request ─────
    afterBillCreated({
      workOrder,
      billNumber,
      noteId,
      keyPending,
      user,
      impersonatedBy,
      ip,
      userAgent,
    }).catch((err) => console.error("Staff bill follow-up failed:", err.name));

    // After commit, once: tell the assigned vendor (never awaited)
    notifyVendorBillCreated({
      vendorId: workOrder.vendor,
      entityType: "WorkOrder",
      entityId: workOrder._id,
      number: workOrder.workOrderNumber,
      billNumber,
      invoiceNumber: input.invoiceNumber,
      user,
    });

    return {
      bill: {
        _id: billId,
        billNumber,
        invoiceNumber: input.invoiceNumber,
        amount: input.amount,
        currency: "CAD",
        workOrderId: workOrder._id,
        workOrderNumber: workOrder.workOrderNumber,
      },
    };
  } catch (err) {
    await Promise.all(uploadedUrls.map((url) => deleteFile(url).catch(() => {})));
    await discardTempFiles(files);
    if (err.code === 11000) return fail(409, DUPLICATE_NUMBER_MESSAGE);
    if (err.statusCode) return fail(err.statusCode, err.message);
    throw err;
  }
}

/**
 * Service agreement part of createStaffBill (input, files, company and account
 * already checked). Like the vendor's SA invoice upload: invoiceUploaded /
 * lastInvoiceUploadedAt / invoiceDocuments on the SA, Documents on the SA.
 * The SA stays open and can be billed again. Uploaded URLs go into
 * uploadedUrls so createStaffBill removes them on any failure.
 */
async function createServiceAgreementBill({
  user,
  input,
  files,
  companyId,
  uploadedUrls,
  impersonatedBy,
  ip,
  userAgent,
}) {
  const eligible = await eligibleServiceAgreementFilter(user, companyId);
  const saFilter = { _id: input.serviceAgreementId, ...eligible };
  const preCheck = await ServiceAgreement.findOne(saFilter).select("_id").lean();
  if (!preCheck) {
    await discardTempFiles(files);
    return fail(404, SA_NOT_ELIGIBLE_MESSAGE);
  }
  if (await isInvoiceNumberTaken(companyId, input.invoiceNumberKey)) {
    await discardTempFiles(files);
    return fail(409, DUPLICATE_NUMBER_MESSAGE);
  }

  await uploadBillFiles(files, uploadedUrls, user, impersonatedBy);

  // Generated once (a retried transaction must not use up numbers)
  const billNumber = await generateBillNumber();
  const billId = new mongoose.Types.ObjectId();
  const now = new Date();

  let serviceAgreement;
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      serviceAgreement = await ServiceAgreement.findOne(saFilter)
        .select("serviceAgreementNumber vendor building")
        .session(session)
        .lean();
      if (!serviceAgreement) throw httpError(409, SA_BUSY_MESSAGE);

      if (await isInvoiceNumberTaken(companyId, input.invoiceNumberKey, session)) {
        throw httpError(409, DUPLICATE_NUMBER_MESSAGE);
      }

      const categoryId = await invoiceCategoryId(user._id, session);
      const documents = await createBillDocuments({
        files,
        uploadedUrls,
        link: { sourceType: "serviceAgreement", sourceId: serviceAgreement._id },
        description: input.comments,
        categoryId,
        companyId,
        userId: user._id,
        session,
      });

      // Claim: still open / accepted / in scope with the same vendor.
      // Never closes the SA (status is not touched).
      const update = {
        $set: { invoiceUploaded: true, lastInvoiceUploadedAt: now },
      };
      if (documents.length) {
        update.$push = {
          invoiceDocuments: { $each: documents.map((d) => d._id) },
        };
      }
      const claim = await ServiceAgreement.updateOne(
        { ...saFilter, vendor: serviceAgreement.vendor },
        update,
        { session },
      );
      if (claim.matchedCount !== 1) throw httpError(409, SA_BUSY_MESSAGE);

      await Invoice.create(
        [
          {
            _id: billId,
            serviceAgreement: serviceAgreement._id,
            vendor: serviceAgreement.vendor,
            ...invoiceFileFields(files, uploadedUrls, documents),
            documents: documents.map((d) => d._id),
            status: "confirmed",
            confirmedData: {
              invoiceNumber: input.invoiceNumber,
              amount: input.amount,
              comments: input.comments,
            },
            confirmedAt: now,
            billNumber,
            source: "staff",
            createdBy: user._id,
            company: companyId,
            account: input.accountId,
            invoiceNumberKey: input.invoiceNumberKey,
          },
        ],
        { session },
      );

      // SA note (internal / vendor notes only) — no notification
      await Note.create(
        [
          {
            sourceType: "serviceAgreement",
            sourceId: serviceAgreement._id,
            category: categoryId,
            subject: "Bill created",
            description: `${billNumber} created by Renter's Choice staff for invoice ${input.invoiceNumber}.`,
            createdBy: user._id,
          },
        ],
        { session },
      );
    });
  } finally {
    await session.endSession();
  }

  // After commit: must never fail the request
  AuditService.logActivity({
    entityType: "service_agreement",
    entityId: serviceAgreement._id,
    action: "uploaded",
    actionDetails: `${billNumber} created by staff for service agreement ${serviceAgreement.serviceAgreementNumber}${loginAsSuffix(user, impersonatedBy)}`,
    buildingId: serviceAgreement.building,
    performedBy: user._id,
    ipAddress: ip,
    userAgent,
  }).catch((err) => console.error("Staff SA bill audit failed:", err.name));

  // After commit, once: tell the assigned vendor (never awaited)
  notifyVendorBillCreated({
    vendorId: serviceAgreement.vendor,
    entityType: "ServiceAgreement",
    entityId: serviceAgreement._id,
    number: serviceAgreement.serviceAgreementNumber,
    billNumber,
    invoiceNumber: input.invoiceNumber,
    user,
  });

  return {
    bill: {
      _id: billId,
      billNumber,
      invoiceNumber: input.invoiceNumber,
      amount: input.amount,
      currency: "CAD",
      serviceAgreementId: serviceAgreement._id,
      serviceAgreementNumber: serviceAgreement.serviceAgreementNumber,
    },
  };
}

/** Open reminders / alerts resolved, timeline pushed, audit written */
async function afterBillCreated({
  workOrder,
  billNumber,
  noteId,
  keyPending,
  user,
  impersonatedBy,
  ip,
  userAgent,
}) {
  // Login As: the audit keeps the real person (the Audit model has no field for it)
  const loginAsNote = loginAsSuffix(user, impersonatedBy);
  const tasks = [
    // Every active reminder for this work order, except a pending key return
    NotificationReminderSchedule.updateMany(
      {
        entityId: workOrder._id,
        status: { $in: ["active", "paused"] },
        reminderType: { $nin: KEEP_REMINDER_TYPES },
      },
      { $set: { status: "resolved" } },
    ),
    resolveNotificationsForEntity(workOrder._id, RESOLVED_NOTIFICATION_TYPES),
    AuditService.logActivity({
      entityType: "work_order",
      entityId: workOrder._id,
      action: "uploaded",
      actionDetails: `${billNumber} created by staff for work order ${workOrder.workOrderNumber}; work order closed${loginAsNote}`,
      buildingId: workOrder.building,
      performedBy: user._id,
      ipAddress: ip,
      userAgent,
    }),
  ];
  await Promise.allSettled(tasks);

  // Key still out and no open key reminder → the existing vendor reminder
  if (keyPending && workOrder.vendor) {
    const hasKeyReminder = await NotificationReminderSchedule.exists({
      entityId: workOrder._id,
      reminderType: "KEY_RETURN_PENDING",
      status: { $in: ["active", "paused"] },
    });
    if (!hasKeyReminder) {
      await scheduleKeyReturnReminder(workOrder).catch((err) =>
        console.error("Staff bill key reminder failed:", err.name),
      );
    }
  }

  try {
    require("../../socket")
      .getIO()
      .to(`workorder:${workOrder._id}`)
      .emit("timeline:new-item", {
        workOrderId: workOrder._id,
        item: {
          _id: noteId,
          type: "note",
          description: `${billNumber} created by Renter's Choice staff. Work order closed.`,
          createdBy: user._id,
          createdAt: new Date(),
        },
      });
  } catch {
    // socket not initialised (scripts / tests) — nothing to push
  }
}

// ─── Edit Bill ──────────────────────────────────────────────────────────

/** removeDocumentIds: JSON array string or array of ids → { value } or { error } */
function parseRemoveDocumentIds(raw) {
  if (raw === undefined || raw === null || raw === "") return { value: [] };
  let list = raw;
  if (typeof raw === "string") {
    try {
      list = JSON.parse(raw);
    } catch {
      return fail(400, "removeDocumentIds must be a JSON array");
    }
  }
  if (!Array.isArray(list) || list.length > MAX_FILES) {
    return fail(400, "removeDocumentIds must be a JSON array");
  }
  if (!list.every(isObjectIdString)) return fail(400, "Invalid file id");
  return { value: [...new Set(list)] };
}

/** Optional updatedAt the client loaded (ISO string) → { value: Date|null } or { error } */
function parseExpectedUpdatedAt(raw) {
  if (raw === undefined || raw === null || raw === "") return { value: null };
  const date = typeof raw === "string" ? new Date(raw) : null;
  if (!date || Number.isNaN(date.getTime())) return fail(400, "Invalid updatedAt");
  return { value: date };
}

const formatAmount = (value) =>
  Number.isFinite(Number(value)) ? Number(value).toFixed(2) : "—";

// Read once before the edit (all an edit needs from the bill)
const EDIT_BILL_SELECT =
  "workOrder serviceAgreement company account confirmedData invoiceNumberKey " +
  "billNumber fileUrl originalFileName mimeType fileSize document documents updatedAt";

/**
 * PATCH a staff bill → { bill } or { error }.
 * Editable: invoice number, account, amount, comments, files (add / remove,
 * 0–5 in total). Never changed: status, billNumber, vendor, parent WO / SA,
 * company, source, createdBy, confirmedAt. The WO / SA itself (status,
 * closure, reminders) is never touched; an SA only gets its invoiceDocuments
 * list kept in step. No notification.
 */
async function updateStaffBill({
  user,
  billId,
  body,
  files: rawFiles,
  impersonatedBy,
  ip,
  userAgent,
}) {
  const files = Array.isArray(rawFiles) ? rawFiles : [];
  const reject = async (status, message) => {
    await discardTempFiles(files);
    return fail(status, message);
  };
  const input = body || {};

  if (!isObjectIdString(billId)) return reject(400, "Invalid bill id");
  const fields = parseBillFields(input);
  if (fields.error) return reject(fields.error.status, fields.error.message);
  const removal = parseRemoveDocumentIds(input.removeDocumentIds);
  if (removal.error) return reject(removal.error.status, removal.error.message);
  const expected = parseExpectedUpdatedAt(input.updatedAt);
  if (expected.error) return reject(expected.error.status, expected.error.message);
  if (files.length > MAX_FILES) {
    return reject(400, `You can attach up to ${MAX_FILES} files`);
  }
  const next = fields.value;
  const removeIds = removal.value;

  const uploadedUrls = [];
  try {
    // Same file checks as create (content, not just the name)
    for (const file of files) {
      try {
        await verifyInvoiceFileSignature(file.path);
      } catch (sigErr) {
        return reject(sigErr.statusCode || 400, sigErr.message);
      }
    }

    // Only a confirmed staff bill whose parent and company are in scope.
    // Anything else (vendor invoice, other team, missing) → 404.
    const editableFilter = { _id: billId, source: "staff", status: "confirmed" };
    const invoice = await Invoice.findOne({
      ...editableFilter,
      $or: await buildParentFilter(user),
    })
      .select(EDIT_BILL_SELECT)
      .lean();
    if (!invoice || !(await companyInScope(user, String(invoice.company)))) {
      return reject(404, BILL_NOT_FOUND_MESSAGE);
    }
    if (
      expected.value &&
      expected.value.getTime() !== new Date(invoice.updatedAt).getTime()
    ) {
      return reject(409, STALE_BILL_MESSAGE);
    }

    const accountOk = await Account.exists({
      _id: next.accountId,
      isActive: true,
      deletedAt: null,
    });
    if (!accountOk) return reject(400, "Select an active account");

    const currentIds = billFileIds(invoice);
    if (removeIds.some((id) => !currentIds.includes(id))) {
      return reject(400, "File not found on this bill");
    }
    const keptIds = currentIds.filter((id) => !removeIds.includes(id));
    if (keptIds.length + files.length > MAX_FILES) {
      return reject(400, `You can attach up to ${MAX_FILES} files`);
    }

    const keyChanged = next.invoiceNumberKey !== invoice.invoiceNumberKey;
    const numberTaken = (session) =>
      isInvoiceNumberTaken(invoice.company, next.invoiceNumberKey, session, {
        excludeInvoiceId: invoice._id,
      });
    if (keyChanged && (await numberTaken(null))) {
      return reject(409, DUPLICATE_NUMBER_MESSAGE);
    }

    const isWorkOrder = Boolean(invoice.workOrder);
    const parentId = invoice.workOrder || invoice.serviceAgreement;
    const [parent, currentDocs] = await Promise.all([
      isWorkOrder
        ? WorkOrder.findById(parentId).select("workOrderNumber building").lean()
        : ServiceAgreement.findById(parentId)
            .select("serviceAgreementNumber building")
            .lean(),
      currentIds.length
        ? Document.find({ _id: { $in: currentIds } })
            .select("fileName originalFileName fileUrl mimeType fileSize")
            .lean()
        : [],
    ]);
    if (!parent) return reject(404, BILL_NOT_FOUND_MESSAGE);
    const docsById = new Map(currentDocs.map((d) => [String(d._id), d]));
    const link = isWorkOrder
      ? { workOrder: parentId }
      : { sourceType: "serviceAgreement", sourceId: parentId };
    const removeObjectIds = removeIds.map((id) => new mongoose.Types.ObjectId(id));

    // New files first (outside the transaction); removed again if anything fails
    await uploadBillFiles(files, uploadedUrls, user, impersonatedBy);

    let updated;
    let newDocs = [];
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        if (keyChanged && (await numberTaken(session))) {
          throw httpError(409, DUPLICATE_NUMBER_MESSAGE);
        }

        const categoryId = files.length
          ? await invoiceCategoryId(user._id, session)
          : null;
        newDocs = await createBillDocuments({
          files,
          uploadedUrls,
          link,
          description: next.comments,
          categoryId,
          companyId: invoice.company,
          userId: user._id,
          session,
        });
        const nextIds = [...keptIds, ...newDocs.map((d) => String(d._id))];

        // Whitelist: nothing from the request is set directly
        const set = {
          "confirmedData.invoiceNumber": next.invoiceNumber,
          "confirmedData.amount": next.amount,
          "confirmedData.comments": next.comments,
          invoiceNumberKey: next.invoiceNumberKey,
          account: next.accountId,
          documents: nextIds,
        };
        const update = { $set: set };
        // Invoice file fields = the first file; empty once every file is gone
        const first = nextIds[0];
        if (!first) {
          if (currentIds.length) {
            update.$unset = {
              fileUrl: "",
              originalFileName: "",
              mimeType: "",
              fileSize: "",
              document: "",
            };
          }
        } else if (first !== String(invoice.document ?? "")) {
          const newIndex = newDocs.findIndex((d) => String(d._id) === first);
          const keptDoc = docsById.get(first);
          if (newIndex !== -1) {
            Object.assign(
              set,
              invoiceFileFields(
                [files[newIndex]],
                [uploadedUrls[newIndex]],
                [newDocs[newIndex]],
              ),
            );
          } else if (keptDoc) {
            Object.assign(set, {
              fileUrl: keptDoc.fileUrl,
              originalFileName: keptDoc.originalFileName || keptDoc.fileName,
              mimeType: keptDoc.mimeType,
              fileSize: keptDoc.fileSize,
              document: keptDoc._id,
            });
          }
        }

        // Atomic: still a confirmed staff bill, unchanged since it was read
        updated = await Invoice.findOneAndUpdate(
          { ...editableFilter, updatedAt: invoice.updatedAt },
          update,
          { session, new: true, projection: BILL_RECORD_SELECT },
        ).lean();
        if (!updated) throw httpError(409, STALE_BILL_MESSAGE);

        if (removeObjectIds.length) {
          // Hard delete, only this bill's files on this parent
          await Document.deleteMany(
            { _id: { $in: removeObjectIds }, ...link },
            { session },
          );
        }
        if (!isWorkOrder && removeObjectIds.length) {
          await ServiceAgreement.updateOne(
            { _id: parentId },
            { $pull: { invoiceDocuments: { $in: removeObjectIds } } },
            { session },
          );
        }
        if (!isWorkOrder && newDocs.length) {
          await ServiceAgreement.updateOne(
            { _id: parentId },
            { $push: { invoiceDocuments: { $each: newDocs.map((d) => d._id) } } },
            { session },
          );
        }
      });
    } finally {
      await session.endSession();
    }

    // ── After commit: never fails the request ──
    // Removed files leave storage only now (a failed save keeps them)
    const removedUrls = removeIds
      .map((id) => docsById.get(id)?.fileUrl)
      .filter(Boolean);
    if (
      invoice.fileUrl &&
      invoice.document &&
      removeIds.includes(String(invoice.document))
    ) {
      removedUrls.push(invoice.fileUrl); // its Document may already be gone
    }
    const stillUsed = new Set([updated.fileUrl].filter(Boolean));
    [...new Set(removedUrls)]
      .filter((url) => !stillUsed.has(url))
      .forEach((url) =>
        deleteFile(url).catch((err) =>
          console.error("Bill file delete failed:", err.name),
        ),
      );

    // Audit: old → new values; never the comments text
    const changes = [];
    const oldNumber = invoice.confirmedData?.invoiceNumber || "";
    if (oldNumber !== next.invoiceNumber) {
      changes.push(`invoice no "${oldNumber}" → "${next.invoiceNumber}"`);
    }
    if (Number(invoice.confirmedData?.amount) !== next.amount) {
      changes.push(
        `amount ${formatAmount(invoice.confirmedData?.amount)} → ${formatAmount(next.amount)}`,
      );
    }
    if (String(invoice.account || "") !== next.accountId) {
      changes.push(`account ${invoice.account || "none"} → ${next.accountId}`);
    }
    if ((invoice.confirmedData?.comments || "") !== next.comments) {
      changes.push("comments changed");
    }
    if (files.length) {
      changes.push(`files added: ${files.map((f) => f.originalname).join(", ")}`);
    }
    if (removeIds.length) {
      const names = removeIds.map((id) => {
        const doc = docsById.get(id);
        return doc?.originalFileName || doc?.fileName || id;
      });
      changes.push(`files removed: ${names.join(", ")}`);
    }
    AuditService.logActivity({
      entityType: isWorkOrder ? "work_order" : "service_agreement",
      entityId: parentId,
      action: "updated",
      actionDetails: `${invoice.billNumber || "Bill"} edited by staff: ${
        changes.length ? changes.join("; ") : "no changes"
      }${loginAsSuffix(user, impersonatedBy)}`,
      buildingId: parent.building,
      performedBy: user._id,
      ipAddress: ip,
      userAgent,
    }).catch((err) => console.error("Staff bill edit audit failed:", err.name));

    const filesById = await loadBillFiles([updated]).catch(() => new Map());
    return {
      bill: {
        _id: updated._id,
        billNumber: updated.billNumber || null,
        invoiceNumber: updated.confirmedData?.invoiceNumber,
        amount: updated.confirmedData?.amount,
        comments: updated.confirmedData?.comments || "",
        currency: "CAD",
        accountId: updated.account ?? null,
        ...(isWorkOrder
          ? { workOrderId: parentId, workOrderNumber: parent.workOrderNumber }
          : {
              serviceAgreementId: parentId,
              serviceAgreementNumber: parent.serviceAgreementNumber,
            }),
        fileUrl: updated.fileUrl ?? null,
        originalFileName: updated.originalFileName ?? null,
        mimeType: updated.mimeType ?? null,
        files: billFiles(updated, filesById),
        updatedAt: updated.updatedAt,
      },
    };
  } catch (err) {
    await Promise.all(uploadedUrls.map((url) => deleteFile(url).catch(() => {})));
    await discardTempFiles(files);
    if (err.code === 11000) return fail(409, DUPLICATE_NUMBER_MESSAGE);
    if (err.statusCode) return fail(err.statusCode, err.message);
    throw err;
  }
}

// ─── Company Ledger list ────────────────────────────────────────────────

const LEDGER_DEFAULT_LIMIT = 15;
const LEDGER_MAX_LIMIT = 100;
const LEDGER_SORT_FIELDS = {
  confirmedAt: "confirmedAt",
  amount: "confirmedData.amount",
  billNumber: "billNumber",
};

// Parent → building → portfolio name: one query per level (no N+1)
const ledgerParentPopulate = (path, select) => ({
  path,
  select,
  populate: {
    path: "building",
    select: `${BUILDING_SELECT} portfolio`,
    populate: { path: "portfolio", select: "portfolioName" },
  },
});

/**
 * GET the company's staff-created bills → { records, pagination } or { error }.
 * Only source "staff", status "confirmed", this company, inside the caller's
 * parent scope (same as Money Out). Vendor invoices never appear here.
 */
async function listCompanyBills(user, query = {}) {
  if (!isObjectIdString(query.company)) {
    return fail(400, "A valid company is required");
  }
  const companyId = await companyInScope(user, query.company);
  if (!companyId) return fail(404, "Company not found");

  const page = Math.max(Number.parseInt(query.page, 10) || 1, 1);
  const limit = Math.min(
    Math.max(Number.parseInt(query.limit, 10) || LEDGER_DEFAULT_LIMIT, 1),
    LEDGER_MAX_LIMIT,
  );
  const sortField = LEDGER_SORT_FIELDS[query.sortBy] || "confirmedAt";
  const sortDirection = query.sortOrder === "asc" ? 1 : -1;

  const filter = {
    source: "staff",
    status: "confirmed",
    company: companyId,
    $or: await buildParentFilter(user),
  };

  const [invoices, total] = await Promise.all([
    Invoice.find(filter)
      .select(BILL_RECORD_SELECT)
      .populate(COMPANY_POPULATE)
      .populate(
        ledgerParentPopulate(
          "workOrder",
          "workOrderNumber workOrderType category description building",
        ),
      )
      .populate(
        ledgerParentPopulate(
          "serviceAgreement",
          "serviceAgreementNumber category description building",
        ),
      )
      .sort({ [sortField]: sortDirection, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Invoice.countDocuments(filter),
  ]);

  const categoryIds = [
    ...new Set(
      invoices
        .map((inv) => (inv.workOrder || inv.serviceAgreement)?.category)
        .filter(Boolean)
        .map(String)
        .filter((id) => mongoose.isValidObjectId(id)),
    ),
  ];
  const [categories, filesById] = await Promise.all([
    categoryIds.length
      ? Category.find({ _id: { $in: categoryIds } }).select("name").lean()
      : [],
    loadBillFiles(invoices),
  ]);
  const categoryMap = new Map(categories.map((c) => [String(c._id), c.name]));

  const records = invoices
    .map((invoice) => {
      const record = toBillRecord(invoice, { categoryMap, filesById });
      if (!record) return null;
      const parent = invoice.workOrder || invoice.serviceAgreement;
      const portfolio = parent.building?.portfolio;
      return {
        ...record,
        date: record.confirmedAt,
        connectedTo: {
          type: invoice.workOrder ? "workOrder" : "serviceAgreement",
          id: parent._id,
          number: record.workOrderNumber,
          address: record.address,
          portfolioId: portfolio?._id ?? null,
          portfolioName: portfolio?.portfolioName ?? null,
        },
      };
    })
    .filter(Boolean);

  return {
    records,
    pagination: {
      current: page,
      pages: Math.ceil(total / limit),
      total,
      limit,
    },
  };
}

module.exports = {
  listEligibleWorkOrders,
  createStaffBill,
  updateStaffBill,
  listCompanyBills,
  normalizeInvoiceNumber,
};
