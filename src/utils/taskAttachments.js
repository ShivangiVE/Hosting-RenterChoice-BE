// Task / To-Do attachments: same limits and content checks as WO / SA
// (utils/repairAttachments), stored as { fileName, fileUrl, fileType }.

const path = require("path");
const { uploadFile, deleteFile } = require("./storageService");
const {
  MAX_ATTACHMENTS,
  ATTACHMENT_MESSAGES,
  getAttachmentType,
  decodeOriginalName,
  validateUploadedFiles,
} = require("./repairAttachments");

const TASK_UPLOAD_FOLDER = "uploads/Repair/tasks";
const TODO_UPLOAD_FOLDER = "uploads/Repair/todos";

const getNewFiles = (req) => (Array.isArray(req.files) ? req.files : []);

const isBlank = (v) => v === undefined || v === null || v === "";

/**
 * The client's keep-list: an array, a JSON array string or a single url.
 * → array of urls ([] = remove all), or null when absent. Blank or malformed
 * values count as absent: files are never removed by accident.
 */
const parseKeepList = (raw) => {
  if (Array.isArray(raw)) {
    if (!raw.length) return [];
    const lists = raw.map(parseKeepList).filter(Boolean);
    return lists.length ? lists.flat() : null;
  }
  if (typeof raw !== "string") return null;

  const value = raw.trim();
  if (!value) return null;
  if (!value.startsWith("[")) return [value];
  try {
    return parseKeepList(JSON.parse(value));
  } catch {
    return null;
  }
};

const wantsRemoveAll = (body = {}) =>
  body.removeAllAttachments === true || body.removeAllAttachments === "true";

/** Create: content checks only. Returns an error message or null. */
const validateNewFiles = (req) => validateUploadedFiles(getNewFiles(req));

/**
 * Update: works out the kept / removed files and checks the new ones.
 * No side effects. Returns { error } or a plan for applyTaskAttachmentUpdate.
 */
const prepareTaskAttachmentUpdate = async (doc, req) => {
  const body = req.body || {};
  const newFiles = getNewFiles(req);
  const current = (doc.attachments || []).map((att) =>
    typeof att.toObject === "function" ? att.toObject() : att,
  );

  const list = wantsRemoveAll(body)
    ? []
    : parseKeepList(
        isBlank(body.existingAttachments)
          ? body["existingAttachments[]"]
          : body.existingAttachments,
      );
  const keepUrls = list && new Set(list);
  const kept = keepUrls
    ? current.filter((att) => keepUrls.has(att.fileUrl))
    : current;

  // Records already over the limit can still be edited or reduced
  if (newFiles.length && kept.length + newFiles.length > MAX_ATTACHMENTS) {
    return { error: ATTACHMENT_MESSAGES.TOO_MANY };
  }
  const error = await validateUploadedFiles(newFiles);
  if (error) return { error };

  const keptUrls = new Set(kept.map((att) => att.fileUrl));
  return {
    changed: kept.length !== current.length || newFiles.length > 0,
    kept,
    removedUrls: [...new Set(current.map((att) => att.fileUrl))].filter(
      (url) => url && !keptUrls.has(url),
    ),
  };
};

/**
 * Uploads this request's files (already validated). Every stored url is
 * tracked so withUploadCleanup can remove it if the save never happens.
 */
const uploadNewFiles = async (req, folder) => {
  const uploaded = [];
  for (const file of getNewFiles(req)) {
    const fileUrl = await uploadFile(file, folder, {
      uploadedBy: req.user?._id,
      actorId: req.impersonatedBy || req.user?._id,
    });
    (req.repairStoredUploads ||= []).push(fileUrl);
    uploaded.push({
      fileName: decodeOriginalName(file.originalname) || path.basename(fileUrl),
      fileUrl,
      fileType: getAttachmentType(file.originalname).kind,
    });
  }
  return uploaded;
};

/** Update: the full next list (kept + newly uploaded) for $set. */
const applyTaskAttachmentUpdate = async (req, plan, folder) => [
  ...plan.kept,
  ...(await uploadNewFiles(req, folder)),
];

/** Every stored file of a deleted record. deleteFile never throws. */
const deleteTaskFiles = async (doc) => {
  for (const att of doc?.attachments || []) await deleteFile(att.fileUrl);
};

module.exports = {
  TASK_UPLOAD_FOLDER,
  TODO_UPLOAD_FOLDER,
  parseKeepList,
  validateNewFiles,
  prepareTaskAttachmentUpdate,
  applyTaskAttachmentUpdate,
  uploadNewFiles,
  deleteTaskFiles,
};
