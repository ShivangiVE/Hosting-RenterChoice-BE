// Work Order / Service Agreement attachments (up to 5 per record).
//
// Records keep the legacy single `fileUrl`, always equal to
// attachments[0].url, so older readers keep working. Records created before
// `attachments` existed (fileUrl only) are read as one attachment
// (normalizeAttachments) and turned into a real one on their next edit
// (materializeLegacy). No migration.

const fs = require("fs");
const path = require("path");
const { uploadFile, deleteFile } = require("./storageService");

const MB = 1024 * 1024;

const MAX_ATTACHMENTS = 5;
const MAX_DOCUMENT_BYTES = 25 * MB; // images + documents
const MAX_VIDEO_BYTES = 100 * MB;
const MAX_REQUEST_BYTES = 150 * MB; // all files in one request
const MAX_CONTENT_LENGTH = 151 * MB; // request pre-check (multipart overhead)

const WO_UPLOAD_FOLDER = "uploads/Repair/workOrders";
const SA_UPLOAD_FOLDER = "uploads/Repair/serviceAgreements";

// Id of the read-only attachment built from a legacy fileUrl
const LEGACY_ID = "legacy";

const ATTACHMENT_MESSAGES = {
  TOO_MANY: "You can attach up to 5 files",
  TOO_LARGE: "Images and documents can be up to 25 MB, videos up to 100 MB",
  TOTAL_TOO_LARGE: "Total upload size is limited to 150 MB",
  INVALID_TYPE: "This file type isn't allowed",
};

// Upload error code → message (errorHandler, 400)
const ATTACHMENT_ERROR_MESSAGES = {
  LIMIT_FILE_COUNT: ATTACHMENT_MESSAGES.TOO_MANY,
  LIMIT_UNEXPECTED_FILE: ATTACHMENT_MESSAGES.TOO_MANY,
  LIMIT_FILE_SIZE: ATTACHMENT_MESSAGES.TOO_LARGE,
  LIMIT_TOTAL_SIZE: ATTACHMENT_MESSAGES.TOTAL_TOO_LARGE,
  INVALID_FILE_TYPE: ATTACHMENT_MESSAGES.INVALID_TYPE,
};

const HEIF_TYPES = [
  "image/heic",
  "image/heif",
  "image/heic-sequence",
  "image/heif-sequence",
];
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const ZIP_BASED = [DOCX, XLSX, "application/zip"];
const CFB = "application/x-cfb"; // legacy Office container (doc / xls)
const VIDEO_TYPES = ["video/mp4", "video/x-m4v", "video/quicktime"];

/**
 * Allowed types by extension.
 *   kind      "video" → 100 MB limit, everything else 25 MB
 *   mimeType  stored when the content check can't name the exact type
 *   detect    accepted file-type (magic byte) results, or "text" for
 *             signature-less text files (checked as UTF-8 instead)
 *   storeDetected  store the detected type rather than `mimeType`
 */
const ATTACHMENT_TYPES = {
  ".jpg": { kind: "image", mimeType: "image/jpeg", detect: ["image/jpeg"], storeDetected: true },
  ".jpeg": { kind: "image", mimeType: "image/jpeg", detect: ["image/jpeg"], storeDetected: true },
  ".png": { kind: "image", mimeType: "image/png", detect: ["image/png"], storeDetected: true },
  ".webp": { kind: "image", mimeType: "image/webp", detect: ["image/webp"], storeDetected: true },
  ".heic": { kind: "image", mimeType: "image/heic", detect: HEIF_TYPES, storeDetected: true },
  ".heif": { kind: "image", mimeType: "image/heif", detect: HEIF_TYPES, storeDetected: true },
  ".pdf": { kind: "document", mimeType: "application/pdf", detect: ["application/pdf"], storeDetected: true },
  ".doc": { kind: "document", mimeType: "application/msword", detect: [CFB, "application/msword"] },
  ".xls": { kind: "document", mimeType: "application/vnd.ms-excel", detect: [CFB, "application/vnd.ms-excel"] },
  ".docx": { kind: "document", mimeType: DOCX, detect: ZIP_BASED },
  ".xlsx": { kind: "document", mimeType: XLSX, detect: ZIP_BASED },
  ".csv": { kind: "document", mimeType: "text/csv", detect: "text" },
  ".txt": { kind: "document", mimeType: "text/plain", detect: "text" },
  ".mp4": { kind: "video", mimeType: "video/mp4", detect: VIDEO_TYPES, storeDetected: true },
  ".mov": { kind: "video", mimeType: "video/quicktime", detect: VIDEO_TYPES, storeDetected: true },
};

const getExtension = (name) => path.extname(String(name || "")).toLowerCase();
const getAttachmentType = (name) => ATTACHMENT_TYPES[getExtension(name)] || null;
const isAllowedAttachmentName = (name) => !!getAttachmentType(name);

