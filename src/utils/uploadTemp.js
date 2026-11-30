const fs = require("fs");
const path = require("path");

// Private folder multer writes to. Outside uploads/, so it is never served:
// storageService.uploadFile moves a file to its final place.
const TEMP_DIR = path.resolve(__dirname, "../../.upload-tmp");
fs.mkdirSync(TEMP_DIR, { recursive: true });

const MAX_AGE_MS = 60 * 60 * 1000;

const isTempPath = (filePath) =>
  typeof filePath === "string" &&
  path.dirname(path.resolve(filePath)) === TEMP_DIR;

/** Deletes one temp file (nothing outside TEMP_DIR). Never throws. */
const removeTempFile = async (filePath) => {
  if (!isTempPath(filePath)) return;
  await fs.promises.unlink(filePath).catch((err) => {
    if (err.code !== "ENOENT") {
      console.error("Upload temp cleanup failed:", err.code || err.name);
    }
  });
};

/** Deletes whatever multer left of this request (stored files already moved). */
const discardTempFiles = (req) =>
  Promise.all(
    [
      req.file,
      ...(Array.isArray(req.files)
        ? req.files
        : Object.values(req.files || {}).flat()),
    ].map((file) => removeTempFile(file?.path)),
  );

/**
 * Wraps a multer middleware: once the response is sent, leftover temp files of
 * the request are deleted (rejected, failed or simply not used).
 */
const withTempCleanup = (middleware) => (req, res, next) => {
  res.once("finish", () => discardTempFiles(req));
  return middleware(req, res, next);
};

/** Same for a whole multer instance (single / array). */
const tempUploader = (uploader) => ({
  single: (field) => withTempCleanup(uploader.single(field)),
  array: (field, maxCount) => withTempCleanup(uploader.array(field, maxCount)),
});

/** Temp files older than an hour (aborted requests, crashes). Logs a count only. */
const sweepTempFiles = async () => {
  const cutoff = Date.now() - MAX_AGE_MS;
  const names = await fs.promises.readdir(TEMP_DIR);

  let removed = 0;
  for (const name of names) {
    const filePath = path.join(TEMP_DIR, name);
    try {
      const stat = await fs.promises.stat(filePath);
      if (!stat.isFile() || stat.mtimeMs > cutoff) continue;
      await fs.promises.unlink(filePath);
      removed += 1;
    } catch (err) {
      if (err.code !== "ENOENT") {
        console.error("Upload temp sweep failed:", err.code || err.name);
      }
    }
  }

  if (removed) console.log(`Removed ${removed} old upload temp file(s)`);
  return removed;
};

module.exports = {
  TEMP_DIR,
  removeTempFile,
  discardTempFiles,
  withTempCleanup,
  tempUploader,
  sweepTempFiles,
};
