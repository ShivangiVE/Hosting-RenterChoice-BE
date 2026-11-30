// Advertising uploads: allowed types by extension, and the real content (magic
// bytes) each one must have. The browser's type is never trusted on its own.

const path = require("path");
const { ATTACHMENT_MESSAGES, detectFileType } = require("./repairAttachments");

const MP4_TYPES = ["video/mp4", "video/x-m4v", "video/quicktime"];

// No SVG (scriptable) and no BMP (the image resize can't read it)
const ADVERTISING_TYPES = {
  ".jpg": { kind: "image", detect: ["image/jpeg"] },
  ".jpeg": { kind: "image", detect: ["image/jpeg"] },
  ".jfif": { kind: "image", detect: ["image/jpeg"] },
  ".png": { kind: "image", detect: ["image/png"] },
  ".gif": { kind: "image", detect: ["image/gif"] },
  ".webp": { kind: "image", detect: ["image/webp"] },
  ".mp4": { kind: "video", detect: MP4_TYPES },
  ".mov": { kind: "video", detect: MP4_TYPES },
  ".webm": { kind: "video", detect: ["video/webm"] },
};

const typeOf = (file) =>
  ADVERTISING_TYPES[path.extname(String(file.originalname || "")).toLowerCase()];

/** Allowed extension, and the browser's type is of the same kind (image / video). */
const isAllowedAdvertisingFile = (file) => {
  const type = typeOf(file);
  return Boolean(type) && String(file.mimetype).startsWith(`${type.kind}/`);
};

/** Content check of uploaded files. Returns an error message, or null when all are fine. */
const validateAdvertisingFiles = async (files) => {
  for (const file of files) {
    const detected = isAllowedAdvertisingFile(file)
      ? await detectFileType(file.path)
      : null;
    if (!detected || !typeOf(file).detect.includes(detected.mime)) {
      return ATTACHMENT_MESSAGES.INVALID_TYPE;
    }
  }
  return null;
};

module.exports = { isAllowedAdvertisingFile, validateAdvertisingFiles };