// "/uploads/a/b.pdf" → "uploads/a/b.pdf" (same key storageService uses)
const storageKey = (url) => String(url || "").replace(/^\/+/, "");

const toPlainAttachment = (att) =>
  att && typeof att.toObject === "function" ? att.toObject() : { ...att };

// ─── Content checks ──────────────────────────────────────────────────────

const TEXT_SAMPLE_BYTES = 8 * 1024;

// Text file: no NUL byte in the first 8 KB. Any 8-bit encoding is accepted
// (e.g. Windows-1252 CSVs from Excel), binary content is not.
const isPlainText = async (filePath) => {
  const handle = await fs.promises.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(TEXT_SAMPLE_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, TEXT_SAMPLE_BYTES, 0);
    return !buffer.subarray(0, bytesRead).includes(0);
  } finally {
    await handle.close();
  }
};

const detectFileType = async (filePath) => {
  const { fileTypeFromFile } = await import("file-type");
  return fileTypeFromFile(filePath);
};

/**
 * Checks multer files (already on disk): extension allowlist, per-type size,
 * total size, then the real content (magic bytes / UTF-8 text). The browser
 * mimetype is never trusted. On success each file gets `detectedMimeType`.
 * Returns an error message, or null when every file is fine.
 */
const validateUploadedFiles = async (files) => {
  if (!files.length) return null;
  if (files.length > MAX_ATTACHMENTS) return ATTACHMENT_MESSAGES.TOO_MANY;

  let total = 0;
  for (const file of files) {
    const type = getAttachmentType(file.originalname);
    if (!type) return ATTACHMENT_MESSAGES.INVALID_TYPE;
    const max = type.kind === "video" ? MAX_VIDEO_BYTES : MAX_DOCUMENT_BYTES;
    if (file.size > max) return ATTACHMENT_MESSAGES.TOO_LARGE;
    total += file.size;
  }
  if (total > MAX_REQUEST_BYTES) return ATTACHMENT_MESSAGES.TOTAL_TOO_LARGE;

  for (const file of files) {
    const type = getAttachmentType(file.originalname);

    if (type.detect === "text") {
      if (!(await isPlainText(file.path))) return ATTACHMENT_MESSAGES.INVALID_TYPE;
      file.detectedMimeType = type.mimeType;
      continue;
    }

    const detected = await detectFileType(file.path);
    if (!detected || !type.detect.includes(detected.mime)) {
      return ATTACHMENT_MESSAGES.INVALID_TYPE;
    }
    file.detectedMimeType = type.storeDetected ? detected.mime : type.mimeType;
  }

  return null;
};

// ─── Attachment lists ────────────────────────────────────────────────────

const legacyAttachment = (fileUrl) => ({
  url: fileUrl,
  key: storageKey(fileUrl),
  name: path.basename(fileUrl),
  ...(getAttachmentType(fileUrl) && {
    mimeType: getAttachmentType(fileUrl).mimeType,
  }),
});

/** Read-only list for responses; a fileUrl-only record → one "legacy" item. Never saved. */
const normalizeAttachments = (doc) => {
  const list = Array.isArray(doc?.attachments)
    ? doc.attachments.map(toPlainAttachment)
    : [];
  if (list.length || !doc?.fileUrl) return list;
  return [
    { _id: LEGACY_ID, url: doc.fileUrl, name: path.basename(doc.fileUrl) },
  ];
};

/**
 * Before an edit: a fileUrl-only record gets a real attachment for that file
 * (mongoose doc → new subdoc with an _id; plain object → array set).
 * Returns true when something was added.
 */
const materializeLegacy = (doc) => {
  if (!doc?.fileUrl || doc.attachments?.length) return false;
  const att = legacyAttachment(doc.fileUrl);
  if (doc.attachments && typeof doc.attachments.push === "function") {
    doc.attachments.push(att);
  } else {
    doc.attachments = [att];
  }
  return true;
};

/** fileUrl mirrors the first attachment (legacy readers). */
const syncFileUrl = (doc) => {
  doc.fileUrl = doc.attachments?.[0]?.url ?? null;
  return doc;
};

// multer hands non-ASCII names over as latin1; decode to UTF-8 for display.
// If decoding fails (U+FFFD), keep the name as received. Storage naming is
// unaffected (multer's own filename).
const decodeOriginalName = (name) => {
  const raw = String(name || "");
  const decoded = Buffer.from(raw, "latin1").toString("utf8");
  return decoded.includes("�") ? raw : decoded;
};

const buildAttachment = (file, url, userId) => ({
  url,
  key: storageKey(url),
  name: (decodeOriginalName(file.originalname) || path.basename(url)).slice(0, 255),
  mimeType: file.detectedMimeType || file.mimetype,
  size: file.size,
  uploadedAt: new Date(),
  uploadedBy: userId,
});

