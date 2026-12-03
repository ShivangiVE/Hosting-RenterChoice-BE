const path = require("path");
const crypto = require("crypto");
const fs = require("fs/promises");
const sharp = require("sharp");
const { TEMP_DIR, removeTempFile } = require("./uploadTemp");

exports.processImageFile = async (file) => {
  let processedFilePath;
  try {
    const targetWidth = 850;
    const targetHeight = 550;

    const ext = path.extname(file.originalname).toLowerCase() || ".jpg";
    const baseName = path.basename(file.originalname, ext);

    // Unique like other uploads — never just the original name (S3 key collisions)
    const safeBaseName = baseName.replace(/[^a-zA-Z0-9.\-_]/g, "_") || "image";
    const random = crypto.randomBytes(6).toString("hex");
    const processedFilename = `${Date.now()}-${random}-${safeBaseName}.jpg`;
    processedFilePath = path.join(TEMP_DIR, processedFilename);

    // Read into memory first so sharp never holds the original open
    // (an open handle makes the delete below fail with EPERM on Windows)
    const input = await fs.readFile(file.path);

    // Resize + compress
    await sharp(input)
      .resize(targetWidth, targetHeight, {
        fit: "cover",
        position: "center",
      })
      .jpeg({ quality: 85 })
      .toFile(processedFilePath);

    const stats = await fs.stat(processedFilePath);

    // Original is no longer needed; a failed delete never fails the upload
    await fs.unlink(file.path).catch((err) => {
      if (err.code !== "ENOENT") {
        console.error("Original image cleanup failed:", err.code || err.message);
      }
    });

    // Return processed file info
    return {
      ...file,
      path: processedFilePath,
      size: stats.size,
      filename: processedFilename,
      originalname: file.originalname,
      mimetype: "image/jpeg",
    };
  } catch (err) {
    console.error("Image processing error:", err);
    await removeTempFile(processedFilePath); // half-written copy
    throw err;
  }
};
