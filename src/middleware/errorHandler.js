const { sendError } = require("../utils/response");
const { REPAIR_INVALID_TYPE_MESSAGE } = require("./repairUpload");
const { ATTACHMENT_ERROR_MESSAGES } = require("../utils/repairAttachments");

const isProd = process.env.NODE_ENV === "production";

// Multer limit errors → clear 400. maxSizeMB / maxFiles are set by the
// repairUpload uploaders; other uploaders fall back to multer's message.
const resolveMulterMessage = (err) => {
  switch (err.code) {
    case "LIMIT_FILE_SIZE":
      return err.maxSizeMB
        ? `File is larger than ${err.maxSizeMB} MB`
        : "File is too large";
    case "LIMIT_UNEXPECTED_FILE":
    case "LIMIT_FILE_COUNT":
      if (err.maxFiles === 1) return "Only one file can be attached";
      if (err.maxFiles) return `Up to ${err.maxFiles} files can be attached`;
      return err.message;
    default:
      return err.message;
  }
};

const resolveError = (err, res) => {
  // WO / SA attachment uploads (repairAttachmentUpload + its pre-check)
  if (err.repairAttachments) {
    return {
      status: 400,
      code: "FILE_UPLOAD_ERROR",
      message: ATTACHMENT_ERROR_MESSAGES[err.code] || err.message,
    };
  }

  // File upload limits (multer)
  if (err.name === "MulterError") {
    return {
      status: 400,
      code: "FILE_UPLOAD_ERROR",
      message: resolveMulterMessage(err),
    };
  }

  // repairUpload file-type rejection (its uploaders tag errors with maxSizeMB)
  if (err.maxSizeMB && err.message?.startsWith("Invalid file type")) {
    return {
      status: 400,
      code: "FILE_UPLOAD_ERROR",
      message:
        err.message === REPAIR_INVALID_TYPE_MESSAGE
          ? "Only JPG, PNG, PDF or MP4 files are allowed"
          : err.message,
    };
  }

  // Mongo duplicate key (unique index)
  if (err.code === 11000) {
    const field = Object.keys(err.keyValue || {})[0];
    return {
      status: 409,
      code: "DUPLICATE_RECORD",
      message: err.message?.startsWith("E11000")
        ? `${field || "Record"} already exists`
        : err.message,
    };
  }

  // Mongoose schema validation (required, enum, maxlength...)
  if (err.name === "ValidationError") {
    return {
      status: 400,
      code: "VALIDATION_ERROR",
      message:
        Object.values(err.errors || {})
          .map((e) => e.message)
          .join(", ") || err.message,
    };
  }

  // Invalid ObjectId
  if (err.name === "CastError") {
    return { status: 400, code: "INVALID_ID", message: `Invalid ${err.path}` };
  }

  // Malformed JSON body
  if (err.type === "entity.parse.failed") {
    return {
      status: 400,
      code: "INVALID_JSON",
      message: "Invalid JSON payload",
    };
  }

  const status =
    err.statusCode ||
    err.status ||
    (res.statusCode !== 200 ? res.statusCode : 500);

  return {
    status,
    code: err.errorCode || (status >= 500 ? "SERVER_ERROR" : "REQUEST_ERROR"),
    message:
      status >= 500 && isProd
        ? "Something went wrong"
        : err.message || "Server Error",
  };
};

const errorHandler = (err, req, res, next) => {
  const { status, code, message } = resolveError(err, res);

  if (status >= 500) {
    console.error(`[${req.method}] ${req.originalUrl}`, err);
  }

  return sendError(res, message, status, { code });
};

module.exports = errorHandler;