/**
 * Owner flow (single file): the new file replaces the attachment equal to
 * fileUrl in the same position, or becomes the first one. Returns the new
 * list; does not touch `doc`.
 */
const replaceLegacyAttachment = (doc, attachment) => {
  const list = (doc.attachments || []).map(toPlainAttachment);
  if (!list.length && doc.fileUrl) list.push(legacyAttachment(doc.fileUrl));
  const index = doc.fileUrl ? list.findIndex((a) => a.url === doc.fileUrl) : -1;
  if (index >= 0) list[index] = attachment;
  else list.unshift(attachment);
  return list;
};

// Every stored file of a record (attachments + fileUrl), deduplicated
const collectStoredUrls = (doc) => [
  ...new Set(
    [...(doc?.attachments || []).map((a) => a?.url), doc?.fileUrl].filter(Boolean),
  ),
];

const deleteStoredFiles = async (doc) => {
  for (const url of collectStoredUrls(doc)) await deleteFile(url);
};

// ─── Request handling ────────────────────────────────────────────────────

// Fields the client must never write directly on update
const CLIENT_ATTACHMENT_FIELDS = [
  "attachments",
  "fileUrl",
  "fileUrlFull",
  "removeAttachmentIds",
  "removeAttachmentIds[]",
  "removeExistingFile",
];

const stripAttachmentFields = (updateData) => {
  CLIENT_ATTACHMENT_FIELDS.forEach((key) => delete updateData[key]);
  return updateData;
};

// `file` (legacy, max 1) and `files` (max 5) from .fields()
const getUploadedFiles = (req) => ({
  legacyFile: req.files?.file?.[0] || req.file || null,
  newFiles: Array.isArray(req.files?.files) ? req.files.files : [],
});

// Array, JSON string ('["a","b"]') or a single id
const parseRemoveIds = (raw) => {
  if (raw === undefined || raw === null || raw === "") return [];
  if (Array.isArray(raw)) return raw.flatMap(parseRemoveIds);
  const value = String(raw).trim();
  if (value.startsWith("[")) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  return value ? [value] : [];
};

// Legacy removal: removeExistingFile=true, or an emptied fileUrl ("" / "null")
const wantsLegacyRemoval = (body = {}) =>
  body.removeExistingFile === "true" ||
  body.fileUrl === "" ||
  body.fileUrl === "null";

/** Create: count + content checks. Returns { error } or { files }. */
const prepareAttachmentCreate = async (req) => {
  const { legacyFile, newFiles } = getUploadedFiles(req);
  const files = [legacyFile, ...newFiles].filter(Boolean);
  if (files.length > MAX_ATTACHMENTS) {
    return { error: ATTACHMENT_MESSAGES.TOO_MANY };
  }
  const error = await validateUploadedFiles(files);
  return error ? { error } : { files };
};

/**
 * Update: works out the next attachment list without any side effect
 * (nothing uploaded or deleted). Materializes a legacy fileUrl first.
 *   removeAttachmentIds  ids to remove ("legacy" = the fileUrl attachment)
 *   removeExistingFile   legacy: removes only the fileUrl attachment
 *   file                 legacy: replaces the fileUrl attachment (same slot)
 *   files                appended
 * Returns { error } or a plan for applyAttachmentUpdate.
 */
const prepareAttachmentUpdate = async (doc, req) => {
  const materialized = materializeLegacy(doc);
  const current = (doc.attachments || []).map(toPlainAttachment);
  const legacyIndex = doc.fileUrl
    ? current.findIndex((a) => a.url === doc.fileUrl)
    : -1;

  const removeIds = new Set(
    parseRemoveIds(
      req.body?.removeAttachmentIds ?? req.body?.["removeAttachmentIds[]"],
    ),
  );
  const removeLegacy = wantsLegacyRemoval(req.body) || removeIds.has(LEGACY_ID);
  const { legacyFile, newFiles } = getUploadedFiles(req);

  const next = [];
  const removed = [];
  let legacySlot = -1;

  current.forEach((att, index) => {
    const isLegacy = index === legacyIndex;
    if (removeIds.has(String(att._id)) || (isLegacy && (removeLegacy || legacyFile))) {
      removed.push(att);
      if (isLegacy) legacySlot = next.length;
      return;
    }
    next.push(att);
  });
  // No fileUrl attachment to replace → the legacy file becomes the first one
  if (legacyFile && legacySlot === -1) legacySlot = 0;

  const total = next.length + (legacyFile ? 1 : 0) + newFiles.length;
  if (total > MAX_ATTACHMENTS) return { error: ATTACHMENT_MESSAGES.TOO_MANY };

  const error = await validateUploadedFiles(
    [legacyFile, ...newFiles].filter(Boolean),
  );
  if (error) return { error };

  const keptUrls = new Set(next.map((a) => a.url));
  return {
    changed: materialized || removed.length > 0 || !!legacyFile || newFiles.length > 0,
    next,
    legacySlot,
    legacyFile,
    newFiles,
    removedUrls: [...new Set(removed.map((a) => a.url))].filter(
      (url) => url && !keptUrls.has(url),
    ),
  };
};

