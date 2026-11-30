const multer = require("multer");
const path = require("path");
const fs = require("fs");
const {
  MAX_ATTACHMENTS,
  MAX_VIDEO_BYTES,
  MAX_CONTENT_LENGTH,
  ATTACHMENT_MESSAGES,
  isAllowedAttachmentName,
} = require("../utils/repairAttachments");

const sanitizeFilename = (originalname) => {
  const base = path.basename(originalname);
  return base.replace(/[^a-zA-Z0-9.\-_]/g, "_");
};

// Utility function to create storage for a given folder
const createStorage = (folderName) => {
  const uploadDir = path.join(__dirname, `../../uploads/Repair/${folderName}`);

  // Ensure the folder exists
  if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
  }

  return multer.diskStorage({
    destination: function (req, file, cb) {
      cb(null, uploadDir);
    },
    filename: function (req, file, cb) {
      const safeName = sanitizeFilename(file.originalname);
      const uniqueName = `${Date.now()}-${safeName}`;
      cb(null, uniqueName);
    },
  });
};

// Error message the global errorHandler maps to a 400
const REPAIR_INVALID_TYPE_MESSAGE =
  "Invalid file type. Only jpg, png, pdf, mp4 allowed.";

// Same multer instance; upload errors are tagged with this uploader's
// limits (maxSizeMB, maxFiles) so errorHandler can return a clear 400.
// `extra` is added to the tag as well (e.g. { repairAttachments: true }).
const withLimitInfo = (uploader, maxSizeMB, extra = {}) => {
  const tag = (middleware, maxFiles) => (req, res, next) =>
    middleware(req, res, (err) => {
      if (err) Object.assign(err, { maxSizeMB, maxFiles, ...extra });
      next(err);
    });

  return {
    single: (field) => tag(uploader.single(field), 1),
    array: (field, maxCount) =>
      tag(uploader.array(field, maxCount), maxCount),
    fields: (specs) =>
      tag(
        uploader.fields(specs),
        specs.reduce((sum, spec) => sum + (spec.maxCount || 0), 0),
      ),
  };
};

const fileFilter = (req, file, cb) => {
  const allowedTypes = [
    "image/jpeg",
    "image/png",
    "application/pdf",
    "video/mp4",
  ];
  if (allowedTypes.includes(file.mimetype)) {
    cb(null, true);
  } else {
    cb(new Error(REPAIR_INVALID_TYPE_MESSAGE), false);
  }
};

const INVOICE_ALLOWED_MIMETYPES = [
  "image/jpeg",
  "image/png",
  "application/pdf",
];

const INVOICE_ALLOWED_EXTENSIONS = [".jpg", ".jpeg", ".png", ".pdf"];

const invoiceFileFilter = (req, file, cb) => {
  const ext = path.extname(file.originalname).toLowerCase();

  const mimetypeOk = INVOICE_ALLOWED_MIMETYPES.includes(file.mimetype);
  const extensionOk = INVOICE_ALLOWED_EXTENSIONS.includes(ext);

  if (mimetypeOk && extensionOk) {
    return cb(null, true);
  }

  return cb(
    new Error(
      "Invalid file type. Only JPG, PNG, and PDF files are allowed for invoices.",
    ),
    false,
  );
};

// Create different uploaders
const workOrderUpload = withLimitInfo(
  multer({
    storage: createStorage("workOrders"),
    fileFilter,
    limits: { fileSize: 20 * 1024 * 1024 }, // 20MB max
  }),
  20,
);

// Service Agreement Uploads
const serviceAgreementUpload = withLimitInfo(
  multer({
    storage: createStorage("serviceAgreements"),
    fileFilter,
    limits: { fileSize: 20 * 1024 * 1024 },
  }),
  20,
);

// Invoice Uploads (vendor invoice drafts + upload-later flow)
const invoiceUpload = withLimitInfo(
  multer({
    storage: createStorage("invoices"),
    fileFilter: invoiceFileFilter,
    limits: { fileSize: 10 * 1024 * 1024 },
  }),
  10,
);

// ── WO / SA attachments (internal create + update only) ──────────────────
// Up to 5 files: `files` (new) and `file` (legacy single). Type is checked
// by extension here; per-type size, total size and real content are checked
// in the controller (utils/repairAttachments.validateUploadedFiles).

const attachmentError = (message, code) =>
  Object.assign(new Error(message), { code, repairAttachments: true });

const attachmentFileFilter = (req, file, cb) => {
  if (isAllowedAttachmentName(file.originalname)) return cb(null, true);
  return cb(
    attachmentError(ATTACHMENT_MESSAGES.INVALID_TYPE, "INVALID_FILE_TYPE"),
    false,
  );
};

// Rejects an oversized request before multer writes anything to disk
const checkAttachmentContentLength = (req, res, next) => {
  const length = Number(req.headers["content-length"]);
  if (Number.isFinite(length) && length > MAX_CONTENT_LENGTH) {
    // Body is not read: close the connection instead of keeping it alive
    res.set("Connection", "close");
    return next(
      attachmentError(ATTACHMENT_MESSAGES.TOTAL_TOO_LARGE, "LIMIT_TOTAL_SIZE"),
    );
  }
  return next();
};

const ATTACHMENT_FIELDS = [
  { name: "files", maxCount: MAX_ATTACHMENTS },
  { name: "file", maxCount: 1 },
];

const createAttachmentUpload = (folderName) => [
  checkAttachmentContentLength,
  withLimitInfo(
    multer({
      storage: createStorage(folderName),
      fileFilter: attachmentFileFilter,
      limits: { fileSize: MAX_VIDEO_BYTES, files: MAX_ATTACHMENTS },
    }),
    MAX_VIDEO_BYTES / (1024 * 1024),
    { repairAttachments: true },
  ).fields(ATTACHMENT_FIELDS),
];

// Same folders as workOrderUpload / serviceAgreementUpload
const repairAttachmentUpload = {
  workOrder: createAttachmentUpload("workOrders"),
  serviceAgreement: createAttachmentUpload("serviceAgreements"),
};

// ── Task / To-Do attachments (create + update) ───────────────────────────
// Same checks as WO / SA, one multi-file field: `attachments`. Content checks
// run in the controller (utils/taskAttachments).
const createTaskAttachmentUpload = (folderName) => [
  checkAttachmentContentLength,
  withLimitInfo(
    multer({
      storage: createStorage(folderName),
      fileFilter: attachmentFileFilter,
      limits: { fileSize: MAX_VIDEO_BYTES, files: MAX_ATTACHMENTS },
    }),
    MAX_VIDEO_BYTES / (1024 * 1024),
    { repairAttachments: true },
  ).array("attachments", MAX_ATTACHMENTS),
];

const taskAttachmentUpload = {
  task: createTaskAttachmentUpload("tasks"),
  todo: createTaskAttachmentUpload("todos"),
};

module.exports = {
  repairAttachmentUpload,
  taskAttachmentUpload,
  workOrderUpload,
  serviceAgreementUpload,
  invoiceUpload,
  REPAIR_INVALID_TYPE_MESSAGE,
};