/** Uploads files to storage; every stored url is tracked for failure cleanup. */
const uploadAttachmentFiles = async (req, files, folder) => {
  const uploaded = [];
  for (const file of files) {
    const url = await uploadFile(file, folder, {
      uploadedBy: req.user?._id,
      actorId: req.impersonatedBy || req.user?._id,
    });
    (req.repairStoredUploads ||= []).push(url);
    uploaded.push(buildAttachment(file, url, req.user?._id));
  }
  return uploaded;
};

/** Update: uploads the plan's files. Returns { attachments, fileUrl } for $set. */
const applyAttachmentUpdate = async (req, plan, folder) => {
  const attachments = [...plan.next];
  if (plan.legacyFile) {
    const [replacement] = await uploadAttachmentFiles(req, [plan.legacyFile], folder);
    attachments.splice(plan.legacySlot, 0, replacement);
  }
  attachments.push(...(await uploadAttachmentFiles(req, plan.newFiles, folder)));
  return { attachments, fileUrl: attachments[0]?.url ?? null };
};

/** Create: uploads all files onto the new doc and syncs fileUrl. */
const applyAttachmentCreate = async (req, doc, files, folder) => {
  doc.attachments = await uploadAttachmentFiles(req, files, folder);
  syncFileUrl(doc);
};

// Deletes multer temp files; errors are only logged
const discardUploads = async (req) => {
  const files = [
    req.file,
    ...(Array.isArray(req.files) ? req.files : Object.values(req.files || {}).flat()),
  ].filter((f) => f?.path);

  await Promise.all(
    files.map((f) =>
      fs.promises.unlink(f.path).catch((err) => {
        if (err.code !== "ENOENT") {
          console.error("Upload temp cleanup failed:", err.message);
        }
      }),
    ),
  );
};

// Failed request: stored-but-unsaved files + multer temp files
const cleanupFailedUploads = async (req) => {
  for (const url of req.repairStoredUploads || []) await deleteFile(url);
  req.repairStoredUploads = [];
  await discardUploads(req);
};

/**
 * After the save. Saved → files are kept and removed/replaced ones deleted
 * (only now, never before the save). Not saved → uploads cleaned up.
 */
const finishAttachmentUpdate = async (req, plan, saved) => {
  if (!saved) return cleanupFailedUploads(req);
  req.repairUploadsCommitted = true;
  if (plan?.removedUrls?.length) {
    Promise.all(plan.removedUrls.map((url) => deleteFile(url))).catch(() => {});
  }
};

/**
 * Wraps a create/update handler: any 4xx/5xx response before the save was
 * committed removes this request's uploads (temp files and stored files).
 */
const withUploadCleanup = (handler) => async (req, res, next) => {
  try {
    await handler(req, res, next);
  } finally {
    if (!req.repairUploadsCommitted && res.statusCode >= 400) {
      await cleanupFailedUploads(req).catch((err) =>
        console.error("Upload cleanup failed:", err.message),
      );
    }
  }
};

/** Response shape: plain object + normalized attachments (additive). */
const withNormalizedAttachments = (doc) => {
  if (!doc) return doc;
  const obj = typeof doc.toJSON === "function" ? doc.toJSON() : doc;
  return { ...obj, attachments: normalizeAttachments(obj) };
};

module.exports = {
  MAX_ATTACHMENTS,
  MAX_DOCUMENT_BYTES,
  MAX_VIDEO_BYTES,
  MAX_REQUEST_BYTES,
  MAX_CONTENT_LENGTH,
  WO_UPLOAD_FOLDER,
  SA_UPLOAD_FOLDER,
  LEGACY_ID,
  ATTACHMENT_TYPES,
  ATTACHMENT_MESSAGES,
  ATTACHMENT_ERROR_MESSAGES,
  getAttachmentType,
  isAllowedAttachmentName,
  decodeOriginalName,
  detectFileType,
  validateUploadedFiles,
  normalizeAttachments,
  materializeLegacy,
  syncFileUrl,
  buildAttachment,
  replaceLegacyAttachment,
  collectStoredUrls,
  deleteStoredFiles,
  stripAttachmentFields,
  prepareAttachmentCreate,
  prepareAttachmentUpdate,
  applyAttachmentUpdate,
  applyAttachmentCreate,
  finishAttachmentUpdate,
  discardUploads,
  cleanupFailedUploads,
  withUploadCleanup,
  withNormalizedAttachments,
};
